import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {createBookServer} from '../src/server.mjs';
test('group scheduler UI contract persists through real HTTP and restart while other groups remain unchanged',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-group-ui-http-'));let app;
 const start=async()=>{app=await createBookServer({projectRoot:root,dataDir:root,port:0,runtime:{health:async()=>({status:'stopped',bundled:false}),stop:async()=>{}},workerClient:{request:async()=>{throw new Error('No model calls in settings verification');}}});};
 t.after(async()=>{await app?.close();await rm(root,{recursive:true,force:true});});await start();
 const group=(name,idleMs)=>app.book.createConversation({title:name,kind:'group',channel:'onebot',participantIds:['aiko'],scheduler:{enabled:true,idleMs},channelTarget:{platform:'qq',accountId:'isolated-ui',kind:'group',targetId:name,externalTargetId:name}});
 const a=group('isolated-a',2000),b=group('isolated-b',5000);
 async function patch(id,scheduler,expectedVersion){const {csrfToken}=await fetch(app.url+'/api/bootstrap').then(r=>r.json());const response=await fetch(app.url+'/api/conversations/'+id,{method:'PATCH',headers:{'content-type':'application/json','x-sandbook-csrf':csrfToken},body:JSON.stringify({scheduler,expectedVersion})});return {status:response.status,body:await response.json()};}
 const snapshot=()=>fetch(app.url+'/api/snapshot').then(r=>r.json());
 let response=await patch(a.id,{idleMs:1250,maxAutoTurns:0},a.version);assert.equal(response.status,200);assert.equal(response.body.schedulerEffective.idleMs,1250);assert.equal(response.body.scheduler.maxAutoTurns,0);const saved=response.body;
 assert.equal((await snapshot()).conversations.find(c=>c.id===b.id).scheduler.idleMs,5000);
 assert.equal((await patch(a.id,{cooldownMs:1000},a.version)).status,409);assert.equal((await patch(a.id,{idleMs:'1.25'},saved.version)).status,400);
 response=await patch(a.id,{idleMs:null},saved.version);assert.equal(response.status,200);assert.equal(response.body.scheduler.idleMs,undefined);assert.equal(response.body.schedulerEffective.idleMs,30000);assert.equal(response.body.scheduler.maxAutoTurns,0);
 await app.close();app=undefined;await start();const restored=await snapshot();assert.equal(restored.conversations.find(c=>c.id===a.id).scheduler.idleMs,undefined);assert.equal(restored.conversations.find(c=>c.id===a.id).scheduler.maxAutoTurns,0);assert.equal(restored.conversations.find(c=>c.id===b.id).scheduler.idleMs,5000);
});
