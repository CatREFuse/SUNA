import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
const limits={text:{maxInputTokens:1000000,historyMaxMessages:0,historyMaxTokens:0},images:{supported:false}};
async function until(check){for(let i=0;i<200;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,5));}assert.fail('did not settle');}
async function fixture(t,options={}){const dataDir=await mkdtemp(path.join(tmpdir(),'suna-budget-ttm-')),requests=[];const book=createBookService({dataDir,directInputTimers:{now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))},...options,runtime:{deliverTTM:async()=>({accepted:false}),run:async request=>{const prepared=await request.prepareInput({limits,measure:()=>1,signal:request.signal});requests.push({request,prepared});if(options.onRun)await options.onRun(request);await request.tools.no_reply({});},...options.runtime}});book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false}});t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});return {book,requests};}
for(const mode of ['queue','steer'])test(`TTUF ${mode} queued input keeps the complete task while history is removable`,async t=>{
 const {book,requests}=await fixture(t);const before=book.snapshot().messages;
 const content='isolated full task '+ 'x'.repeat(500);await book.sendPluginTTM({pluginId:'suna-fixture-budget',characterId:'aiko',conversationId:'welcome',deliveryId:'one',content,mode});
 await until(()=>book.snapshot().runs.some(run=>run.status==='silent'));assert.equal(requests.length,1);assert.ok(requests[0].prepared.inputPrompt.includes(content));assert.deepEqual(requests[0].prepared.protectedMessageIds,[]);assert.deepEqual(book.snapshot().messages,before);
});
test('TTUF full body reaches the model even over the local estimate',async t=>{
 const {book}=await fixture(t,{runtime:{run:async request=>{const input=await request.prepareInput({limits:{...limits,text:{...limits.text,maxInputTokens:0}},measure:()=>1,signal:request.signal});assert.ok(input.inputPrompt.includes('must not disappear'));await request.tools.no_reply({});}}});
 await book.sendPluginTTM({pluginId:'suna-fixture-budget',characterId:'aiko',conversationId:'welcome',deliveryId:'over',content:'must not disappear',mode:'queue'});
 await until(()=>book.snapshot().runs.some(run=>run.status==='silent'));assert.equal(book.snapshot().runs[0].admissionId,undefined);
});
test('Cron and diary worker notices use the same protected rendered event input without chat rows',async t=>{
 let clock='2026-10-29T14:00:00.000Z';const {book,requests}=await fixture(t,{clock:()=>clock,onRun:async request=>{if(request.route!=='event-message')await request.tools.cron({mode:'add',content:'isolated cron body',cron:'* * * * *'});},workerClient:{request:async request=>{const values={associate_memory:'fixture memory',diary:{emotion:'calm',reasoning:'fixture',diary:'isolated diary'},env_update:{description:'fixture environment',terminate:false},emotion_update:{description:'fixture emotion',pad:{p:0,a:0,d:0}}};assert.ok(Object.hasOwn(values,request.name));return {result:values[request.name]};}}});
 book.setSettings({timeZone:'UTC',background:{enabled:true,diaryEnabled:false}});await book.sendMessage({conversationId:'welcome',text:'create cron'});const before=book.snapshot().messages;
 clock='2026-10-29T14:01:10.000Z';await book.start();await until(()=>requests.some(x=>x.prepared.inputPrompt.includes('isolated cron body')));
 await book.runBackground({name:'diary_cycle',characterId:'aiko',conversationId:'welcome',dates:['2026-10-28'],taskId:'fixture-diary'});
 await until(()=>requests.some(x=>x.prepared.inputPrompt.includes('diary_completed')));
 const eventRequests=requests.filter(x=>x.request.route==='event-message');assert.equal(eventRequests.length,2);assert.ok(eventRequests.every(x=>x.prepared.protectedMessageIds.length===0));assert.deepEqual(book.snapshot().messages,before);
});
