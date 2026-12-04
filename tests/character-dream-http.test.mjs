import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookServer} from '../src/server.mjs';

test('temporary HTTP manual dream API enforces role, CSRF and nonce boundaries and exposes real completed tasks',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'suna-dream-http-')),calls=[];
  const output={associate_memory:'isolated',memory_dream:{memories:[],relations:[]},persona_dream:null,dream:'A fictional test garden.',work_memory_convolution:'No previous working memory.'};
  let app;
  t.after(async()=>{await app?.close();await rm(directory,{recursive:true,force:true});});
  app=await createBookServer({projectRoot:directory,dataDir:directory,port:0,runtime:{health:async()=>({status:'stopped',mode:'bundled',ok:false}),stop:async()=>{},run:async()=>assert.fail('dream must not enter DSH')},workerClient:{request:async request=>{calls.push(request);return {result:structuredClone(output[request.name])};}}});
  app.book.setSettings({background:{enabled:false,diaryEnabled:false}});
  const person=app.book.createCharacter({name:'HTTP isolated role'}),peer=app.book.createCharacter({name:'HTTP other role'});
  const {csrfToken}=await fetch(app.url+'/api/bootstrap').then(response=>response.json());
  async function post(characterId,body={},csrf=true){const response=await fetch(app.url+'/api/characters/'+encodeURIComponent(characterId)+'/dreams/run',{method:'POST',headers:{'content-type':'application/json',...(csrf?{'x-sandbook-csrf':csrfToken}:{})},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};}
  assert.equal((await post(person.id,{},false)).status,403);
  const accepted=await post(person.id,{taskId:'dream-http:isolated'});assert.equal(accepted.status,200);assert.equal(accepted.body.status,'accepted');assert.equal(accepted.body.characterId,person.id);assert.equal(accepted.body.type,'dream_cycle');
  let listing;const end=Date.now()+3000;
  do{listing=await fetch(app.url+'/api/characters/'+person.id+'/dreams').then(response=>response.json());if(listing.tasks.some(task=>task.id===accepted.body.task_id&&task.status==='completed'))break;await new Promise(setImmediate);}while(Date.now()<end);
  assert.equal(listing.total,1);assert.ok(listing.tasks.some(task=>task.id===accepted.body.task_id&&task.status==='completed'));assert.deepEqual(calls.filter(call=>call.telemetryContext.characterId===person.id).map(call=>[call.name,call.timeoutMs]),[['associate_memory',180000],['memory_dream',180000],['persona_dream',180000],['dream',180000]]);
  const duplicate=await post(person.id,{taskId:'dream-http:isolated'});assert.equal(duplicate.status,200);assert.equal(duplicate.body.duplicate,true);assert.equal(duplicate.body.task_id,accepted.body.task_id);assert.equal(calls.filter(call=>call.telemetryContext.characterId===person.id).length,4);
  assert.equal((await post('missing')).status,404);assert.equal((await post(person.id,{conversationId:'welcome'})).status,400);assert.equal((await post(person.id,{taskId:'bad nonce'})).status,400);
  const conflict=await post(peer.id,{taskId:'dream-http:isolated'});assert.equal(conflict.status,409);assert.equal(conflict.body.code,'TASK_ID_CONFLICT');
  const snapshot=app.book.snapshot(),conv=snapshot.conversations.find(conv=>conv.id===accepted.body.conversationId);assert.equal(conv.channel,'desktop');assert.deepEqual(conv.participantIds,[person.id]);assert.equal(snapshot.messages.length,0);assert.equal(snapshot.messageTasks.length,0);
});
