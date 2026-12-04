import {createHash} from 'node:crypto';
import {groupHistoryProof} from './group-history.mjs';

const OPEN='<suna_group_decisions>',CLOSE='</suna_group_decisions>';
const plain=message=>(message.content??[]).filter(block=>block.type==='text').map(block=>block.text).join('');
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const quote=value=>JSON.stringify(value).replace(/[<>&]/g,c=>({'<':'\\u003c','>':'\\u003e','&':'\\u0026'})[c]);

function authored(message,scope){
 const source=message?.source;
 if(message?.role!=='user'||!source||Object.hasOwn(source,'rpcId')||Object.hasOwn(source,'principal'))return;
 const legacy=source.form==='notice'&&(source.kind==='suna-context'&&source.summary==='Client conversation context'||source.kind==='suna-ttuf'&&source.summary==='TTUF plugin message'&&typeof source.pluginId==='string'&&!message.id?.startsWith('ttuf-'));
 const text=plain(message);
 let parent;try{parent=groupHistoryProof(text,scope);}catch{return;}
 if(!parent)return;
 const proof=source.sunaGroupHistory;
 if(proof){if(['conversationId','characterId','start','end','sha256'].some(key=>proof[key]!==parent[key]))return;}
 else if(!legacy)return;
 const start=text.lastIndexOf(OPEN),end=start<0?-1:text.indexOf(CLOSE,start);
 if(start<parent.end||end<0)return;
 const raw=text.slice(start,end+CLOSE.length);
 let data;try{data=JSON.parse(raw.slice(OPEN.length,-CLOSE.length));}catch{return;}
 if(data?.source!=='group_scheduler'||!Array.isArray(data.decisions)||data.decisions.length>16)return;
 if(data.decisions.some(row=>!row||typeof row.batchId!=='string'||typeof row.anchorMessageId!=='string'||!Number.isSafeInteger(row.inputUpperSequence)||typeof row.decision?.shouldReply!=='boolean'||typeof row.decision.reason!=='string'||!Array.isArray(row.decision.resolvedReferences)))return;
 if(!message.content.some(block=>block.type==='text'&&block.text.includes(raw)))return;
 return {raw,data,records:data.decisions.map(row=>({row,key:createHash('sha256').update(JSON.stringify(canonical(row))).digest('hex')}))};
}

/** Stateless consumption over the actual active input, not queued raw events.
 * Exact prior decisions are kept once; a changed decision is a new fact. */
export function createGroupDecisionHistory(session,scope,{onProjection=()=>{}}={}){
 let processed=0;const authoredById=new Map();
 return messages=>{
  const events=session.snapshotEvents();
  for(;processed<events.length;processed++){
   const event=events[processed];if(event.type!=='user/message')continue;
   const message=event.data?.message??event.data,entry=authored(message,scope);
   if(entry)authoredById.set(message.id,entry);
  }
  const seen=new Set();let before=0,after=0,removedBytes=0,changed=false;
  const result=messages.map(message=>{
   const entry=authoredById.get(message.id);if(!entry||!message.content.some(block=>block.type==='text'&&block.text.includes(entry.raw)))return message;
   const kept=entry.records.filter(record=>{if(seen.has(record.key))return false;seen.add(record.key);return true;});
   before+=entry.records.length;after+=kept.length;
   if(kept.length===entry.records.length)return message;
   const replacement=OPEN+quote({...entry.data,decisions:kept.map(record=>record.row)})+CLOSE;
   const content=message.content.map(block=>{
    if(block.type!=='text')return block;const at=block.text.lastIndexOf(entry.raw);if(at<0)return block;
    changed=true;removedBytes+=Buffer.byteLength(entry.raw)-Buffer.byteLength(replacement);
    return {...block,text:block.text.slice(0,at)+replacement+block.text.slice(at+entry.raw.length)};
   });return {...message,content};
  });
  onProjection({before,after,removedBytes});return changed?result:messages;
 };
}

export function installGroupDecisionHistory(session,project){
 const own=Object.getOwnPropertyDescriptor(session,'deriveMessages'),previous=session.deriveMessages;
 const derived=function(...args){return project(Reflect.apply(previous,this,args));};
 Object.defineProperty(session,'deriveMessages',{configurable:true,writable:true,value:derived});
 return()=>{if(session.deriveMessages!==derived)return;if(own)Object.defineProperty(session,'deriveMessages',own);else delete session.deriveMessages;};
}
