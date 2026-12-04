import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookServer} from '../src/server.mjs';
import {packagePlugin} from '../scripts/package-plugin.mjs';

test('independent scene stream projects just its two roles and ignores unrelated chat traffic',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'suna-scene-feed-'));
  const app=await createBookServer({projectRoot:dir,dataDir:path.join(dir,'data'),port:0,toolServices:{hookPort:0},runtime:{health:async()=>({status:'stopped'}),stop:async()=>{},run:async r=>r.tools.no_reply({})}});
  const stop=new AbortController();
  t.after(async()=>{stop.abort();await app.close();await fs.rm(dir,{recursive:true,force:true})});
  const a=app.book.createCharacter({name:'A',persona:'PRIVATE_PROMPT'}),b=app.book.createCharacter({name:'B'}),other=app.book.createCharacter({name:'C'});
  const {id,path:archive}=await packagePlugin(new URL('../plugins/ocean-classroom/',import.meta.url).pathname,dir);
  await app.pluginHost.importPlugin(archive);await app.pluginHost.configure(id,{arona:a.id,plana:b.id});await app.pluginHost.start(id);
  const route=app.url+'/api/plugins/'+id+'/scene-';
  let reads=0;const project=app.book.sceneActor;app.book.sceneActor=key=>{reads++;return project(key)};
  const request=await fetch(route+'events',{signal:stop.signal});const reader=request.body.getReader();
  const decoder=new TextDecoder();let buffer='';
  async function next(){
    while(!buffer.includes('\n\n')){const chunk=await reader.read();assert.equal(chunk.done,false);buffer+=decoder.decode(chunk.value,{stream:true})}
    const end=buffer.indexOf('\n\n'),line=buffer.slice(0,end);buffer=buffer.slice(end+2);return JSON.parse(line.slice('data: '.length));
  }
  const initial=await next();assert.deepEqual(initial.actors.map(row=>row.id),[a.id,b.id]);assert.equal(reads,2);
  assert.deepEqual(Object.keys(initial).sort(),['actors','room']);
  assert.deepEqual(Object.keys(initial.actors[0]).sort(),['emotion','id','speaking','url','working']);
  const group=app.book.createConversation({kind:'group',participantIds:['aiko',other.id]});
  await app.book.sendMessage({conversationId:group.id,text:'PRIVATE_GROUP_MESSAGE',mentionIds:['aiko']});
  app.book.updateCharacterState(other.id,{emotion:'happy'});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,2,'unrelated role or message reread the scene');
  app.book.updateCharacterState(b.id,{emotion:'害羞'});
  const emotion=await next();assert.equal(emotion.actors[1].emotion,'shy');
  assert.doesNotMatch(JSON.stringify(emotion),/PRIVATE_|conversationId|taskReceipts|prompts|messages/);
  const state=await fetch(route+'state').then(r=>r.json());assert.deepEqual(state,emotion);
  await app.pluginHost.stop(id);assert.deepEqual(await next(),{room:null,actors:[]});
});
