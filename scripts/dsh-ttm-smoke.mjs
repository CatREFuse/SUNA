// Actual official DSH agent inbox, persistence and tools; only model output is a
// localhost protocol fixture. Does not start UI or access any existing profile.
import http from 'node:http';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {decodeSessionJournal} from './session-journal.mjs';
import {fileURLToPath} from 'node:url';
import {mkdtemp,mkdir,readFile,readdir,writeFile,rm} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-dsh-ttm-'));
const checks=[],requests=[],events=[],calls=[],errors=[],results={};let runtime,failed,health,mode='steer',release,entered;
const pass=name=>{checks.push({name,passed:true});console.log('PASS '+name);};
const fixture=http.createServer(async(req,res)=>{try{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());
  if(!body.tools?.length){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: [DONE]\n\n');return;}
  const current=mode,step=requests.filter(request=>request.mode===current).length+1;requests.push({mode:current,step,body});
  if(step===1&&['steer','queue','cancel','claim'].includes(current)){entered?.();await new Promise(resolve=>release=resolve);}
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'ttm-'+current+'-'+step,object:'chat.completion.chunk',created:1,model:'ttm-fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  frame({role:'assistant',tool_calls:[{index:0,id:'call-'+current+'-'+step,type:'function',function:{name:'send_message',arguments:JSON.stringify({content:current+':'+step})}}]});frame({},'tool_calls');res.end('data: [DONE]\n\n');
}catch(error){errors.push(error.message);if(!res.headersSent)res.writeHead(500);res.end('{}');}});
const source={kind:'suna-ttuf',pluginId:'fixture-plugin',taskId:'fixture-task'};
const request=key=>({contextId:'character:'+key,character:{id:'character'},conversation:{id:key},authority:{isOwner:true},input:'original:'+key,prompt:'TTUF official inbox QA',terminalTools:['send_message'],onEvent:event=>events.push({...event,case:key}),tools:{send_message:async(args,execution)=>{calls.push({mode:key,args,restricted:execution.authorityRestricted});return {ok:true};}}});
const delivery=key=>({contextId:'character:'+key,mode:key==='queue'?'queue':'steer',content:'TTUF marker:'+key,deliveryId:'id-'+key,source});
async function journals(dir,values=[]){for(const item of await readdir(dir,{withFileTypes:true})){const file=path.join(dir,item.name);if(item.isDirectory())await journals(file,values);else if(file.endsWith('.jsonl')||file.endsWith('.jsonl.zstd')){const bytes=await readFile(file),text=(file.endsWith('.zstd')?decodeSessionJournal(bytes):bytes).toString();values.push({file,rows:text.trim().split('\n').map(line=>JSON.parse(line))});}}return values;}
try{
  await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));runtime=createDshRuntime({projectRoot:root,dataDir,...(process.argv[2]?{runtimeDir:path.resolve(process.argv[2])}:{})});
  const idle=await runtime.deliverTTM(delivery('steer'));assert.equal(idle.accepted,false);assert.equal(idle.reason,'idle');assert.equal((await runtime.health()).status,'stopped');pass('idle delivery refuses without starting a model or DSH process');
  await runtime.setModelConfig({provider:'ttm-provider',model:'ttm-fixture',baseURL:`http://127.0.0.1:${fixture.address().port}/v1`,apiKey:'local-fixture-only'});
  health=await runtime.start();assert.equal(health.pluginVersion,JSON.parse(await readFile(path.join(root,'plugins/suna-dsh/package.json'),'utf8')).version);
  for(mode of ['steer','queue']){
    const ready=new Promise(resolve=>entered=resolve),pending=runtime.run(request(mode));await ready;
    const receipts=await Promise.all([runtime.deliverTTM(delivery(mode)),runtime.deliverTTM(delivery(mode))]);
    assert(receipts.every(value=>value.accepted&&value.appliedMode===mode&&value.authorityRestricted));assert.equal(receipts[0].runId,receipts[1].runId);assert.equal(receipts.filter(value=>value.duplicate).length,1);
    await assert.rejects(runtime.deliverTTM({...delivery(mode),content:'conflicting retry'}),/different content/);
    release();results[mode]=await pending;assert.equal(results[mode].status,'completed');
    const actual=requests.filter(value=>value.mode===mode);assert.equal(actual.length,2);assert(JSON.stringify(actual[1].body.messages).includes('TTUF marker:'+mode));
    assert(calls.filter(value=>value.mode===mode).every(value=>value.restricted===true));
    assert.equal(events.filter(value=>value.case===mode&&value.type==='started').length,1);assert.equal(events.filter(value=>value.case===mode&&value.type==='ttm-admitted').length,1);
    assert.equal((await runtime.deliverTTM(delivery(mode))).accepted,false);
  }
  pass('steer and queue use the same active DSH run, admit the exact plugin input and deduplicate concurrent retries');
  pass('each actual tool callback after TTUF receives authorityRestricted=true before it can execute');
  mode='claim';let injected;
  const claimReady=new Promise(resolve=>entered=resolve),claimRequest=request(mode);
  claimRequest.onEvent=event=>{events.push({...event,case:'claim'});if(event.type==='tool-call'&&!injected)injected=runtime.deliverTTM(delivery('claim'));};
  const claimPending=runtime.run(claimRequest);await claimReady;release();await claimPending;assert((await injected).accepted);
  assert.equal(events.find(value=>value.case==='claim'&&value.type==='tool-call').authorityRestricted,false);
  assert(calls.filter(value=>value.mode==='claim').every(value=>value.restricted===true));pass('a queued tool event with an old owner snapshot is rechecked and downgraded before its callback');
  mode='cancel';const controller=new AbortController(),cancelReady=new Promise(resolve=>entered=resolve),cancelPending=runtime.run({...request(mode),signal:controller.signal});
  const canceled=assert.rejects(cancelPending,/Canceled/);await cancelReady;assert((await runtime.deliverTTM(delivery(mode))).accepted);controller.abort();await canceled;release();
  assert(events.some(value=>value.case==='cancel'&&value.type==='ttm-unconsumed'),JSON.stringify(events.filter(value=>value.case==='cancel').map(value=>({type:value.type,status:value.status,name:value.name,deliveryId:value.deliveryId}))));assert.equal(calls.filter(value=>value.mode==='cancel').length,0);pass('cancellation reports accepted but unconsumed input without executing tools or claiming completion');
  mode='source';await runtime.run({...request(mode),authority:{isOwner:false},inputSource:source});assert.equal(calls.at(-1).restricted,true);
  await assert.rejects(runtime.run({...request('forbidden'),inputSource:source,imageAccess:{characterId:'character',conversationId:'forbidden'}}),{code:'tool.disabled'});pass('new plugin-only runs preserve system provenance and reject inherited owner image access');
  mode='owner-next';await runtime.run({...request(mode),contextId:'character:steer'});assert.equal(calls.at(-1).restricted,false);assert.equal(results.steer.sessionId,JSON.parse(await readFile(path.join(dataDir,'dsh-home/suna-bridge/contexts.json'),'utf8'))['character:steer']);pass('a later owner run resumes the same durable context with freshly evaluated authority');
  await runtime.stop();
  const persisted=await journals(dataDir);let proven=0;
  for(const kind of ['steer','queue']){
    const journal=persisted.find(value=>value.rows.some(row=>row.type==='user/message'&&JSON.stringify(row.data).includes('original:'+kind)));assert(journal,'Session journal missing for '+kind+'; files='+persisted.map(value=>path.basename(value.file)).join(','));
    let turn;const users=[];for(const row of journal.rows){if(row.type==='turn/start')turn=row.data.turn;else if(row.type==='user/message')users.push({turn,message:row.data?.message||row.data});}
    const original=users.find(value=>JSON.stringify(value.message.content).includes('original:'+kind)),plugin=users.find(value=>value.message.source?.deliveryId==='id-'+kind);assert(original&&plugin,JSON.stringify(journal.rows.slice(0,5)));
    assert.equal(plugin.message.source.kind,'suna-ttuf');assert.equal(plugin.message.source.pluginId,'fixture-plugin');assert.equal(plugin.message.role,'user');
    if(kind==='steer')assert.equal(plugin.turn,original.turn);else assert.notEqual(plugin.turn,original.turn);proven++;
  }
  assert.equal(proven,2);pass('official persisted turn IDs prove steer is next-step in the same turn and queue is a separate next turn');
  assert.equal(errors.length,0,errors.join('\n'));
}catch(error){failed=error;console.error(error.stack);}finally{
  release?.();await runtime?.close();fixture.closeAllConnections();if(fixture.listening)await new Promise(resolve=>fixture.close(resolve));await rm(dataDir,{recursive:true,force:true});
  await mkdir(path.join(root,'artifacts'),{recursive:true});await writeFile(path.join(root,'artifacts/dsh-ttm-smoke.json'),JSON.stringify({createdAt:new Date().toISOString(),packaged:false,pluginVersion:health?.pluginVersion,runtimeVersion:health?.runtimeVersion,passed:!failed,checks,modelRequests:requests.length,externalCalls:false,realProviderAccountsTested:false,temporaryDataRemoved:true,evidence:'Actual bundled official DSH Agent.steer/followup, tool RPC, Session journal. Localhost model protocol fixture only; no UI or user profiles.',...(failed?{error:failed.message}:{})},null,2));
}
if(failed)process.exitCode=1;else console.log('PASS '+checks.length+' official DSH TTUF checks');
