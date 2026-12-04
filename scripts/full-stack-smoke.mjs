// Real HTTP → SQLite service → bundled official DSH → bridge → tool callback.
// Only the remote model is a local protocol fixture. No production accounts used.
import http from 'node:http';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdir,writeFile} from 'node:fs/promises';
import {createBookServer} from '../src/server.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dataDir=path.join(root,'.qa',`full-stack-${Date.now()}`),requests=[],checks=[];
let hold=false,app,token;
const model=http.createServer(async(req,res)=>{
  const chunks=[];for await(const part of req)chunks.push(part);
  const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
  const names=body.tools?.map(tool=>tool.function.name) || [],worker=names.includes('submit_worker_result');
  if(hold&&names.includes('send_message'))return;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:'full-stack-'+requests.length,object:'chat.completion.chunk',created:1,model:'local-fixture',choices:[{index:0,delta,finish_reason}]})}\n\n`);
  if(!names.length||body.messages.at(-1)?.role==='tool'){frame({role:'assistant',content:!names.length?'Local fixture title':'PRIVATE_FIXTURE_COMPLETION'});frame({},'stop');}
  else if(worker){const input=JSON.stringify(body.messages),result=input.includes('BACKGROUND_ENV')?{description:'我已进入隔离测试房间。',terminate:true}:input.includes('BACKGROUND_EMOTION')?{description:'我感到平静，仍留意刚才的事情。',pad:{p:0.3,a:-0.1,d:0.2}}:{text:'<dialog>本机协议夹具的工具回执。</dialog>'};frame({role:'assistant',tool_calls:[{index:0,id:'worker-'+requests.length,type:'function',function:{name:'submit_worker_result',arguments:JSON.stringify(result)}}]});frame({},'tool_calls');}
  else{frame({role:'assistant',tool_calls:[{index:0,id:'send-'+requests.length,type:'function',function:{name:'send_message',arguments:JSON.stringify({content:'<dialog>本机协议夹具的工具回执。</dialog>'})}},{index:1,id:'memory-'+requests.length,type:'function',function:{name:'add_work_memory',arguments:JSON.stringify({content:'仅用于隔离验收的记忆',impression_score:7})}}]});frame({},'tool_calls');}
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
const pass=name=>{checks.push({name,passed:true});console.log('PASS '+name);};
async function call(route,body,method){const response=await fetch(app.url+'/api'+route,{method:method??(body===undefined?'GET':'POST'),headers:{'content-type':'application/json',...(token?{'x-sandbook-csrf':token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();assert(response.ok,JSON.stringify(value));return value;}
async function start(){app=await createBookServer({projectRoot:root,dataDir,port:0});token=(await call('/bootstrap')).csrfToken;}
async function waitForBackground(taskId){for(let i=0;i<600;i++){const task=(await call('/activities')).tasks.find(task=>task.id===taskId);if(task&&['completed','failed','cancelled'].includes(task.status)){assert.equal(task.status,'completed',JSON.stringify(task));return task;}await new Promise(resolve=>setTimeout(resolve,50));}throw Error('Background task timed out: '+taskId);}
try{
  await start();const initial=await call('/snapshot');assert.equal(initial.characters[0].name,'助手');assert.equal(initial.messages.length,0);
  await call('/settings',{toneEnabled:false,background:{enabled:false}},'PATCH');
  await call('/runtime/model',{model:'local-fixture',provider:'suna-fixture',baseURL:`http://127.0.0.1:${model.address().port}/v1`,apiKey:'non-secret-local-test'});
  const configured=await call('/runtime/model');assert.equal(configured.hasApiKey,true);assert.equal(configured.apiKey,undefined);pass('model configuration stays private across HTTP');
  const result=await call('/conversations/welcome/messages',{text:'全链路隔离验收',requestId:'full-stack-first'});assert.equal(result.runs[0].status,'completed');
  const state=await call('/snapshot');assert.equal(state.messages.filter(m=>m.sender.type==='character').length,1);assert(!JSON.stringify(state.messages).includes('PRIVATE_FIXTURE_COMPLETION'));assert(!('runs' in state));assert.equal(state.messageTasks[0].status,'completed');assert.equal(state.messageTasks[0].published_message_ids.length,1);assert.equal((await call('/message-tasks/'+state.messageTasks[0].task_id)).status,'completed');pass('real DSH async receipt completes a durable outbox task with only the visible XML dialog');
  const mainRequest=requests.find(r=>r.tools?.some(t=>t.function.name==='send_message'));assert(mainRequest);assert(!mainRequest.tools.some(t=>/^(bash|exec|read_file|write_file|screenshot|image_gen|websearch|webfetch)$/.test(t.function.name)));pass('ungranted or unavailable tools absent from actual model request');
  const duplicate=await call('/conversations/welcome/messages',{text:'全链路隔离验收',requestId:'full-stack-first'});assert.equal(duplicate.duplicate,true);assert.equal((await call('/snapshot')).messages.length,2);pass('request retry does not duplicate message or model turn');
  const denied=await fetch(app.url+'/api/developer/logs');assert.equal(denied.status,403);
  await call('/settings',{developerMode:true},'PATCH');const test=await call('/developer/tests',{characterId:'aiko',conversationId:'welcome'});const run=await call(`/developer/tests/${test.id}/run`,{input:'测试副本全链路'});assert.equal(run.status,'completed');assert.equal((await call('/snapshot')).messages.length,2);assert((await call(`/developer/tests/${test.id}`)).snapshot.messages.some(m=>m.text==='测试副本全链路'));pass('developer-only test uses full DSH with isolated conversation writes');
  const prompt=(await call('/snapshot')).prompts.find(p=>p.scope==='runtime'&&p.name==='user_input');
  await call('/prompts/publish',{scope:'runtime',name:'user_input',content:'PUBLISHED_BOUNDARY_MARKER\n{{user_input}}',expectedRevision:prompt.revision});
  await call('/conversations/welcome/messages',{text:'发布后的输入',requestId:'published'});assert(requests.some(r=>r.messages.some(m=>typeof m.content==='string'&&m.content.includes('PUBLISHED_BOUNDARY_MARKER'))));pass('published prompt reaches the real model boundary');
  const beforeWorker=(await call('/snapshot')).characters.find(person=>person.id==='aiko');
  const env=await call('/background/run',{name:'env_update',characterId:'aiko',conversationId:'welcome',input:'BACKGROUND_ENV'});assert.equal(env.status,'accepted');await waitForBackground(env.task_id);
  const emotion=await call('/background/run',{name:'emotion_update',characterId:'aiko',conversationId:'welcome',input:'BACKGROUND_EMOTION'});assert.equal(emotion.status,'accepted');await waitForBackground(emotion.task_id);
  const afterWorker=(await call('/snapshot')).characters.find(person=>person.id==='aiko');assert.equal(afterWorker.state.environment,'我已进入隔离测试房间。');assert.equal(afterWorker.state.emotion.desc,'我感到平静，仍留意刚才的事情。');assert.deepEqual(afterWorker.state.emotion.pad,{p:0.3,a:-0.1,d:0.2});assert.equal(afterWorker.state.terminate,undefined);assert.equal(afterWorker.stateVersion,(beforeWorker.stateVersion??1)+2);assert.equal((await call('/snapshot')).messages.length,4);pass('formal background env and emotion Workers pass through official DSH and commit shared SQLite state');
  await app.close();await start();assert.equal((await call('/snapshot')).messages.length,4);
  const restored=(await call('/snapshot')).characters.find(person=>person.id==='aiko');assert.deepEqual(restored.state,afterWorker.state);assert.equal((await call('/activities')).tasks.filter(task=>[env.task_id,emotion.task_id].includes(task.id)&&task.status==='completed').length,2);pass('formal Worker state and completed task records survive app restart');
  await call('/conversations/welcome/messages',{text:'重启后的输入',requestId:'restart'});const resumed=requests.findLast(r=>r.tools?.some(tool=>tool.function.name==='send_message'));assert(resumed.messages.some(m=>m.role==='user'&&typeof m.content==='string'&&m.content.includes('全链路隔离验收')));pass('app and official DSH context persist across full process shutdown');
  hold=true;const pending=call('/conversations/welcome/messages',{text:'取消验收',requestId:'cancel'});for(let i=0;i<100;i++){if((await call('/snapshot')).activity.length)break;await new Promise(r=>setTimeout(r,30));}await call('/conversations/welcome/cancel',{});await pending;const stopped=await call('/snapshot');assert.equal(stopped.activity.length,0);assert.equal(stopped.messages.filter(m=>m.sender.type==='character').length,3);pass('HTTP cancellation drains the actual DSH turn without a late visible reply');
  await app.close();app=undefined;
  await mkdir(path.join(root,'artifacts'),{recursive:true});await writeFile(path.join(root,'artifacts/full-stack-smoke.json'),JSON.stringify({createdAt:new Date().toISOString(),checks,modelRequests:requests.length,workerRequests:requests.filter(r=>r.tools?.some(t=>t.function.name==='submit_worker_result')).length,auxiliaryTitleRequests:requests.filter(r=>!r.tools?.length).length,evidence:'Real app HTTP, SQLite, bundled DSH and plugin; deterministic localhost model fixture. Formal background env/emotion tasks commit through the production service and survive restart. Main conversation tone disabled, isolated developer copy exercises tone. No external account or paid model calls.'},null,2));
}finally{if(app)await app.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));}
