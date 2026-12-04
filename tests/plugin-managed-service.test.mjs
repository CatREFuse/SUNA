import test from 'node:test';
import assert from 'node:assert/strict';
import {createPluginUIService} from '../src/plugins/ui-service.mjs';

function fixture(){
 const accounts=[],instances=[],calls=[];
 const manifests=['suna-napcat','suna-other'].map(id=>({id,kind:'channel',platform:'qq',configSchema:{}}));
 const channelHost={plugins:new Map(manifests.map(manifest=>[manifest.id,{manifest}])),getLoginQr:async()=>({status:'wait',online:false,qrContent:'https://example.invalid/fixture-login'})};
 const manager={availability:async()=>({available:true,canCreate:true}),list:()=>instances,get:id=>instances.find(x=>x.id===id),
  create:async({characterId,requestId})=>{const old=instances.find(x=>x.requestId===requestId);if(old){if(old.characterId!==characterId)throw new Error('IDEMPOTENCY_CONFLICT');return old;}const row={id:'instance-'+instances.length,characterId,requestId,status:'running',createdAt:'fixture'};instances.push(row);calls.push('spawn');return row;},
  connection:()=>({transport:'webui-action',webuiUrl:'http://127.0.0.1:12345',webuiToken:'private-token',receiveEvents:false,autoReply:false}),
  bindAccount:async(id,accountId)=>{manager.get(id).accountId=accountId;},stop:async id=>{calls.push('stop');manager.get(id).status='stopped';},remove:async id=>{calls.push('remove-instance');manager.get(id).status='removed';}};
 const channelRouter={list:()=>({connections:accounts}),create:async input=>{calls.push(input);await Promise.resolve();const row={...input,config:{...input.config}};delete row.config.webuiToken;accounts.push(row);return row;},remove:async key=>{calls.push('remove-account');accounts.splice(accounts.findIndex(x=>x.accountId===key),1);return {ok:true}},update:async()=>{calls.push('update');return {ok:true}}};
 const book={snapshot:()=>({characters:[{id:'aiko',name:'助手',avatarUrl:'/mockup/avatars/sample-1.jpg'},{id:'plana',name:'同行者'}]})};
 const characterAvatars={get:async character=>{calls.push(['avatar',character.id]);return {dataUrl:'data:image/png;base64,fixture'}}};
 const service=createPluginUIService({channelHost,channelRouter,pluginHost:{plugins:new Map()},book,characterAvatars,managedNapcat:manager});
 const rpc=(method,params={},id='suna-napcat')=>service.rpc(id,{method,params});return {rpc,manager,accounts,instances,calls,channelRouter};
}
test('managed creation is serialized, idempotent, genuinely manager-backed and returns no private connection',async()=>{
 const f=fixture(),params={characterId:'aiko',requestId:'request-123'};
 const [a,b]=await Promise.all([f.rpc('channels.managed.create',params),f.rpc('channels.managed.create',params)]);
 assert.equal(a.accountId,b.accountId);assert.equal(a.instanceId,'instance-0');assert.equal(a.state,'awaiting-login');assert.equal(a.login.status,'wait');assert.equal(f.instances.length,1);assert.equal(f.accounts.length,1);
 assert.equal(f.calls.filter(x=>x==='spawn').length,1);const created=f.calls.find(x=>typeof x==='object'&&!Array.isArray(x));assert.equal(created.config.webuiToken,'private-token');assert.equal(created.config.receiveEvents,false);assert.equal(created.config.autoReply,false);assert.equal(created.autoConnect,false);
 assert.doesNotMatch(JSON.stringify([a,b,await f.rpc('context')]),/private-token/);assert.equal((await f.rpc('context')).managedNapcat.available,true);
 await assert.rejects(f.rpc('channels.managed.create',{...params,characterId:'plana'}),/CONFLICT/);
 await assert.rejects(f.rpc('channels.managed.create',params,'suna-other'),/UNSUPPORTED/);
});
test('local role avatar is scoped to plugin binding and cannot use caller supplied URL',async()=>{
 const f=fixture();await assert.rejects(f.rpc('characters.avatar',{characterId:'aiko'}),/FORBIDDEN/);
 f.accounts.push({accountId:'existing',pluginId:'suna-napcat',characterId:'aiko'});
 assert.match((await f.rpc('characters.avatar',{characterId:'aiko',url:'https://evil.invalid'})).dataUrl,/^data:image\/png/);
 assert.deepEqual(f.calls,[['avatar','aiko']]);await assert.rejects(f.rpc('characters.avatar',{characterId:'aiko'},'suna-other'),/FORBIDDEN/);
});
test('unavailable manager and invalid role do not silently create connection records',async()=>{
 const f=fixture();f.manager.availability=async()=>({available:false,canCreate:false,reason:'RUNTIME_MISSING'});
 assert.equal((await f.rpc('context')).managedNapcat.available,false);await assert.rejects(f.rpc('channels.managed.create',{characterId:'aiko',requestId:'request-123'}),/RUNTIME_MISSING/);assert.equal(f.accounts.length,0);assert.equal(f.instances.length,0);
 f.manager.availability=async()=>({available:true,canCreate:true});await assert.rejects(f.rpc('channels.managed.create',{characterId:'unknown',requestId:'request-123'}),/CHARACTER/);assert.equal(f.instances.length,0);
});
test('managed records cannot be retargeted to existing account endpoint and removal stops only their instance',async()=>{
 const f=fixture();const a=await f.rpc('channels.managed.create',{characterId:'aiko',requestId:'request-123'});
 await assert.rejects(f.rpc('channels.update',{accountId:a.accountId,config:{webuiUrl:'http://127.0.0.1:6099'}}),/MANAGED/);assert.equal(f.calls.includes('update'),false);
 await f.rpc('channels.remove',{accountId:a.accountId});assert.equal(f.accounts.length,0);assert.ok(f.calls.indexOf('remove-instance')<f.calls.indexOf('remove-account'));
});
