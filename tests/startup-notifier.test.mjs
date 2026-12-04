import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createStartupNotifier,reviewedStartupNotes} from '../src/server/startup-notifier.mjs';
import {createStartupNotificationChannel} from '../src/server/startup-notification-channel.mjs';

const target={accountId:'a',characterId:'role',pluginId:'suna-napcat',administratorUid:'123456',expectedSelfId:'999999'};
const notes={revision:'reviewed-v1',changes:['已审查的功能更新。']};
const ok={status:'ok',retcode:0,data:{message_id:'18446744073709551615'}};
async function fixture(t){const directory=await mkdtemp(path.join(tmpdir(),'suna-startup-notice-')),file=path.join(directory,'notices.sqlite'),instances=[],sent=[];let at=1000,ready=true;
 const options={file,version:'0.3.0',notes,now:()=>at,pollIntervalMs:1,maxWaitMs:20,delay:async ms=>{at+=ms;},channel:{targets:()=>[target],prepare:async()=>ready?{}:null,send:async(t,l,text)=>{sent.push({target:t,text});return ok;}}};
 t.after(async()=>{await Promise.all(instances.map(n=>n.close()));await rm(directory,{recursive:true,force:true});});
 return {file,sent,options,setReady:v=>{ready=v},advance:()=>{at+=1000},create(patch={}){const n=createStartupNotifier({...options,...patch});instances.push(n);return n;},rows(){const d=new DatabaseSync(file,{readOnly:true});try{return d.prepare('SELECT * FROM notices').all();}finally{d.close();}}};
}
test('same boot persists one private-account notice across repeated start, reconnect and concurrent notifier instances',async t=>{
 const f=await fixture(t),a=f.create({startupId:'boot-one'}),b=f.create({startupId:'boot-one'});await Promise.all([a.start(),a.start(),b.start()]);assert.equal(f.sent.length,1);assert.deepEqual(a.status(),[{account:'a',status:'confirmed',messageId:'18446744073709551615',acknowledgement:'completed'}]);await a.close();await b.close();const reopened=f.create({startupId:'boot-one'});await reopened.start();assert.equal(f.sent.length,1);assert.equal(f.rows().length,1);
});
test('each actual new boot sends once; unchanged release says no new features, a reviewed revision reports its changes',async t=>{
 const f=await fixture(t);await f.create({startupId:'one'}).start();assert.match(f.sent[0].text,/已审查的功能更新/);f.advance();await f.create({startupId:'two'}).start();assert.match(f.sent[1].text,/没有新增已登记/);f.advance();await f.create({startupId:'three',notes:{revision:'v2',changes:['第二项已上线功能。']}}).start();assert.match(f.sent[2].text,/第二项已上线功能/);assert.equal(f.rows().length,3);
});
test('version mismatch, malformed and unsafe changelogs fall back without private content',()=>{
 for(const changes of [['Bearer secret'],['/Users/person/private'],['https://private.invalid/token'],['apiKey=secret'],['x\ny']])assert.deepEqual(reviewedStartupNotes({schemaVersion:1,version:'1',revision:'r',changes},'1'),{revision:'unregistered',changes:[]});assert.deepEqual(reviewedStartupNotes({schemaVersion:1,version:'2',revision:'r',changes:['not loaded']},'1'),{revision:'unregistered',changes:[]});
});
test('readiness may be polled before sending; timeout expires without dispatch',async t=>{
 const f=await fixture(t);let reads=0;const a=f.create({startupId:'delayed',channel:{...f.options.channel,prepare:async()=>++reads>=3?{}:null}});await a.start();assert.equal(reads,3);assert.equal(f.sent.length,1);f.advance();f.setReady(false);const b=f.create({startupId:'offline'});await b.start();assert.equal(b.status()[0].status,'expired');assert.equal(f.sent.length,1);
});
test('network error, missing receipt and definite failure are terminal and never retry',async t=>{
 const f=await fixture(t);for(const [i,result]of [null,{status:'ok',retcode:0,data:{file_id:'wrong'}},{status:'failed',retcode:1200,message:'private token'}].entries()){
  let sends=0;const a=f.create({startupId:'failure-'+i,channel:{...f.options.channel,send:async()=>{sends++;if(!result)throw Error('Bearer private');return result;}}});await a.start();await a.start();assert.equal(sends,1);assert.equal(a.status()[0].status,i===2?'failed':'unknown');
 }assert.ok(f.rows().every(row=>!JSON.stringify(row).includes('Bearer')));
});
test('durable claimed slot is not retried after interrupted acknowledgement or same-boot recovery',async t=>{
 const f=await fixture(t);let entered,release;const started=new Promise(r=>entered=r),held=new Promise(r=>release=r);const a=f.create({startupId:'interrupted',channel:{...f.options.channel,send:async()=>{entered();await held;return ok;}}});const pending=a.start();await started;assert.equal(f.rows()[0].status,'claimed');await a.close();await pending;release();const b=f.create({startupId:'interrupted'});await b.start();assert.equal(b.status()[0].status,'unknown');assert.equal(f.sent.length,0);
});
test('shutdown cancels readiness waiting without sending or leaving a timer',async t=>{
 const f=await fixture(t);let enter;const waiting=new Promise(r=>enter=r);const a=f.create({startupId:'shutdown',channel:{...f.options.channel,prepare:async()=>null},delay:async(ms,signal)=>{enter();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));}});const pending=a.start();await waiting;await Promise.all([a.close(),a.close(),pending]);assert.equal(f.rows()[0].status,'cancelled');assert.equal(f.sent.length,0);
});
test('all configured account/admin pairs are distinct; unbound administrator is never guessed',async t=>{
 const f=await fixture(t);const a=f.create({startupId:'two-accounts',channel:{...f.options.channel,targets:()=>[target,{...target,accountId:'b'}]}});await a.start();assert.equal(f.sent.length,2);assert.equal(new Set(f.rows().map(r=>r.account)).size,2);assert.throws(()=>f.create({startupId:'bad-target',channel:{...f.options.channel,targets:()=>[{...target,administratorUid:''}]}}),/TARGET_INVALID/);
});

function channelFixture(){
 let record={...target,platform:'qq',selfId:target.expectedSelfId,config:{expectedSelfId:target.expectedSelfId}},connection={status:'connected',enabled:true,generation:1};const calls=[],state={online:true,uin:target.expectedSelfId,permission:true};
 const host={connection:()=>connection,execute:async(accountId,action,params)=>{calls.push({accountId,action,params});if(action==='get_status')return {status:'ok',retcode:0,data:{online:state.online}};if(action==='get_login_info'){await state.beforeIdentity?.();return {status:'ok',retcode:0,data:{user_id:state.uin}};}return ok;}};
 const router={account:()=>record,list:()=>({connections:[{...record,administratorStatus:{ready:state.permission}}]}),permissionStatus:()=>({ready:state.permission,administratorUid:record.administratorUid})};return {channel:createStartupNotificationChannel({router,host}),state,calls,get record(){return record},get connection(){return connection},replace:()=>{record={...record}},signal:new AbortController().signal};
}
test('real channel port verifies online identity then sends only trusted bound administrator in a private native message',async()=>{
 const f=channelFixture();assert.deepEqual(f.channel.targets(),[target]);const lease=await f.channel.prepare(target,{signal:f.signal});await f.channel.send(target,lease,'reviewed text',{signal:f.signal});assert.deepEqual(f.calls.map(c=>c.action),['get_status','get_login_info','send_msg']);assert.deepEqual(f.calls.at(-1).params,{message_type:'private',user_id:'123456',message:[{type:'text',data:{text:'reviewed text'}}]});
});
test('offline, identity mismatch, absent admin permission and unknown self identity cannot dispatch',async()=>{
 for(const mode of ['offline','mismatch','permission','no-self']){const f=channelFixture();if(mode==='offline')f.state.online=false;if(mode==='mismatch')f.state.uin='777777';if(mode==='permission')f.state.permission=false;if(mode==='no-self'){delete f.record.selfId;f.record.config={};}assert.equal(await f.channel.prepare(target,{signal:f.signal}),null);assert.ok(f.calls.every(c=>c.action!=='send_msg'));}
});
test('account replacement, reconnect generation, config/admin/role changes and stop invalidate prepared sends',async()=>{
 for(const mode of ['replacement','generation','config','admin','role','stop']){const f=channelFixture(),lease=await f.channel.prepare(target,{signal:f.signal});if(mode==='replacement')f.replace();if(mode==='generation')f.connection.generation++;if(mode==='config')f.record.config={...f.record.config};if(mode==='admin')f.record.administratorUid='333333';if(mode==='role')f.record.characterId='other';if(mode==='stop')f.connection.status='disconnected';await assert.rejects(f.channel.send(target,lease,'text',{signal:f.signal}),e=>e.preDispatch===true);assert.ok(f.calls.every(c=>c.action!=='send_msg'));}
});
test('binding changes while login verification is pending cannot produce a ready lease',async()=>{const f=channelFixture();f.state.beforeIdentity=()=>{f.record.administratorUid='333333'};assert.equal(await f.channel.prepare(target,{signal:f.signal}),null);});

test('a dispatch timeout remains unknown after a late acknowledgement and is never automatically retried',async t=>{
 const f=await fixture(t);let sends=0,release;const held=new Promise(r=>release=r),keepAlive=setTimeout(()=>{},100);t.after(()=>clearTimeout(keepAlive));const a=f.create({startupId:'timeout',operationTimeoutMs:5,channel:{...f.options.channel,send:async()=>{sends++;await held;return ok;}}});await a.start();assert.equal(a.status()[0].status,'unknown');release();await new Promise(setImmediate);await a.start();assert.equal(sends,1);assert.equal(a.status()[0].status,'unknown');
});
test('a disconnected bound admin is waited for but targets added after this boot are not silently substituted',async()=>{
 const f=channelFixture();f.connection.status='disconnected';assert.deepEqual(f.channel.targets(),[target]);assert.equal(await f.channel.prepare(target,{signal:f.signal}),null);f.record.administratorUid='333333';f.connection.status='connected';assert.equal(await f.channel.prepare(target,{signal:f.signal}),null);
});
test('notes content is fingerprinted even if an author forgets to update its revision',async t=>{
 const f=await fixture(t);await f.create({startupId:'original'}).start();assert.throws(()=>f.create({startupId:'original',notes:{revision:'reviewed-v1',changes:['different text']}}),/BOOT_CONFLICT/);f.advance();await f.create({startupId:'changed-content',notes:{revision:'reviewed-v1',changes:['different text']}}).start();assert.match(f.sent[1].text,/different text/);
});
