import test from 'node:test';
import assert from 'node:assert/strict';
import {managedTool,permissionChange,evaluateToolPermission,PERMISSION_TOOLS} from '../src/core/tool-permissions.mjs';
const local={channel:'desktop',id:'main',kind:'direct'},sender={type:'human',id:'local-owner',source:'desktop'};
const change=tool=>({expectedVersion:0,characterId:'role',scope:'role',field:'local',value:'allow',tool});
test('Client setter owns only Client namespaces; native DSH identifiers cannot become Client grants',()=>{
 for(const tool of ['native:read','native:write','native:bash','native:web_fetch','native:unknown_future_tool']){
  assert.equal(managedTool(tool),false);assert.throws(()=>permissionChange(change(tool)),{code:'PERMISSION_INVALID'});
  assert.equal(evaluateToolPermission({characterId:'role',tool,conversation:local,sender,records:[{characterId:'role',tool,scope:'role',policy:{local:'allow'}}]}),false);
 }
});
test('Client preview has its own denyable permission independent of native settings',()=>{
 for(const tool of ['preview_workspace']){
  assert(PERMISSION_TOOLS.some(row=>row.id===tool));assert.equal(managedTool(tool),true);
  const record={characterId:'role',tool,scope:'role',policy:{local:'deny'}};
  assert.equal(evaluateToolPermission({characterId:'role',tool,conversation:local,sender,records:[record]}),false);
  assert.equal(evaluateToolPermission({characterId:'role',tool,conversation:local,sender,records:[{...record,tool:'native:bash'}]}),true);
 }
});
test('Client web and plugin tools preserve their own defaults and explicit denial without consulting native grants',()=>{
 for(const tool of ['webfetch','websearch','plugin:suna-codex-image:suna_selfie']){
  assert.equal(managedTool(tool),true);assert.deepEqual(permissionChange(change(tool)),change(tool));
  const input={characterId:'role',tool,conversation:local,sender};
  assert.equal(evaluateToolPermission({...input,records:[{characterId:'role',tool:'native:bash',scope:'role',policy:{local:'deny'}}]}),true);
  assert.equal(evaluateToolPermission({...input,records:[{characterId:'role',tool,scope:'role',policy:{local:'deny'}}]}),false);
 }
});

import {createRoleRuntimePermissions} from '../src/core/runtime-permissions.mjs';
test('legacy native records require an explicit role confirmation and are never rewritten on read',async()=>{
 const rows=[{characterId:'a',tool:'native:bash',scope:'conversation',conversationId:'old',policy:{local:'deny'}}],original=structuredClone(rows),data=new Map([['a',{version:4,preset:'read-only'}]]);let writes=0;
 const service=createRoleRuntimePermissions({read:(_k,id)=>data.get(id),put:(_k,id,value)=>{writes++;data.set(id,{...value,version:data.get(id).version+1});},character:()=>{},getCatalog:async()=>({status:'connected',revision:'r',options:[{value:'read-only'},{value:'auto'}]}),getLegacyToolRecords:()=>rows});
 assert.equal((await service.get('a')).confirmationRequired,true);assert.equal(service.selection('a').preset,'read-only');assert.equal(service.selection('b').confirmationRequired,false);assert.equal(writes,0);
 await service.set({characterId:'a',preset:'read-only',expectedVersion:4,catalogRevision:'r'});assert.equal(writes,1);assert.equal(service.selection('a').confirmationRequired,false);assert.equal(service.selection('a').version,5);assert.deepEqual(rows,original);
 await assert.rejects(service.set({characterId:'a',preset:'auto',expectedVersion:4,catalogRevision:'r'}),{code:'VERSION_CONFLICT'});assert.equal(service.selection('a').preset,'read-only');
});
test('an unavailable or stale Runtime catalog never acknowledges migration or raises the saved preset',async()=>{
 for(const catalog of [{status:'disconnected',revision:null,options:[]},{status:'connected',revision:'new',options:[{value:'auto'}]}]){
  const data={version:3,preset:'read-only'},service=createRoleRuntimePermissions({read:()=>data,put:()=>assert.fail(),character:()=>{},getCatalog:async()=>catalog,getLegacyToolRecords:()=>[{characterId:'a',tool:'native:read',policy:{local:'deny'}}]});
  await assert.rejects(service.set({characterId:'a',preset:'auto',expectedVersion:3,catalogRevision:'old'}));assert.equal(service.selection('a').confirmationRequired,true);assert.equal(service.selection('a').preset,'read-only');
 }
});

test('current-speaker profiles remain a host-scoped Client capability rather than a new generic grant',()=>{assert.equal(managedTool('add_user_profile'),false);assert.equal(PERMISSION_TOOLS.some(row=>row.id==='add_user_profile'),false);assert.throws(()=>permissionChange(change('add_user_profile')),{code:'PERMISSION_INVALID'});});

test('historical dual-owner web/schedule records need confirmation; newly Client-owned records do not',()=>{
 for(const tool of ['bash','webfetch','websearch','cron'])for(const scope of ['role','account','conversation']){
  let records=[{characterId:'a',tool,scope,policy:{group:'deny',local:'deny'}}];
  const service=createRoleRuntimePermissions({read:()=>undefined,put:()=>assert.fail(),character:()=>{},getCatalog:async()=>({}),getLegacyToolRecords:()=>records});
  assert.equal(service.selection('a').confirmationRequired,true,tool+' '+scope);assert.equal(service.selection('b').confirmationRequired,false);
  records=[{...records[0],permissionBoundaryVersion:2}];assert.equal(service.selection('a').confirmationRequired,false);
 }
});
