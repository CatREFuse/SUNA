import {lstat,mkdir,open,rename,rm} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
const fail=code=>{throw Object.assign(new Error(code),{code})};
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const clone=v=>JSON.parse(JSON.stringify(v));
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
async function read(file,fallback,raw=false){let descriptor;try{descriptor=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);const stat=await descriptor.stat();if(!stat.isFile()||stat.nlink!==1||stat.size>1024*1024)fail('DSH_PLUGIN_PROFILE_INVALID');const text=await descriptor.readFile('utf8');if(Buffer.byteLength(text)>1024*1024)fail('DSH_PLUGIN_PROFILE_INVALID');return raw?text:JSON.parse(text)}catch(e){if(e.code==='ENOENT')return clone(fallback);if(e.code?.startsWith('DSH_PLUGIN_'))throw e;fail('DSH_PLUGIN_PROFILE_INVALID')}finally{await descriptor?.close()}}
async function atomic(file,value){const temp=file+'.'+randomUUID()+'.tmp';let fd;try{fd=await open(temp,'wx',0o600);await fd.writeFile(typeof value==='string'?value:JSON.stringify(value,null,2)+'\n');await fd.sync();await fd.close();fd=null;await rename(temp,file)}finally{await fd?.close();await rm(temp,{force:true})}}
function validLayer(layer){if(!plain(layer)||layer.version!==1||!plain(layer.dependencies)||!Array.isArray(layer.bundles)||typeof layer.patch!=='string'||Buffer.byteLength(layer.patch)>1024*1024||Object.keys(layer.dependencies).length>256||layer.bundles.length>256)fail('DSH_PLUGIN_PROFILE_INVALID');for(const[k,v]of Object.entries(layer.dependencies))if(!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(k)||typeof v!=='string'||!v||v.length>4096||/[\0\r\n]/.test(v))fail('DSH_PLUGIN_PROFILE_INVALID');if(layer.bundles.some(n=>typeof n!=='string'||!n||n.length>200)||new Set(layer.bundles).size!==layer.bundles.length)fail('DSH_PLUGIN_PROFILE_INVALID');return layer}
/** The official user YAML remains opaque: preserve comments, tags and conditions without evaluating them. */
export function splitManagedProfile({manifest,patch,baseManifest}){
 if(!plain(manifest)||typeof patch!=='string'||!plain(baseManifest))fail('DSH_PLUGIN_PROFILE_INVALID');
 const ownNames=new Set([...Object.keys(baseManifest.dependencies??{}),...(baseManifest.dsh?.profile?.bundles??[])]);
 return validLayer({version:1,dependencies:Object.fromEntries(Object.entries(manifest.dependencies??{}).filter(([name])=>!ownNames.has(name))),bundles:(manifest.dsh?.profile?.bundles??[]).filter(name=>!ownNames.has(name)),patch});
}
export function composeManagedProfile({baseManifest,basePatch,layer}){
 validLayer(layer);const ownNames=new Set([...Object.keys(baseManifest.dependencies??{}),...(baseManifest.dsh?.profile?.bundles??[])]);
 if(Object.keys(layer.dependencies).some(n=>ownNames.has(n))||layer.bundles.some(n=>ownNames.has(n)))fail('DSH_PLUGIN_PROTECTED');
 const manifest=clone(baseManifest);manifest.dependencies={...manifest.dependencies,...clone(layer.dependencies)};manifest.dsh={...manifest.dsh,profile:{...manifest.dsh?.profile,bundles:[...(baseManifest.dsh?.profile?.bundles??[]),...layer.bundles]}};
 return{manifest,patch:layer.patch,base:clone(basePatch)};
}
/** Base CLI overlay is a separate high-priority --patch file. Caller owns the Profile lifecycle lock. */
export async function createManagedProfileLayers({directory,baseManifest,basePatch,write=atomic}){
 await mkdir(directory,{recursive:true,mode:0o700});const info=await lstat(directory);if(!info.isDirectory()||info.isSymbolicLink())fail('DSH_PLUGIN_PROFILE_INVALID');
 const files={manifest:path.join(directory,'package.json'),patch:path.join(directory,'cordis.patch.yml'),layer:path.join(directory,'suna-user-plugins.json'),base:path.join(directory,'suna-base.patch.json')};
 let queue=Promise.resolve();const serialize=fn=>{const task=queue.then(fn);queue=task.catch(()=>{});return task};
 async function snapshot(){const manifest=await read(files.manifest,baseManifest),patch=await read(files.patch,'[]\n',true),layer=await read(files.layer,{version:1,dependencies:{},bundles:[],patch:'[]\n'}),base=await read(files.base,basePatch);return{manifest,patch,layer,base,revision:digest({manifest,patch,layer,base})}}
 async function transaction(expected,next){const before=await snapshot();if(expected!==before.revision)fail('DSH_PLUGIN_CONFLICT');const changed=[];try{for(const key of['layer','manifest','patch','base']){await write(files[key],next[key]);changed.push(key)}}catch{let restored=true;for(const key of changed.reverse())try{await atomic(files[key],before[key])}catch{restored=false}fail(restored?'DSH_PLUGIN_PROFILE_WRITE_FAILED':'DSH_PLUGIN_OPERATION_UNKNOWN')}return snapshot()}
 return{snapshot,basePatchPath:files.base,
  prepare:()=>serialize(async()=>{const before=await snapshot(),has=key=>lstat(files[key]).then(()=>true,e=>{if(e.code!=='ENOENT')throw e;return false}),[hasLayer,hasManifest,hasPatch]=await Promise.all([has('layer'),has('manifest'),has('patch')]);const saved=hasLayer?composeManagedProfile({baseManifest,basePatch,layer:validLayer(before.layer)}):before;const layer=splitManagedProfile({manifest:hasManifest?before.manifest:saved.manifest,patch:hasPatch?before.patch:saved.patch,baseManifest});return transaction(before.revision,{...composeManagedProfile({baseManifest,basePatch,layer}),layer})}),
  capture:expected=>serialize(async()=>{const before=await snapshot();if(expected!==before.revision)fail('DSH_PLUGIN_CONFLICT');const layer=splitManagedProfile({...before,baseManifest});return transaction(expected,{...composeManagedProfile({baseManifest,basePatch,layer}),layer})}),
  replace:(expected,layer)=>serialize(async()=>transaction(expected,{...composeManagedProfile({baseManifest,basePatch,layer}),layer:clone(layer)})),
 };
}
