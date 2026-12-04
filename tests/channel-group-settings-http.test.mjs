import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookServer} from '../src/server.mjs';

async function fixture(t){
  const root=await mkdtemp(path.join(tmpdir(),'suna-channel-settings-http-'));
  await writeFile(path.join(root,'package.json'),JSON.stringify({version:'isolated-test'}));
  const app=await createBookServer({projectRoot:root,dataDir:path.join(root,'data'),port:0,runtime:{health:async()=>({status:'stopped',ok:false}),stop:async()=>{}},workerClient:{request:async()=>{throw Error('This settings test must not request a model');}}});
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
  const bootstrap=await(await fetch(`${app.url}/api/bootstrap`)).json();
  return async(path,body)=>{
    const response=await fetch(`${app.url}/api${path}`,{method:body===undefined?'GET':'PATCH',headers:{'content-type':'application/json','x-sandbook-csrf':bootstrap.csrfToken},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  };
}

test('real HTTP settings save and read back Channel-only policy with partial merge and null prompt inheritance',async t=>{
  const request=await fixture(t),before=(await request('/snapshot')).body.settings;
  const first=await request('/settings',{channelGroupScheduler:{idleMs:2400,maxWaitMs:10000,cooldownMs:3000,humanMessages:false,decisionPrompt:'只参与明确相关的讨论',decisionTimeoutMs:60000},expectedVersion:before.version});
  assert.equal(first.status,200);assert.equal(first.body.channelGroupSchedulerEffective.idleMs,2400);assert.equal(first.body.channelGroupSchedulerEffective.decisionPrompt,'只参与明确相关的讨论');assert.deepEqual(first.body.groupScheduler,before.groupScheduler);
  const next=await request('/settings',{channelGroupScheduler:{characterMessages:false},expectedVersion:first.body.version});assert.equal(next.status,200);
  let read=(await request('/snapshot')).body.settings;assert.equal(read.channelGroupScheduler.humanMessages,false);assert.equal(read.channelGroupScheduler.characterMessages,false);assert.equal(read.channelGroupScheduler.decisionTimeoutMs,60000);
  const reset=await request('/settings',{channelGroupScheduler:{decisionPrompt:null},expectedVersion:read.version});assert.equal(reset.status,200);
  read=(await request('/snapshot')).body.settings;assert.equal(read.channelGroupScheduler.decisionPrompt,undefined);assert.equal(read.channelGroupSchedulerEffective.decisionPrompt,before.channelGroupSchedulerEffective.decisionPrompt);
});

test('real HTTP Channel settings reject invalid content and version conflicts atomically',async t=>{
  const request=await fixture(t),before=(await request('/snapshot')).body.settings;
  const stale=await request('/settings',{channelGroupScheduler:{enabled:false},expectedVersion:before.version-1});assert.equal(stale.status,409);
  for(const patch of [{idleMs:'20'},{decisionTimeoutMs:120001},{decisionPrompt:'\u0000'},{alienField:true}]){
    const result=await request('/settings',{channelGroupScheduler:patch,expectedVersion:before.version});assert.equal(result.status,400);assert.deepEqual((await request('/snapshot')).body.settings,before);
  }
});
