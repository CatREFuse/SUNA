import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookServer} from '../src/server.mjs';

async function fixture(t){
  const projectRoot=await mkdtemp(path.join(tmpdir(),'suna-group-retry-http-'));
  await writeFile(path.join(projectRoot,'package.json'),JSON.stringify({version:'isolated-retry-test'}));
  const app=await createBookServer({projectRoot,dataDir:path.join(projectRoot,'data'),port:0,runtime:{health:async()=>({status:'stopped',ok:false}),stop:async()=>{}},workerClient:{request:async()=>{throw Error('No model request is allowed in a settings test');}}});
  t.after(async()=>{await app.close();await rm(projectRoot,{recursive:true,force:true});});
  const bootstrap=await(await fetch(app.url+'/api/bootstrap')).json();
  return async(body)=>{const response=await fetch(app.url+'/api/settings',{method:body===undefined?'GET':'PATCH',headers:{'content-type':'application/json','x-sandbook-csrf':bootstrap.csrfToken},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,body:await response.json()};};
}

test('real isolated HTTP saves zero retries and restores the server default without changing the model or legacy settings',async t=>{
  const request=await fixture(t),before=(await request()).body;assert.equal(before.channelGroupSchedulerEffective.decisionRetryCount,3);assert.equal(before.channelGroupScheduler,undefined);
  const saved=await request({channelGroupScheduler:{decisionRetryCount:0},expectedVersion:before.version});assert.equal(saved.status,200);assert.equal(saved.body.channelGroupScheduler.decisionRetryCount,0);assert.equal(saved.body.channelGroupSchedulerEffective.decisionRetryCount,0);assert.deepEqual(saved.body.groupScheduler,before.groupScheduler);
  assert.equal((await request()).body.channelGroupSchedulerEffective.decisionRetryCount,0);
  const restored=await request({channelGroupScheduler:{decisionRetryCount:null},expectedVersion:saved.body.version});assert.equal(restored.status,200);assert.equal(restored.body.channelGroupScheduler.decisionRetryCount,undefined);assert.equal(restored.body.channelGroupSchedulerEffective.decisionRetryCount,3);
});

test('retry count bounds, types and CAS are rejected atomically over actual HTTP',async t=>{
  const request=await fixture(t),before=(await request()).body;
  for(const decisionRetryCount of [-1,4,1.5,'2',true]){const rejected=await request({channelGroupScheduler:{decisionRetryCount},expectedVersion:before.version});assert.equal(rejected.status,400);assert.deepEqual((await request()).body,before);}
  const conflict=await request({channelGroupScheduler:{decisionRetryCount:1},expectedVersion:before.version-1});assert.equal(conflict.status,409);assert.deepEqual((await request()).body,before);
});
