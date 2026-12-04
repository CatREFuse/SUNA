import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {createRuntimeNativeToolsTransport} from '../src/runtime/runtime-native-tools-transport.mjs';
const binding={targetId:'fixture',generation:1,catalogRevision:2,bridgeCatalogRevision:'r'};
const catalog=()=>({...binding,status:'connected',tools:[{id:'native:bash',available:true,effectiveEnabled:true}]});
const drain=()=>new Promise(resolve=>setImmediate(resolve));
test('heartbeat contains no Client tool decision and does not overlap a held receipt',async t=>{
 const seen=[];let release;
 const transport=createRuntimeNativeToolsTransport({binding,allow:['bash'],heartbeatMs:100,post:async body=>{seen.push(body);if(body.action==='heartbeat')return new Promise(resolve=>{release=resolve;});}});t.after(()=>transport.close());
 await delay(140);assert.deepEqual(seen,[{action:'heartbeat'}]);release({ok:true,active:true});await drain();
 await transport.close();assert.deepEqual(seen,[{action:'heartbeat'},{action:'revoke'}]);
});
test('an already-aborted run never heartbeats and closing twice revokes only once',async()=>{
 const seen=[],transport=createRuntimeNativeToolsTransport({binding,allow:['bash'],signals:[AbortSignal.abort()],post:async body=>seen.push(body)});
 await Promise.all([transport.close(),transport.close()]);assert.equal(transport.revoked,true);assert.deepEqual(seen,[{action:'revoke'}]);
});
for(const response of [()=>({ok:true,active:false}),()=>({ok:false,active:true}),()=>{throw Error('connection lost');}])test('a failed lifecycle receipt permanently revokes instead of falling back to Client authorization',async()=>{
 const seen=[],transport=createRuntimeNativeToolsTransport({binding,allow:['bash'],post:async body=>{seen.push(body);if(body.action==='heartbeat')return response();}});
 await drain();assert.equal(transport.revoked,true);await transport.close();assert.deepEqual(seen,[{action:'heartbeat'},{action:'revoke'}]);
});
test('equivalent availability reads preserve a run; generation and capability changes revoke it',async()=>{
 for(const alter of [state=>state.generation++,state=>state.tools[0].effectiveEnabled=false,state=>state.status='disconnected']){
  const seen=[],transport=createRuntimeNativeToolsTransport({binding,allow:['bash'],post:async body=>{seen.push(body);return{ok:true,active:true};}});
  await transport.policyChanged(catalog());assert.equal(transport.revoked,false);const changed=catalog();alter(changed);await transport.policyChanged(changed);assert.equal(transport.revoked,true);await transport.close();assert.deepEqual(seen,[{action:'heartbeat'},{action:'revoke'}]);
 }
});
test('unexpected legacy approval events revoke native authority without answering a tool decision',async()=>{
 const seen=[],transport=createRuntimeNativeToolsTransport({binding,allow:['bash'],post:async body=>{seen.push(body);return{ok:true,active:true};}});
 assert.equal(transport.handle({type:'tool-result'}),false);assert.equal(transport.handle({type:'native-tool-authorization',name:'bash',arguments:{command:'arbitrary'}}),true);await transport.close();assert.deepEqual(seen,[{action:'heartbeat'},{action:'revoke'}]);
});

test('unacknowledged heartbeat timeouts cannot renew the ten-second lease',async t=>{
 const events=[],reasons=[];
 let at=0;
 const transport=createRuntimeNativeToolsTransport({binding,allow:['bash'],heartbeatMs:100,now:()=>at,onRevoked:reason=>reasons.push(reason),post:async body=>{
   events.push(body.action);
   if(body.action==='heartbeat')throw new DOMException('fixture timeout','TimeoutError');
 }});
 t.after(()=>transport.close());
 await drain();assert.equal(transport.revoked,false);
 at=10000;
 await delay(140);
 assert.deepEqual(events,['heartbeat','revoke']);
 assert.deepEqual(reasons,['heartbeat-expired']);
});

test('administrator authority loss stops the native heartbeat before it renews access',async()=>{
 const events=[], reasons=[];
 let current=true;
 const transport=createRuntimeNativeToolsTransport({binding,allow:['bash'],heartbeatMs:100,
  revalidate:async()=>current,onRevoked:reason=>reasons.push(reason),post:async body=>{events.push(body.action);return{ok:true,active:true};}});
 await drain();
 current=false;
 await delay(140);
 await transport.close();
 assert.deepEqual(events,['heartbeat','revoke']);
 assert.deepEqual(reasons,['host-filesystem-authority-revoked']);
});
