import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, readdirSync, openSync, closeSync, writeFileSync, readFileSync, fstatSync, unlinkSync, lstatSync } from 'node:fs';
import { parseQQCard } from './channel-rich-content.mjs';
import { validateCardURL } from './channel-card-fetch.mjs';
import { channelSegments } from './channel-media.mjs';

export const SOURCE_LIMIT = Number.MAX_SAFE_INTEGER;
const unavailable = () => { throw Object.assign(new Error('频道源文件无效或已过期'), {code:'CHANNEL_SOURCE_UNAVAILABLE'}); };
const safeName = value => (typeof value==='string'?value.slice(-4096):'attachment').split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,150) || 'attachment';
function publicURL(value) {
  try { return validateCardURL(value).href; } catch { return ''; }
}
// NapCat encodes group-file identifiers as /UUID. They are opaque OneBot
// action parameters, never filesystem paths. Other absolute paths stay invalid.
const groupFileId = /^\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash = value => createHash('sha256').update(value).digest('hex');

// Resolve only references actually present in a verified OneBot message. Nested
// nodes are data, never authority to change the account or target.
export async function messageSourcePage(segments,{query,signal,cursor,limit=32}={}) {
  // Each position indexes only siblings at that level. Resuming costs at most
  // the nesting depth, even for a page far into a large forwarded conversation.
  if(cursor!==undefined&&(typeof cursor!=='string'||!/^\d{1,12}:(?:\d{1,10}\.){0,8}\d{1,10}$/.test(cursor)))unavailable();
  const [ordinal,indices]=cursor?.split(':')??['0','0'];
  const resume=indices.split('.').map(Number),items=[],forwards=new Map();
  let seen=Number(ordinal),visited=0,nextCursor;
  function pause(position){
    nextCursor=seen+':'+position.join('.');
    return false;
  }
  function enter(position){
    signal?.throwIfAborted();
    return items.length<limit&&++visited<=256||pause(position);
  }
  function append(type,name,id,url,size){
    if(!url&&!id)return;
    const label=safeName(name);
    items.push({type,name:label,id,url,size,key:hash(JSON.stringify([type,id||url,label,seen++]))});
  }
  const childSegments=value=>channelSegments({message:typeof value==='string'?value.slice(0,65536):value});
  async function walk(entries,prefix,rest,depth,mode,ancestors){
    const start=rest[0]??0;
    for(let i=start;i<entries.length;i++){
      const position=[...prefix,i],tail=i===start?rest.slice(1):[];
      if(!enter(position))return false;
      const seg=entries[i],d=seg?.data??{};
      if(mode==='nodes'){
        const node=seg?.type==='node'?d:seg;
        if(!await walk(childSegments(node?.content??node?.message),position,tail,depth,'segments',ancestors))return false;
      }else if(['file','image','video','record'].includes(seg?.type)){
        const id=seg.type==='file'&&typeof d.file_id==='string'&&groupFileId.test(d.file_id) ? d.file_id : [d.file_id,d.file].find(x=>typeof x==='string'&&/^[A-Za-z0-9_+=./:-]{1,4096}$/.test(x)&&!x.includes('://')&&!x.startsWith('/')&&!x.includes('..'));
        append(seg.type,d.name||d.file_name||(typeof d.file==='string'&&!d.file.includes('://')&&/\.[a-z0-9]{1,12}$/i.test(d.file)?d.file:'')||seg.type,id,publicURL(d.url)||publicURL(d.file),Number(d.file_size??d.size)||undefined);
      }else if(seg?.type==='text'||seg?.type==='json'){
        const links=seg.type==='json'?(parseQQCard(d.data??d)?.urls??[]):(typeof d.text==='string'?d.text.slice(0,50000):'').match(/https?:\/\/[^\s<>"，。；）】]+/gi)??[];
        for(let j=tail[0]??0;j<links.length;j++){
          if(!enter([...position,j]))return false;
          const url=publicURL(links[j]);if(!url)continue;
          let name=new URL(url).pathname.split('/').pop();try{name=decodeURIComponent(name);}catch{}
          append('link',name||'download',null,url);
        }
      }else if(depth<3&&seg?.type==='node'){
        if(!await walk(childSegments(d.content??d.message),position,tail,depth+1,'segments',ancestors))return false;
      }else if(depth<3&&seg?.type==='forward'){
        let nodes=d.content,branch=ancestors;
        if(!Array.isArray(nodes)&&typeof d.id==='string'&&/^[\w+=./:-]{1,256}$/.test(d.id)&&query&&!ancestors.includes(d.id)){
          if(!forwards.has(d.id)){
            if(forwards.size>=4)return pause(position);
            const response=await query('get_forward_msg',{message_id:d.id},signal);
            forwards.set(d.id,Array.isArray(response)?response:response?.messages);
          }
          nodes=forwards.get(d.id);branch=[...ancestors,d.id];
        }
        if(Array.isArray(nodes)&&!await walk(nodes,position,tail,depth+1,'nodes',branch))return false;
      }
    }
    return true;
  }
  await walk(segments,[],resume,0,'segments',[]);
  return {items,nextCursor};
}

// Inbound ingestion snapshots just the first page. The tool can continue
// reading pages from the verified platform message on demand.
export async function messageSources(segments,options){
  return (await messageSourcePage(segments,options)).items;
}

// The protected journal records the identity of the exclusively created copy.
// Single-link files are required by the DSH native filesystem sandbox.
export function createChannelSourceStore(bookDir) {
  mkdirSync(bookDir,{recursive:true,mode:0o700});
  const base=realpathSync(bookDir), anchors=path.join(base,'channel-source-leases'), workspaces=path.join(base,'workspaces');
  function directory(p){mkdirSync(p,{recursive:true,mode:0o700});if(realpathSync(p)!==p)unavailable();}
  directory(anchors);
  const pattern=/^(\d+)~([A-Za-z0-9_-]{1,128})~([a-f0-9-]{36})(\.[a-z0-9]{1,12})$/;
  const active=new Set();
  function paths(key) {
    const match=pattern.exec(key);if(!match)unavailable();
    const folder=path.join(workspaces,match[2]);
    return {folder,anchor:path.join(anchors,key),destination:path.join(folder,'.suna-source-'+match[3]+match[4])};
  }
  const identity=entry=>[entry.dev,entry.ino,entry.birthtimeNs].join(':');
  function release(key){
    const {folder,anchor,destination}=paths(key);
    if(realpathSync(anchors)!==anchors)unavailable();
    const witness=lstatSync(anchor,{throwIfNoEntry:false});
    if(witness?.isFile() && witness.size<160 && lstatSync(folder,{throwIfNoEntry:false}) && realpathSync(folder)===folder){
      const entry=lstatSync(destination,{bigint:true,throwIfNoEntry:false});
      if(entry?.isFile() && identity(entry)===readFileSync(anchor,'utf8'))unlinkSync(destination);
    }
    if(witness)unlinkSync(anchor);active.delete(key);
  }
  for(const key of readdirSync(anchors)){
    const match=pattern.exec(key);if(!match)continue;
    try{process.kill(Number(match[1]),0);}catch(error){if(error.code==='ESRCH')release(key);}
  }
  function allocate(characterId,name){
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(characterId))unavailable();
    const ext=/\.[a-z0-9]{1,12}$/i.exec(safeName(name))?.[0].toLowerCase() || '.bin';
    const key=process.pid+'~'+characterId+'~'+randomUUID()+ext;
    const {folder,anchor,destination}=paths(key);directory(folder);directory(anchors);
    const journal=openSync(anchor,'wx',0o600);active.add(key);
    let fd;
    try{fd=openSync(destination,'wx',0o600);writeFileSync(journal,identity(fstatSync(fd,{bigint:true})));
      return {fd,path:destination,dispose:()=>release(key)};
    }catch(error){if(fd!==undefined)closeSync(fd);release(key);throw error;}finally{closeSync(journal);}
  }
  function save(characterId,name,bytes){
    if(!Buffer.isBuffer(bytes))unavailable();
    const {fd,...lease}=allocate(characterId,name);
    try{writeFileSync(fd,bytes);return {...lease,size:bytes.length,sha256:hash(bytes)};}
    catch(error){lease.dispose();throw error;}finally{closeSync(fd);}
  }
  async function saveStream(characterId,name,stream,{signal,check,expectedSize}={}){
    const {fd,...lease}=allocate(characterId,name),digest=createHash('sha256');let size=0;
    try{
      for await(const chunk of stream){
        signal?.throwIfAborted();check?.();size+=chunk.length;
        if(expectedSize>0&&size>expectedSize)throw Object.assign(new Error('平台文件大小不符'),{code:'CHANNEL_SOURCE_INCOMPLETE'});
        writeFileSync(fd,chunk);digest.update(chunk);
      }
      signal?.throwIfAborted();check?.();
      if(expectedSize>0&&size!==expectedSize)throw Object.assign(new Error('平台文件大小不符'),{code:'CHANNEL_SOURCE_INCOMPLETE'});
      return {...lease,size,sha256:digest.digest('hex')};
    }catch(error){lease.dispose();throw error;}finally{closeSync(fd);}
  }
  return {save,saveStream};
}
