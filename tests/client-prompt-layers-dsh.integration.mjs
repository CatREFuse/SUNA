// Real official DSH + SUNA plugin; local protocol and send callback fixtures only.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const runtimeDir=path.resolve(process.argv[2]||'runtime/dsh');
const reportPath=path.resolve(process.argv[3]||'artifacts/client-prompt-layers-20261107/real-dsh.json');
const native=process.argv[4]==='responses',compatible=native||process.argv[4]==='compatible';
const largeRpc=process.argv.includes('--large-rpc');
const largeText=largeRpc?'x'.repeat(2*1024*1024+128):'';
const temporary=await mkdtemp(path.join(os.tmpdir(),'suna-client-layers-dsh-'));
const wires=[],errors=[],visible=[],runtimeErrors=[];let runtime;
const report={checkedAt:new Date().toISOString(),runtimeDir,compatible,passed:false,modelFixture:true,realDsh:true,realQq:false,paidCredentials:false,productionWrites:0,dshSourceModified:false,currentInstanceRestarted:false};
const sourceFiles=['src/core/prompts.mjs','src/core/runtime-prompt-layers.mjs','src/runtime/dsh-runtime.mjs','src/runtime/ephemeral-images.mjs','src/runtime/client-developer-wire.mjs','plugins/suna-dsh/index.mjs','plugins/suna-dsh/client-prompt-layers.mjs','plugins/suna-dsh/client-prompt-xml.mjs'];
const hashes=async()=>Object.fromEntries(await Promise.all(sourceFiles.map(async file=>[file,createHash('sha256').update(await readFile(path.join(root,file))).digest('hex')])));
report.sourceHashes=await hashes();
function validateInstructions(body,isNative=false){
  const index=wires.length;wires.push(body);
  if(largeRpc&&index===0)assert.ok(JSON.stringify(body).includes('START_'+largeText+'_END'),'large input must reach the provider intact');
  const instructions=[...(isNative&&body.instructions?[{role:'system',content:body.instructions}]:[]),...(isNative?body.input:body.messages).filter(message=>['system','developer'].includes(message.role))];
  const all=instructions.map(message=>typeof message.content==='string'?message.content:JSON.stringify(message.content)).join('\n');
  assert.match(all,/CLIENT_PERSONA_ONLY/);
  assert.equal((all.match(/<dev-prompt>/g)??[]).length,index===2?0:1);
  if(index===0)assert.match(all,/DEVELOPER_ONE/);
  if(index===1){assert.match(all,/DEVELOPER_TWO/);assert.doesNotMatch(all,/DEVELOPER_ONE/);}
  if(index===2)assert.doesNotMatch(all,/DEVELOPER_ONE|DEVELOPER_TWO/);
  if(index!==2){const tagged=instructions.find(message=>JSON.stringify(message.content??'').includes('<dev-prompt>'));assert.equal(tagged.role,compatible?'developer':'system');if(compatible)assert.ok(!JSON.stringify(tagged.content).includes('CLIENT_PERSONA_ONLY'));}
  return index;
}
const model=http.createServer(async(req,res)=>{
  try{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    if(!body.tools?.some(tool=>tool.function?.name==='send_message')){
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end('data: '+JSON.stringify({id:'title-fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta:{role:'assistant',content:'Fixture title'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');return;
    }
    const index=validateInstructions(body);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=(delta,reason=null)=>res.write('data: '+JSON.stringify({id:`fixture-${index}`,object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason:reason}]})+'\n\n');
    frame({role:'assistant',tool_calls:[{index:0,id:`send-${index}`,type:'function',function:{name:'send_message',arguments:JSON.stringify({content:'<dialog>LOCAL_SEND_FIXTURE</dialog>',terminate:true})}}]});frame({},'tool_calls');res.end('data: [DONE]\n\n');
  }catch(error){errors.push(String(error));res.writeHead(500);res.end('{"error":{"message":"Local fixture assertion failed"}}');}
});
try{
  await new Promise((resolve,reject)=>{model.once('error',reject);model.listen(0,'127.0.0.1',resolve);});
  const provider={id:'layer-fixture',kind:'api-key',name:'Local fixture',api:'openai-completions',baseURL:`http://127.0.0.1:${model.address().port}/v1`,apiKey:'fixture-only',models:[{id:'layer-fixture',imageInput:false,reasoningEfforts:['off','low','high']}]};
  if(native){provider.kind='openai-auth';provider.models=[{id:'gpt-6.1-sol'}];delete provider.apiKey;}
  const registry=compatible?{internalState:async()=>({providers:[provider]}),resolve:async()=>({provider,model:provider.models[0],selection:{providerId:provider.id,modelId:provider.models[0].id,...(!native?{reasoningEffort:'low'}:{})}})}:undefined;
  let ephemeralFetch;
  if(native){
    const authDir=path.join(temporary,'runtime/client-auth');await mkdir(authDir,{recursive:true});
    await writeFile(path.join(authDir,'client-openai.json'),JSON.stringify({kind:'grant',payload:{type:'oauth',access:'fixture-only',refresh:'fixture-only-refresh',expires:Date.now()+3600000,clientId:'fixture-client',scopes:['chatgpt.tokens.use.direct']}}),{mode:0o600});
    ephemeralFetch=async(url,options)=>{
      assert.equal(String(url),'https://api.openai.com/v1/responses');
      const body=await new Response(options.body).json();
      const declared=[...(body.tools??[]),...(body.input??[]).filter(item=>item.type==='additional_tools').flatMap(item=>item.tools??[])];
      const main=declared.some(tool=>tool.name==='send_message');
      const index=main?validateInstructions(body,true):0;
      const output=main?{type:'function_call',id:`fc_${index}`,call_id:`call_${index}`,name:'send_message',arguments:'{"content":"<dialog>LOCAL_SEND_FIXTURE</dialog>","terminate":true}',status:'completed'}:{type:'message',id:'fixture_title',role:'assistant',status:'completed',content:[{type:'output_text',text:'Fixture title',annotations:[]}]};
      const events=[{type:'response.created',response:{id:`resp_${index}`}},{type:'response.output_item.added',output_index:0,item:main?{...output,arguments:''}:{...output,content:[]}},...(main?[{type:'response.function_call_arguments.done',output_index:0,arguments:output.arguments}]:[]),{type:'response.output_item.done',output_index:0,item:output},{type:'response.completed',response:{id:`resp_${index}`,model:body.model,status:'completed',output:[output],usage:{input_tokens:5,output_tokens:3,total_tokens:8,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}}];
      return new Response(events.map(event=>`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
    };
  }
  runtime=createDshRuntime({projectRoot:root,dataDir:path.join(temporary,'runtime'),runtimeDir,pluginDir:path.join(root,'plugins/suna-dsh'),registry,ephemeralFetch});
  if(!registry)await runtime.setModelConfig({provider:'layer-fixture',model:'layer-fixture',baseURL:provider.baseURL,api:'openai-completions',apiKey:'fixture-only'});
  const health=await runtime.start();assert(health.capabilities.includes('client-prompt-layers-v1'));
  report.runtimeVersion=health.version;report.pluginVersion=health.pluginVersion;
  const probe=await runtime.probe();assert.deepEqual(probe.promptSections,['suna:character']);
  for(const [index,developerPrompt] of ['DEVELOPER_ONE','DEVELOPER_TWO',''].entries()){
    if(index===2){await runtime.stop();await runtime.start();}
    const result=await runtime.run({contextId:'isolated-client-layers',prompt:'CLIENT_PERSONA_ONLY',developerPrompt,inputPrompt:largeRpc&&index===0?'START_'+largeText+'_END':`SYNTHETIC_INPUT_${index}`,messages:[],workspace:path.join(temporary,'workspace'),testMode:true,maxSteps:2,onEvent:event=>{if(event.type==='model-call'&&event.call?.failure)runtimeErrors.push(event.call.failure);if(event.type==='error')runtimeErrors.push(event);},
      tools:{send_message:async args=>{visible.push(args.content);return {ok:true,status:'completed',terminate:true};}},terminalTools:['send_message']});
    assert.equal(result.status,'completed');
  }
  assert.equal(wires.length,3);assert.equal(visible.length,3);assert.deepEqual(errors,[]);
  assert.deepEqual(await hashes(),report.sourceHashes);
  report.passed=true;report.wireRequests=wires.length;report.visibleLocalCallbacks=visible.length;report.completeSectionRetained=true;report.resumeReplacementAndClear=true;
}catch(error){report.error=String(error?.message??error).replaceAll(temporary,'[temporary]');process.exitCode=1;}
finally{
  await runtime?.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));
  report.fixtureErrors=errors;
  report.runtimeErrors=runtimeErrors;
  report.wireInstructions=wires.map(wire=>[...(native&&wire.instructions?[{role:'system',content:wire.instructions}]:[]),...(native?wire.input:wire.messages).filter(message=>['system','developer'].includes(message.role))].map(message=>({role:message.role,content:message.content})));
  await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
  await rm(temporary,{recursive:true,force:true});console.log(JSON.stringify({passed:report.passed,runtimeVersion:report.runtimeVersion,compatible,native,wireRequests:report.wireRequests,error:report.error,reportPath}));
}
