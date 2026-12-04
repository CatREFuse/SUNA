import test from 'node:test';import assert from 'node:assert/strict';
import {host,tick,message,style} from './timeline-render-host.mjs';
function status(f){const all=[];function walk(n){all.push(n);for(const c of n.children??[])walk(c)}walk(f.root);return all.find(n=>String(n.props?.class??'').split(' ').includes('timeline-status'))}
test('real processing is held and paused during flight, then shown after release without delaying real state',async t=>{
 const f=await host(t,{messages:[message('h')]});const lease=f.api().reserveSendMorph('send');assert.ok(lease);f.props.messages.push(message('send',{renderKey:'send',localPending:true}));f.props.activeRuns=[{characterId:'role'}];await new Promise(resolve=>setTimeout(resolve,330));await tick();
 assert.equal(f.props.activeRuns.length,1);assert.match(status(f).props.class,/processing-held/);assert.match(status(f).props.class,/typing/);assert.match(style,/animation-play-state:paused/);
 lease.release(true);await tick();assert.doesNotMatch(status(f).props.class,/processing-held/);assert.match(status(f).props.class,/typing/);assert.equal(f.props.activeRuns.length,1);
});
test('a run that ends before the flight lands never flashes stale processing UI',async t=>{
 const f=await host(t,{messages:[message('h')]});const lease=f.api().reserveSendMorph('send');f.props.activeRuns=[{characterId:'role'}];await new Promise(resolve=>setTimeout(resolve,330));await tick();assert.ok(status(f));f.props.activeRuns=[];await tick();lease.release(true);await tick();assert.equal(status(f),undefined);
});
test('a visible run hands its three dots to its first reply without waiting for the paced queue',async t=>{
 const f=await host(t,{messages:[message('prior')]})
 f.props.activeRuns=[{characterId:'role',runId:'run'}]
 await new Promise(resolve=>setTimeout(resolve,330));await tick();assert.ok(status(f))
 f.props.messages.push(message('first',{runId:'run',sender:{id:'role',name:'角色',type:'character'}}))
 f.props.activeRuns=[];await tick()
 const row=f.entries().find(n=>n.parent.props['data-message']==='first')?.parent
 assert.equal(row?.props['data-reply-opening'],true)
 assert.equal(status(f),undefined)
})

test('an intermediate reply leaves the active typing indicator in place until the run finishes',async t=>{
 const f=await host(t,{messages:[message('prior')],characters:[{id:'role',name:'角色'}]})
 const run={characterId:'role',runId:'run'}
 f.props.activeRuns=[run]
 await new Promise(resolve=>setTimeout(resolve,330));await tick()
 const indicator=status(f)
 assert.ok(indicator)
 f.props.messages.push(message('progress',{runId:'run',sender:{id:'role',name:'角色',type:'character'}}))
 await tick()
 assert.equal(status(f),indicator)
 assert.equal(indicator.parent.props['data-occupied'],true)
 assert.equal(f.entries().find(n=>n.parent.props['data-message']==='progress')?.parent.props['data-flow-enter'],true)
 f.props.activeRuns=[{...run}];await tick()
 assert.equal(status(f),indicator)
 f.props.activeRuns=[];await tick()
 assert.equal(status(f),undefined)
})
