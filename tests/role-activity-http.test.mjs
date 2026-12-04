import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {createBookServer} from '../src/server.mjs';

test('real HTTP feed and both role schedule mutation surfaces enforce role scope, CSRF and CAS across restart',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'suna-role-activity-http-'));
  let app;
  const runtime={health:async()=>({status:'stopped'}),stop:async()=>{},run:async()=>assert.fail('HTTP reads and disabled scheduling must not run a model')};
  const workerClient={request:async()=>assert.fail('HTTP reads must not start a Worker')};
  t.after(async()=>{await app?.close();await rm(root,{recursive:true,force:true});});
  const seed=createBookService({dataDir:path.join(root,'book'),runtime,workerClient});
  seed.setSettings({timeZone:'Asia/Shanghai',background:{enabled:false}});
  const other=seed.createCharacter({name:'隔离角色'});
  await seed.close();
  async function start(){app=await createBookServer({projectRoot:root,dataDir:root,port:0,runtime,workerClient});}
  await start();
  async function call(url,method='GET',payload,withCsrf=true){
    const {csrfToken}=await fetch(app.url+'/api/bootstrap').then(r=>r.json());
    const r=await fetch(app.url+'/api'+url,{method,headers:{'content-type':'application/json',...(withCsrf?{'x-sandbook-csrf':csrfToken}:{})},...(payload?{body:JSON.stringify(payload)}:{})});
    return {status:r.status,body:await r.json(),allow:r.headers.get('allow')};
  }
  const prefix='/characters/aiko', behavior=prefix+'/moments/settings', schedule=prefix+'/schedule';
  const before=(await call(behavior)).body;
  assert.deepEqual({...before,version:null},{enabled:true,startTime:'09:00',endTime:'24:00',intervalMinutes:180,timeZone:'Asia/Shanghai',effectiveEnabled:false,version:null});
  assert.equal((await call(behavior,'POST',{enabled:false,expectedVersion:before.version},false)).status,403);
  const saved=await call(behavior,'POST',{startTime:'08:30',intervalMinutes:240,expectedVersion:before.version});
  assert.equal(saved.status,200);assert.equal(saved.body.endTime,'24:00');assert.equal(saved.body.intervalMinutes,240);
  assert.equal((await call(behavior,'POST',{endTime:'24:01',expectedVersion:saved.body.version})).status,400);
  assert.equal((await call(behavior,'POST',{enabled:false,expectedVersion:before.version})).status,409);
  const editor=await call(prefix,'PATCH',{momentSchedule:{endTime:'23:30'},toneEnabled:false,expectedVersion:saved.body.version});
  assert.equal(editor.status,200);assert.equal(editor.body.background.moments.endTime,'23:30');assert.equal(editor.body.toneEnabled,false);
  assert.equal((await call(prefix,'PATCH',{momentSchedule:{intervalMinutes:3}})).status,400);
  assert.equal((await call(prefix,'PATCH',{momentSchedule:{intervalMinutes:3},expectedVersion:saved.body.version})).status,409);
  const snapshot=(await call('/snapshot')).body;
  assert.equal(snapshot.characters.find(person=>person.id==='aiko').momentSettings.endTime,'23:30');
  const actual=(await call(schedule)).body;
  assert.deepEqual(actual.items.map(row=>row.id),['moments','dream','diary']);
  const toggled=await call(schedule+'/moments','POST',{enabled:false,expectedVersion:actual.items[0].version});
  assert.equal(toggled.status,200);assert.equal(toggled.body.enabled,false);
  assert.equal((await call(schedule+'/moments')).allow,'POST');
  assert.equal((await call(schedule+'/missing','POST',{enabled:true,expectedVersion:1})).status,404);
  assert.equal((await call('/characters/missing/moments')).status,404);
  assert.equal((await call(prefix+'/moments?limit=0001')).status,400);
  assert.equal((await call(prefix+'/moments?before=forged')).status,400);
  assert.deepEqual((await call(prefix+'/moments')).body,{items:[],nextCursor:null});
  assert.equal((await call('/characters/'+other.id+'/moments/settings')).body.enabled,true);
  await app.close();app=undefined;await start();
  const after=(await call(behavior)).body;
  assert.equal(after.enabled,false);assert.equal(after.startTime,'08:30');assert.equal(after.endTime,'23:30');assert.equal(after.intervalMinutes,240);
});
