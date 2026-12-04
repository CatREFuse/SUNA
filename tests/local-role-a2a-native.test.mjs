import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createA2aSessions} from '../plugins/suna-dsh/a2a-sessions.mjs';
const request=(chainId='chain')=>({contextId:'suna-a2a-'+randomUUID(),tools:['send_message','end_a2a_session'],a2a:{protocol:'SUNA_A2A_V1',chainId,characterId:'b',senderSessionId:'sender-session',runtimeId:'fixture-runtime'}});
test('a quiet A2A handle remains open across a week and closes with its owning bridge',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
 const cancelled=[],scope=createA2aSessions({runtimeId:'fixture-runtime',isOwnedSession:()=>true}),req=request(),run={contextId:req.contextId};
 await scope.prepare(req);scope.bind(run,req,r=>{r.canceled=true;cancelled.push(r);});
 t.mock.timers.tick(7*24*3600000);assert.deepEqual(cancelled,[]);scope.close();assert.deepEqual(cancelled,[run]);
});
test('end is scoped, waits true settlement, is idempotent and rejects stale/foreign ownership',async()=>{
 const scope=createA2aSessions({runtimeId:'fixture-runtime',now:()=>1000,isOwnedSession:()=>true}),req=request(),other=request('foreign'),cancelled=[];scope.prepare(req);scope.prepare(other);
 const one={contextId:req.contextId},two={contextId:other.contextId};let settleOne,settleTwo;one.execution=new Promise(r=>settleOne=()=>{one.settled=true;scope.settled(one);r();});two.execution=new Promise(r=>settleTwo=()=>{two.settled=true;scope.settled(two);r();});scope.bind(one,req,r=>{r.canceled=true;cancelled.push(r);settleOne();});scope.bind(two,other,r=>{r.canceled=true;cancelled.push(r);settleTwo();});
 await assert.rejects(scope.end({runtimeId:'fixture-runtime',chainId:'chain',contextIds:[other.contextId]}),{code:'A2A_SCOPE_INVALID'});const ack=await scope.end({runtimeId:'fixture-runtime',chainId:'chain',contextIds:[req.contextId]});assert.equal(ack.settled,true);await scope.end({runtimeId:'fixture-runtime',chainId:'chain',contextIds:[req.contextId]});assert.deepEqual(cancelled,[one]);assert.equal(two.canceled,undefined);assert.throws(()=>scope.prepare(req),{code:'A2A_SCOPE_INVALID'});scope.close();
});
test('untrusted extra fields, tools, human ingress and native permissions cannot enter A2A scopes',()=>{
 for(const patch of [{tools:['bash']},{tools:['screenshot']},{runtimePermission:{preset:'danger-full-access'}},{inputSource:{kind:'human'}},{nativeTools:{allow:['bash']}},{a2a:{protocol:'SUNA_A2A_V1',chainId:'x',characterId:'b',senderSessionId:'sender-session',runtimeId:'fixture-runtime',sessionId:'main'}}]){const scope=createA2aSessions({runtimeId:'fixture-runtime',now:()=>1000,isOwnedSession:()=>true});assert.throws(()=>scope.prepare({...request(),...patch}),{code:'A2A_SCOPE_INVALID'});scope.close();}
 const scope=createA2aSessions({runtimeId:'fixture-runtime',now:()=>1000,isOwnedSession:()=>true});assert.throws(()=>scope.prepare({contextId:'suna-a2a-'+randomUUID(),tools:[]}),{code:'A2A_SCOPE_INVALID'});scope.close();
});
test('bridge close and Host end race cancel once and wait actual handle settlement without a callback deadlock',async()=>{
 let settle,cancelCount=0;const scope=createA2aSessions({runtimeId:'fixture-runtime',now:()=>1000,isOwnedSession:()=>true}),req=request(),run={contextId:req.contextId};scope.prepare(req);scope.bind(run,req,r=>{r.canceled=true;cancelCount++;});run.execution=new Promise(r=>settle=()=>{run.settled=true;scope.settled(run);r();});
 let acked=false;const one=scope.end({runtimeId:'fixture-runtime',chainId:'chain',contextIds:[req.contextId]}).then(v=>(acked=true,v));scope.close();assert.equal(cancelCount,1);assert.equal(acked,false);settle();assert.equal((await one).settled,true);assert.equal((await scope.end({runtimeId:'fixture-runtime',chainId:'chain',contextIds:[req.contextId]})).settled,true);assert.equal(cancelCount,1);scope.close();
});
test('persisted ownership retires old A2A contexts across plugin restart, even with a new chain id',async t=>{
 const {mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),path=await import('node:path'),{createA2aState}=await import('../plugins/suna-dsh/a2a-state.mjs');const dir=await mkdtemp(path.join(tmpdir(),'a2a-state-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const first=await createA2aState(dir),scope=createA2aSessions({...first,now:()=>1000,isOwnedSession:()=>true}),req=request();req.a2a.runtimeId=first.runtimeId;await scope.prepare(req);await scope.end({chainId:'chain',contextIds:[req.contextId],runtimeId:first.runtimeId});await scope.flush();const second=await createA2aState(dir),fresh=createA2aSessions({...second,now:()=>1000,isOwnedSession:()=>true});assert.throws(()=>fresh.prepare({...req,a2a:{...req.a2a,chainId:'new-chain',runtimeId:second.runtimeId}}),{code:'A2A_SCOPE_INVALID'});assert.throws(()=>fresh.prepare({...request(),a2a:{...req.a2a,runtimeId:second.runtimeId}}),{code:'A2A_SCOPE_INVALID'});fresh.close();await fresh.flush();scope.close();await scope.flush();
});

test('A2A accepts the fixed intrinsic role tools while rejecting general system and channel tools',()=>{const scope=createA2aSessions({runtimeId:'fixture-runtime',now:()=>1000,isOwnedSession:()=>true});const names=['suna_self','suna_memory','suna_contacts','suna_create_bot','suna_create_group','suna_invite','suna_peer_message','suna_role_capabilities'];scope.prepare({...request(),tools:['send_message','end_a2a_session',...names]});for(const tool of ['read','write','screenshot','ask','request_credentials','suna_webfetch'])assert.throws(()=>scope.prepare({...request(),tools:[tool]}),{code:'A2A_SCOPE_INVALID'});scope.close();});
