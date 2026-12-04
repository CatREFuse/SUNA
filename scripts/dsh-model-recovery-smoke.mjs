// Actual official SDK, local deterministic model only. No keys, QQ or user data.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const runtimeDir=path.resolve(process.argv[2]||'runtime/dsh'),dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-model-recovery-'));
const sourceFiles=['plugins/suna-dsh/index.mjs','plugins/suna-dsh/model-recovery.mjs','src/runtime/dsh-runtime.mjs'];
const beforeHashes={};for(const file of sourceFiles)beforeHashes[file]=createHash('sha256').update(await readFile(file)).digest('hex');
const counts={},wires=[],checks=[];let current='',passed=false;const expectedChecks=15;
const pass=(name,detail={})=>{checks.push({name,passed:true,...detail});console.log('PASS '+name);};
const fixture=http.createServer(async(req,res)=>{try{
 const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());
 if(!body.tools?.some(t=>t.function.name==='send_message')){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'fixture title'}}]}));return;}
 const n=counts[current]=(counts[current]||0)+1;wires.push({scenario:current,n,time:Date.now(),messages:body.messages});
 const fail=(status)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'isolated fixture failure',type:'invalid_request_error'}}));};
 if(current==='retry-after-tool'&&(n===2||n===3)||current==='exhaust'||current==='cancel')return fail(400);
 if(current==='rate'&&n<3)return fail(429);
 if(current==='auth')return fail(401);if(current==='balance')return fail(402);
 let call;
 if(current==='partial-stream'&&n===1||current==='retry-after-tool'&&n===1||current==='tool-throw'&&n===1||current==='empty-then-effect'&&n===2||current==='progress-error-final'&&n===2)call={name:'effect',arguments:'{}'};
 else if(['progress-only','progress-error-final'].includes(current)&&n===1)call={name:'send_message',arguments:'{"text":"isolated progress","terminate":false}'};
 else if(current==='silent')call={name:'no_reply',arguments:'{"reason":"fixture group participation unnecessary"}'};
 else if(current==='empty-twice'||['empty-once','empty-then-effect'].includes(current)&&n===1||current==='progress-only'&&n===2)call=null;
 else call={name:'send_message',arguments:'{"text":"isolated final","terminate":true}'};
 res.writeHead(200,{'content-type':'text/event-stream'});const frame=(delta,finish_reason=null,usage)=>res.write(`data: ${JSON.stringify({id:'fixture-'+n,object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}],...(usage?{usage}:{})})}\n\n`);
 frame(call?{role:'assistant',tool_calls:[{index:0,id:'call-'+n,type:'function',function:call}]}:{role:'assistant',content:'internal text'});
 if(current==='partial-stream'&&n===1){await new Promise(resolve=>setTimeout(resolve,20));res.destroy();return;}
 frame({},call?'tool_calls':'stop',{prompt_tokens:10,completion_tokens:5,total_tokens:15});res.end('data: [DONE]\n\n');
 }catch{res.writeHead(500);res.end();}});
await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
const runtime=createDshRuntime({projectRoot:path.resolve('.'),runtimeDir,dataDir});let health;
const run=async(scenario,{signal,onEvent}={})=>{current=scenario;let effects=0,sends=0;const events=[];const request={contextId:scenario,prompt:'Use tools; only send_message is visible. effect stores a durable item.',input:'Synthetic scenario '+scenario,testMode:true,workspace:path.join(dataDir,'workspace'),tools:{send_message:async args=>{sends++;if(scenario==='uncertain')throw Error('unknown delivery');return {ok:true,terminate:args.terminate};},effect:async()=>{effects++;if(['tool-throw','progress-error-final'].includes(scenario))throw Error('sensitive path must not be exposed');return {ok:true,effect:'stored-once'};},no_reply:async()=>({ok:true})},toolSchemas:{effect:{parameters:{type:'object',properties:{},additionalProperties:false}}},toolTerminations:{send_message:true,no_reply:true,effect:false},signal,onEvent:event=>{events.push(event);onEvent?.(event);}};let result,error;try{result=await runtime.run(request);}catch(value){error=value;}return {result,error,effects,sends,events};};
try{
 await runtime.setModelConfig({provider:'suna-recovery-fixture',model:'fixture',baseURL:`http://127.0.0.1:${fixture.address().port}/v1`,apiKey:'synthetic-local-key'});health=await runtime.start();assert(health.capabilities.includes('model-recovery-v1'));
 const recovered=await run('retry-after-tool');assert.equal(recovered.result?.capabilities.modelRecovery,true);assert.ifError(recovered.error);assert.equal(recovered.effects,1);assert.equal(recovered.sends,1);assert.equal(counts['retry-after-tool'],4);
 const r=recovered.events.filter(e=>e.type==='model-retry');assert.deepEqual(r.map(e=>e.delayMs),[1000,3000]);assert(wires[2].time-wires[1].time>=950);assert(wires[3].time-wires[2].time>=2950);
 for(const wire of wires.filter(w=>w.scenario==='retry-after-tool'&&w.n>1))assert.match(JSON.stringify(wire.messages),/stored-once/);
 assert.equal(recovered.result.modelCalls.filter(c=>c.attemptId).length,4);assert.equal(new Set(recovered.result.modelCalls.map(c=>c.id)).size,recovered.result.modelCalls.length);
 pass('same failed model step rebuilt twice with persisted tool receipt and exactly one side effect',{attempts:4,delays:r.map(e=>e.delayMs),modelCalls:recovered.result.modelCalls.length});
 const exhausted=await run('exhaust');assert.equal(exhausted.error?.code,'MODEL_RETRY_EXHAUSTED');assert.equal(exhausted.error.recovery.retryCount,2);assert.equal(counts.exhaust,3);assert.equal(exhausted.error.modelCalls.filter(c=>c.attemptId).length,3);pass('three total attempts cap overrides DSH default retry and preserves all telemetry');
 for(const [scenario,code] of [['auth','AUTH_REQUIRED'],['balance','INSUFFICIENT_BALANCE']]){const x=await run(scenario);assert.equal(x.error?.code,code);assert.equal(counts[scenario],1);assert.equal(x.error.recovery.retryCount,0);pass(scenario+' is terminal without retry');}
 const c=new AbortController(),canceled=await run('cancel',{signal:c.signal,onEvent:event=>{if(event.type==='model-retry')c.abort(new Error('explicit fixture user stop'));}});assert(canceled.error);assert.equal(counts.cancel,1);assert.equal(canceled.events.filter(e=>e.type==='reply-generation').length,0);pass('explicit cancellation during backoff stops retry and supplement');
 const supplemented=await run('empty-once');assert.ifError(supplemented.error);assert.equal(supplemented.sends,1);assert.equal(counts['empty-once'],2);assert.equal(supplemented.events.filter(e=>e.type==='reply-generation').length,1);pass('normal text-only finish gets one additional generation and final send');
 const empty=await run('empty-twice');assert.equal(empty.error?.code,'NO_VISIBLE_OUTPUT');assert.equal(counts['empty-twice'],2);pass('second text-only finish fails explicitly rather than silently succeeding');
 const forbidden=await run('empty-then-effect');assert.equal(forbidden.error?.code,'NO_VISIBLE_OUTPUT');assert.equal(forbidden.effects,0);assert.equal(counts['empty-then-effect'],2);pass('supplement cannot execute another side effect or request an unbounded model loop');
 const uncertain=await run('uncertain');assert.equal(uncertain.error?.code,'DELIVERY_UNCERTAIN');assert.equal(uncertain.sends,1);assert.equal(counts.uncertain,1);pass('unconfirmed send blocks supplement and repeated send');
 const progress=await run('progress-only');assert.ifError(progress.error);assert.equal(progress.sends,1);assert.equal(counts['progress-only'],2);assert.equal(progress.events.filter(e=>e.type==='reply-generation').length,0);pass('already accepted progress at normal end does not add a generation');
 const finalAfterError=await run('progress-error-final');assert.ifError(finalAfterError.error);assert.equal(finalAfterError.sends,2);assert.equal(finalAfterError.effects,1);assert.equal(counts['progress-error-final'],3);pass('progress then failed tool continues to final model send');
 const rate=await run('rate');assert.ifError(rate.error);assert.equal(counts.rate,3);pass('rate limit retries exactly twice without transport retry multiplication');
 const partial=await run('partial-stream');assert.ifError(partial.error);assert.equal(partial.effects,0);assert.equal(partial.sends,1);assert.equal(counts['partial-stream'],2);pass('interrupted attempt uses fresh upstream controller; partial tool call never executes');
 const silent=await run('silent');assert.ifError(silent.error);assert.equal(counts.silent,1);assert.equal(silent.sends,0);pass('legitimate no_reply remains silent with no extra generation');
 const tool=await run('tool-throw');assert.ifError(tool.error);assert.equal(tool.sends,1);assert.equal(tool.effects,1);const last=wires.filter(w=>w.scenario==='tool-throw').at(-1);assert.match(JSON.stringify(last.messages),/TOOL_EXECUTION_FAILED/);assert.doesNotMatch(JSON.stringify(last.messages),/sensitive path/);pass('arbitrary tool exception becomes safe failure receipt and model continues to send');
 assert.equal(checks.length,expectedChecks);passed=true;
}finally{
 await runtime.close();fixture.closeAllConnections();await new Promise(resolve=>fixture.close(resolve));await rm(dataDir,{recursive:true,force:true});
 const hashes={};for(const filename of sourceFiles)hashes[filename]=createHash('sha256').update(await readFile(filename)).digest('hex');await mkdir('artifacts',{recursive:true});const version=health?.version||path.basename(runtimeDir);await writeFile(`artifacts/model-recovery-${version}.json`,JSON.stringify({passed:passed&&JSON.stringify(hashes)===JSON.stringify(beforeHashes),expectedChecks,sourceUnchanged:JSON.stringify(hashes)===JSON.stringify(beforeHashes),beforeHashes,runtimeVersion:health?.version,bridgeVersion:health?.pluginVersion,checks,counts,hashes,temporaryDataRemoved:true,evidence:'Actual official SDK plus localhost deterministic HTTP model only; no real provider, user data or QQ.'},null,2));
}
