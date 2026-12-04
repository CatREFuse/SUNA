// Official isolated DSH and real SUNA Bridge; deterministic loopback model only.
// Does not contact a paid model, QQ, or the running test application's data.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,readFile,writeFile,rm,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {withGroupDecisionContext} from '../src/core/group-decision-projection.mjs';
import {toolSchemas} from '../plugins/suna-dsh/index.mjs';

const root=process.cwd(),runtimeDir=path.resolve(process.argv[2]??'.suna-dev/runtime/runtimes/0.2.1-rc.5-bf774be7');
const reportPath=path.join(root,'artifacts/scheduler-flow-fix-20261103/dsh-context-protocol.json');
const report={checkedAt:new Date().toISOString(),passed:false,realDsh:false,realPlugin:false,loopbackModel:true,paidModel:false,realQq:false,runningAppTouched:false};
const summary={batchId:'isolated-batch',anchorMessageId:'isolated-message',inputUpperSequence:1,decision:{shouldReply:true,reason:'直接向角色提问 <safe> & data',resolvedReferences:[{expression:'它',referent:'本群讨论的示例项目',messageIds:['isolated-message']}]}};
const input=withGroupDecisionContext('ISOLATED_GROUP_DECISION_CONTEXT',[summary]);
let temporary,runtime,server;const errors=[];let modelCalls=0,sendCalls=0;
const cli=path.join(runtimeDir,'node_modules/@deepseek-ai/dsh/lib/bin.js');let beforeHash;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
try{
 const manifest=JSON.parse(await readFile(path.join(runtimeDir,'manifest.json'),'utf8'));assert.equal(manifest.name,'@deepseek-ai/dsh');assert.equal(manifest.completeOfficialDistribution,true);
 beforeHash=hash(await readFile(cli));if(manifest.cliSha256)assert.equal(beforeHash,manifest.cliSha256);
 temporary=await mkdtemp(path.join(os.tmpdir(),'suna-decision-dsh-'));
 server=http.createServer(async(req,res)=>{
  try{
   let raw='';for await(const chunk of req){raw+=chunk;assert(raw.length<2*1024*1024);}
   const body=JSON.parse(raw),hasSend=body.tools?.some(tool=>tool.function?.name==='send_message');let call;
   if(hasSend){
    modelCalls++;assert.equal(modelCalls,1);
    const text=(body.messages??[]).filter(m=>m.role==='user').map(m=>typeof m.content==='string'?m.content:m.content?.map(part=>part.text??'').join('')).join('\n');
    const match=text.match(/<suna_group_decisions>([\s\S]*?)<\/suna_group_decisions>/);assert.ok(match,'actual DSH model wire must carry decision context');
    assert.deepEqual(JSON.parse(match[1]),{source:'group_scheduler',decisions:[summary]});assert.doesNotMatch(text,/<safe>/);
    report.actualModelWireDecisionMatched=true;call={name:'send_message',arguments:JSON.stringify({content:'isolated decision context received',terminate:true})};
   }
   res.writeHead(200,{'content-type':'text/event-stream'});
   const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'decision-fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
   if(call){frame({role:'assistant',tool_calls:[{index:0,id:'decision-send',type:'function',function:call}]});frame({},'tool_calls');}
   else{frame({role:'assistant',content:'isolated fixture'});frame({},'stop');}
   res.end('data: [DONE]\n\n');
  }catch(error){errors.push(error.message);if(!res.headersSent)res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'isolated fixture assertion failed'}}));}
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 runtime=createDshRuntime({projectRoot:root,dataDir:path.join(temporary,'runtime'),runtimeDir,pluginDir:path.join(root,'plugins/suna-dsh')});
 await runtime.setModelConfig({provider:'decision-fixture',model:'decision-fixture',baseURL:`http://127.0.0.1:${server.address().port}/v1`,api:'openai-completions',apiKey:'isolated-fixture-not-real'});
 const health=await runtime.start();report.realDsh=true;report.pluginVersion=health.pluginVersion;assert.equal(health.pluginVersion,'0.4.6');
 const result=await runtime.run({contextId:'isolated-decision-context',character:{id:'fixture-role',name:'Fixture'},conversation:{id:'fixture-group',channel:'onebot',kind:'group',participantIds:['fixture-role']},messages:[],prompt:'Isolated fixture: send the requested final response through send_message.',inputPrompt:input,testMode:true,workspace:path.join(temporary,'workbench'),signal:AbortSignal.timeout(45000),authority:{isOwner:false},maxSteps:3,terminalTools:['send_message'],toolDefinitions:[{name:'send_message',...toolSchemas.send_message,terminate:true}],tools:{send_message:async args=>{assert.equal(args.content,'isolated decision context received');sendCalls++;return {ok:true,status:'completed',terminate:true};}}});
 assert.equal(result.status,'completed');assert.equal(sendCalls,1);assert.equal(modelCalls,1);assert.deepEqual(errors,[]);report.realPlugin=true;report.passed=true;
}catch(error){report.error={code:error.code??error.name,message:String(error.message).slice(0,1200)};process.exitCode=1;}
finally{
 try{await runtime?.close();}catch(error){report.cleanupError=error.message;report.passed=false;process.exitCode=1;}
 if(server){server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));}
 if(temporary)await rm(temporary,{recursive:true,force:true});
 report.officialDshUnchanged=beforeHash?hash(await readFile(cli))===beforeHash:null;report.modelCalls=modelCalls;report.sendCalls=sendCalls;report.errors=errors;report.temporaryRemoved=true;
 if(report.officialDshUnchanged===false){report.passed=false;process.exitCode=1;}
 await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}
