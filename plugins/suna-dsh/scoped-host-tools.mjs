import path from 'node:path';

export const SCOPED_HOST_TOOLS_CAPABILITY='scoped-host-tools-v1';
const name=/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/u;
const isPlain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fields=(value,keys)=>isPlain(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";

export function validScopedHostTools(value){
  if(!fields(value,['version','port','files','nodeLaunchers'])||value.version!==1||
    !Number.isInteger(value.port)||value.port<1||value.port>65535||!isPlain(value.files)||!isPlain(value.nodeLaunchers))
    return false;
  const files=Object.entries(value.files),launchers=Object.entries(value.nodeLaunchers);
  return files.length>0&&files.length<=8&&launchers.length>0&&launchers.length<=4&&
    files.every(([key,contents])=>name.test(key)&&key.length<=64&&
      typeof contents==='string'&&Buffer.byteLength(contents)<=16*1024)&&
    launchers.every(([key,launcher])=>/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/u.test(key)&&
      !Object.hasOwn(value.files,key)&&fields(launcher,['entry','config'])&&
      typeof launcher.entry==='string'&&launcher.entry.endsWith('.mjs')&&Object.hasOwn(value.files,launcher.entry)&&
      typeof launcher.config==='string'&&launcher.config.endsWith('.json')&&Object.hasOwn(value.files,launcher.config));
}

export function scopedHostToolchain(value,{nodePath,toolDirectory,existing}){
  if(!validScopedHostTools(value))throw new Error('Invalid scoped host tools');
  const occupied=new Set(Object.keys(existing.toolFiles).concat(Object.keys(existing.commands),Object.keys(existing.launchers)));
  if([...Object.keys(value.files),...Object.keys(value.nodeLaunchers)].some(key=>occupied.has(key)))
    throw new Error('Scoped host tool conflicts with native toolchain');
  const launchers=Object.fromEntries(Object.entries(value.nodeLaunchers).map(([key,{entry,config}])=>
    [key,'#!/bin/sh\nexec '+quote(nodePath)+' '+quote(path.join(toolDirectory,entry))+' '+quote(path.join(toolDirectory,config))+' "$@"\n']));
  return {...existing,toolFiles:{...existing.toolFiles,...value.files},launchers:{...existing.launchers,...launchers}};
}
