import test from 'node:test';import assert from 'node:assert/strict';
import {createDirectInputQueue} from '../src/core/direct-input-queue.mjs';
const flush=async()=>{for(let i=0;i<10;i++)await Promise.resolve()};
function fixture(extra={}){const store=new Map(),calls=[];const options={list:()=>[...store.values()],get:id=>store.get(id),save:(id,value)=>{store.set(id,value);return value},clock:()=>new Date().toISOString(),active:()=>null,busy:()=>false,start:item=>{calls.push(item);return {runId:'run',completion:Promise.resolve({status:'cancelled',code:'RUN_CANCELLED'})}},deliver:async()=>{throw Error('unexpected delivery')},isOpen:()=>true,...extra};return {queue:createDirectInputQueue(options),store,calls,options}}
const message=(id,patch={})=>({id,conversationId:'conv',requestId:id,text:id,sequence:1,...patch});
test('recover never replays queued, accepted or in-flight inputs after process loss',async()=>{
 const f=fixture({busy:()=>true});for(const status of ['queued','sending','accepted','admitted','unknown']){const item=f.queue.offer(message(status),'role');f.store.set(item.id,{...item,status})}await flush();f.queue.recover();assert.deepEqual([...f.store.values()].map(x=>x.status),['cancelled','unknown','unknown','admitted','unknown']);assert.equal(f.calls.length,0);
});
test('an attachment admission racing another run remains intact for its own run, never steers text alone',async()=>{
 let running={runId:'old',ready:true};const f=fixture({active:()=>running});const item=f.queue.offer(message('file',{attachments:[{id:'attachment'}]}),'role');await flush();assert.equal(f.store.get(item.id).status,'queued');assert.equal(f.calls.length,0);running=null;f.queue.wake('conv');await flush();assert.equal(f.calls.length,1);assert.equal(f.calls[0].requiresRun,true);assert.equal(f.store.get(item.id).status,'failed');
});
test('a run cancelled while awaiting a concurrency slot resolves its input rather than leaving sending forever',async()=>{
 const f=fixture();const item=f.queue.offer(message('queued-run'),'role');await flush();assert.equal(f.store.get(item.id).status,'failed');assert.equal(f.store.get(item.id).errorCode,'RUN_CANCELLED');assert.equal(f.calls.length,1);
});
test('run finish before a delayed definite rejection still dispatches the input once in the next run',async()=>{
 let resolve,running={runId:'old',ready:true};const reply=new Promise(r=>resolve=r);const f=fixture({active:()=>running,deliver:()=>reply});const item=f.queue.offer(message('race'),'role');await flush();assert.equal(f.store.get(item.id).status,'sending');running=null;f.queue.finish({id:'old',conversationId:'conv'});assert.equal(f.store.get(item.id).status,'sending');resolve({accepted:false,reason:'settling'});await flush();assert.equal(f.calls.length,1);assert.equal(f.calls[0].messageId,'race');assert.equal(f.store.get(item.id).appliedMode,'run');
});
test('cancel requested during a POST and run completion cannot replay a later definite rejection',async()=>{
 let resolve,running={runId:'old',ready:true};const reply=new Promise(r=>resolve=r);const f=fixture({active:()=>running,deliver:()=>reply});const item=f.queue.offer(message('cancel-race'),'role');await flush();f.queue.cancel('conv');running=null;f.queue.finish({id:'old',conversationId:'conv'});resolve({accepted:false,reason:'idle'});await flush();assert.equal(f.store.get(item.id).status,'cancelled');assert.equal(f.calls.length,0);
});

function virtualTime(){
 let current=0,sequence=0;const scheduled=new Map();
 return {now:()=>current,setTimeout(fn,ms){const id=++sequence;scheduled.set(id,{fn,at:current+ms});return id;},clearTimeout(id){scheduled.delete(id);},
  async advance(ms){await flush();const end=current+ms;
   for(;;){const first=[...scheduled].sort((a,b)=>a[1].at-b[1].at)[0];if(!first||first[1].at>end)break;
    current=first[1].at;scheduled.delete(first[0]);first[1].fn();await flush();}
   current=end;await flush();}
 };
}
test('five seconds of silence per role conversation, duplicates do not reset and distinct closed windows remain ordered',async()=>{
 const timers=virtualTime(),f=fixture({timers});const send=(id,sequence,conversationId='conv')=>f.queue.offer(message(id,{sequence,conversationId}),conversationId,{debounce:true});
 send('first',1);send('other',1,'other');await timers.advance(4999);send('second',2);await timers.advance(1);
 assert.deepEqual(f.calls.map(item=>item.messageIds),[['other']]);await timers.advance(4998);
 send('first',1);assert.equal(f.calls.length,1);await timers.advance(1);assert.deepEqual(f.calls[1].messageIds,['first','second']);
 await timers.advance(1);send('next',3);await timers.advance(4999);assert.equal(f.calls.length,2);await timers.advance(1);assert.deepEqual(f.calls[2].messageIds,['next']);
});
test('restart recovers only unsent private batches at their persisted deadline; ambiguous in-flight delivery stays unknown',async()=>{
 const timers=virtualTime(),f=fixture({timers});const first=f.queue.offer(message('persisted'),'role',{debounce:true});
 await timers.advance(4200);f.queue.cancel('conv',{shutdown:true});f.queue.close();
 const reopened=createDirectInputQueue(f.options);reopened.recover();await timers.advance(799);assert.equal(f.calls.length,0);
 await timers.advance(1);assert.deepEqual(f.calls[0].messageIds,['persisted']);
 f.store.set(first.id,{...first,status:'sending'});reopened.recover();await timers.advance(5000);assert.equal(f.store.get(first.id).status,'unknown');assert.equal(f.calls.length,1);
});

test('active batch receipts settle after queue closure without reading storage',async()=>{
 const timers=virtualTime();
 let complete,open=true;
 const completion=new Promise(resolve=>{complete=resolve;});
 const f=fixture({timers,isOpen:()=>open,start:()=>({runId:'active-run',completion}),
  batchMembers:id=>{assert.ok(open,'storage is already closed');return [...f.store.values()].filter(item=>item.batchId===id);}});
 const first=f.queue.offer(message('first'),'role',{debounce:true});
 const second=f.queue.offer(message('second',{sequence:2}),'role',{debounce:true});
 const receipts=[f.queue.wait(first),f.queue.wait(second)];
 await timers.advance(5000);
 const queued=f.queue.offer(message('later',{sequence:3}),'role',{debounce:true});
 const queuedReceipt=f.queue.wait(queued);
 open=false;
 f.queue.close();
 const result={status:'failed',code:'RUN_SHUTDOWN'};
 complete(result);
 assert.deepEqual(await Promise.all(receipts),[result,result]);
 assert.equal(await queuedReceipt,null);
});

test('private event domains share the human trailing gate without merging their tools or source order',async()=>{
 const timers=virtualTime();let running=null,complete;
 const f=fixture({timers,active:()=>running,start:item=>{f.calls.push(item);running={runId:item.id,ready:false};return {runId:item.id,completion:new Promise(resolve=>complete=()=>{running=null;resolve({status:'completed'});})};}});
 const a=f.queue.offer(message('human-a',{sequence:1}),'role',{debounce:true});
 await timers.advance(4000);
 const em=f.queue.offer(message('event-memory',{sequence:1}),'role',{debounce:true,batchKind:'event-memory',route:'event-message',requiresRun:true});
 await timers.advance(4000);
 const b=f.queue.offer(message('human-b',{sequence:2}),'role',{debounce:true});
 assert.notEqual(a.batchId,b.batchId);assert.notEqual(em.batchId,b.batchId);
 await timers.advance(4999);assert.equal(f.calls.length,0);
 await timers.advance(1);assert.deepEqual(f.calls.map(x=>x.messageIds),[['human-a']]);
 complete();await flush();assert.deepEqual(f.calls.map(x=>x.messageIds),[['human-a'],['event-memory']]);assert.equal(f.calls[1].route,'event-message');assert.equal(f.calls[1].requiresRun,true);
 complete();await flush();assert.deepEqual(f.calls.map(x=>x.messageIds),[['human-a'],['event-memory'],['human-b']]);complete();await flush();f.queue.close();
});

test('an event arriving during media preparation extends the same silence deadline',async()=>{
 const timers=virtualTime();let ready;const preparing=new Promise(resolve=>ready=resolve);
 const f=fixture({timers,prepare:()=>preparing});
 f.queue.offer(message('voice'),'role',{debounce:true});await timers.advance(5000);assert.equal(f.calls.length,0);
 f.queue.offer(message('touch',{sequence:2}),'role',{debounce:true,batchKind:'event-touch',requiresRun:true});ready();await flush();
 await timers.advance(4999);assert.equal(f.calls.length,0);await timers.advance(1);assert.equal(f.calls[0].messageId,'voice');f.queue.close();
});
