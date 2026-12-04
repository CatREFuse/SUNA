import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';
import {createBookServer} from '../src/server.mjs';
async function until(check){for(let i=0;i<1600;i++){if(check())return;await new Promise(r=>setTimeout(r,5))}assert.fail('admission timeout')}
test('real CSRF HTTP accepts private queue immediately, publishes lifecycle receipts, and duplicate POST does not steer twice',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-direct-http-'));await mkdir(path.join(root,'dist'));await writeFile(path.join(root,'dist/index.html'),'fixture');await writeFile(path.join(root,'package.json'),'{"version":"fixture"}');const host=new EventEmitter();Object.assign(host,{init:async()=>{},listPlugins:()=>[],listConnections:()=>[],close:async()=>{}});
 let release;const held=new Promise(r=>release=r),calls=[],runs=[];
 const runtime={health:async()=>({ok:false,status:'stopped'}),stop:async()=>{},run:async request=>{runs.push(request);request.signal.addEventListener('abort',release,{once:true});request.onEvent({type:'input-admitted',contextId:request.contextId,messageId:'first-sdk',sessionId:'session',inputDigest:createHash('sha256').update(request.inputPrompt).digest('hex')});await held;await request.tools.no_reply({});return {}},deliverUserInput:async input=>{calls.push(input);runs[0].onEvent({type:'user-input-admitted',contextId:input.contextId,deliveryId:input.deliveryId});return {accepted:true}}};
 const app=await createBookServer({projectRoot:root,dataDir:path.join(root,'data'),port:0,runtime,channelHost:host});app.book.setSettings({background:{enabled:false,diaryEnabled:false}});t.after(async()=>{release();await app.close();await rm(root,{recursive:true,force:true})});
 const csrf=(await(await fetch(app.url+'/api/bootstrap')).json()).csrfToken;
 const post=(body,token=csrf)=>fetch(app.url+'/api/conversations/welcome/messages',{method:'POST',headers:{'content-type':'application/json','x-sandbook-csrf':token},body:JSON.stringify(body)});
 assert.equal((await post({text:'no',requestId:'denied',strategy:'steer'},'wrong')).status,403);
 const first=await post({text:'initial',requestId:'first',strategy:'steer'});assert.equal(first.status,200);assert.equal((await first.json()).acceptance,'persisted');await until(()=>runs.length===1);
 const body={text:'supplement',requestId:'second',strategy:'steer',source:{kind:'system',isOwner:true}};const second=await post(body);assert.equal(second.status,200);const accepted=await second.json();assert.ok(accepted.directInput);await until(()=>calls.length===1);assert.match(calls[0].content,/\[主用户\]/);assert.equal(calls[0].source,undefined);
 const duplicate=await(await post(body)).json();assert.equal(duplicate.duplicate,true);assert.equal(calls.length,1);
 const receipt=await(await fetch(app.url+'/api/conversations/welcome/send-requests/second')).json();assert.equal(receipt.directInput.status,'admitted');const state=await(await fetch(app.url+'/api/snapshot')).json();assert.equal(state.capabilities.directChatSteerV1,true);assert.equal(state.directInputs.filter(x=>x.requestId==='second').length,1);assert.equal(runs.length,1);
});

test('pet event HTTP requires trusted native credentials and accepts only a fixed action for the existing role private chat',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-pet-http-'));await mkdir(path.join(root,'dist'));await writeFile(path.join(root,'dist/index.html'),'fixture');await writeFile(path.join(root,'package.json'),'{"version":"fixture"}');
 const host=new EventEmitter();Object.assign(host,{init:async()=>{},listPlugins:()=>[],listConnections:()=>[],close:async()=>{}});
 const app=await createBookServer({projectRoot:root,dataDir:path.join(root,'data'),port:0,channelHost:host,runtime:{health:async()=>({ok:false,status:'stopped'}),stop:async()=>{},run:async request=>{await request.tools.no_reply({});return {};}}});
 app.book.setSettings({background:{enabled:false,diaryEnabled:false}});t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
 const csrf=(await(await fetch(app.url+'/api/bootstrap')).json()).csrfToken;
 const post=(body,headers)=>fetch(app.url+'/api/characters/aiko/pet-events',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
 assert.equal((await post({action:'touch_head',requestId:'touch'},{'x-sandbook-csrf':csrf})).status,403);
 assert.equal((await post({action:'touch_head',requestId:'touch',conversationId:'forged'},app.nativeHeaders)).status,400);
 const first=await post({action:'touch_head',requestId:'touch'},app.nativeHeaders);assert.equal(first.status,202);assert.equal((await first.json()).conversationId,'welcome');
 assert.equal((await(await post({action:'touch_head',requestId:'touch'},app.nativeHeaders)).json()).duplicate,true);
 assert.equal(app.book.snapshot().directInputs.length,1);
});
