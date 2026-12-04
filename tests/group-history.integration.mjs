// Real isolated DSH + SUNA plugin, deterministic loopback provider. No QQ or paid model.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,readFile,writeFile,rm,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {withChannelGroupInput} from '../src/core/channel-group-input.mjs';
import {withDesktopModeratorInput} from '../src/core/desktop-group-moderator-input.mjs';
import {withGroupDecisionContext} from '../src/core/group-decision-projection.mjs';
import {toolSchemas} from '../plugins/suna-dsh/index.mjs';

const projectRoot=process.cwd(),runtimeDir=path.resolve(process.argv[2]??JSON.parse(await readFile('.suna-dev/runtime/dsh-selected.json','utf8')).path);
const reportPath=path.resolve(process.argv[3]??'artifacts/group-history-integration.json');
const report={passed:false,realDsh:true,realPlugin:true,loopbackProvider:true,realProvider:false,realQq:false,runningAppTouched:false,checks:[]};
const cli=path.join(runtimeDir,'node_modules/@deepseek-ai/dsh/lib/bin.js');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const before=hash(await readFile(cli));
const scope={id:'g',kind:'group',channel:'onebot',participantIds:['arona']};
const rows=(from,to)=>Array.from({length:to-from+1},(_,i)=>({id:'m'+(from+i),sequence:from+i,conversationId:'g',sender:{id:'human',type:'human',name:'Fixture'},text:'MESSAGE_'+(from+i),blocks:[]}));
const wireIds=body=>(body.messages??[]).flatMap(m=>typeof m.content==='string'?[m.content]:(m.content??[]).filter(p=>p.type==='text').map(p=>p.text)).flatMap(s=>[...s.matchAll(/<suna_(?:channel|desktop)_group>\n(.*?)\n<\/suna_(?:channel|desktop)_group>/gs)].flatMap(m=>JSON.parse(m[1]).messages.map(r=>r.id)));
const wireDecisions=body=>(body.messages??[]).flatMap(m=>typeof m.content==='string'?[m.content]:(m.content??[]).filter(p=>p.type==='text').map(p=>p.text)).flatMap(s=>[...s.matchAll(/<suna_group_decisions>(.*?)<\/suna_group_decisions>/gs)].flatMap(m=>JSON.parse(m[1]).decisions));
const decisionHistory=new Map();
let server,runtime,temporary,phase=0,step=0,calls=0,sends=0,memoryCalls=0;const failures=[];
const expected=[[],rows(1,32),rows(1,48),rows(1,64),rows(1,65),rows(50,71),rows(50,71),rows(72,103),rows(50,103),rows(1,32),rows(1,48),rows(50,114),rows(99,116)].map(a=>a.map(r=>r.id));
try{
  temporary=await mkdtemp(path.join(os.tmpdir(),'suna-incremental-group-'));
  server=http.createServer(async(req,res)=>{
    try{
      let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);
      const isMain=body.tools?.some(t=>t.function?.name==='send_message');let tool;
      if(isMain){
        calls++;const actual=wireIds(body),want=[4,11].includes(phase)&&step>0?rows(phase===4?50:99,phase===4?65:114).map(r=>r.id):expected[phase];
        assert.deepEqual(actual,want,'actual model wire phase '+phase+' step '+step);assert.equal(new Set(actual).size,actual.length);
        const decisions=wireDecisions(body),keys=decisions.map(d=>JSON.stringify(d));assert.equal(new Set(keys).size,keys.length,'each active decision fact appears once on model wire');
        assert.deepEqual(keys,[...decisionHistory.get(report.currentContext).values()].map(d=>JSON.stringify(d)),'no decision fact lost across memory trim or restart');
        if([4,11].includes(phase)&&step>0){const text=JSON.stringify(body.messages);assert(text.includes('MEMORY_RECEIPT'),'tool result survived trim');assert(text.includes('add_work_memory'),'assistant call survived trim');}
        if(phase===5)assert(JSON.stringify(body.messages).includes('CONTINUOUS_REPLY_3'),'prior assistant/tool conversation survived restart');
        if(phase===12&&step===0){const receipt=await runtime.deliverTTM({contextId:'group-incremental',mode:'steer',content:'ISOLATED_TTUF_FACT_NO_NATIVE_AUTH',deliveryId:'native-revoke-fixture',source:{pluginId:'suna-group-fixture'}});assert.equal(receipt.accepted,true);assert.equal(receipt.authorityRestricted,true);report.nativeRevokedDuringConversation=true;}
        if(phase===12&&step>0)assert(JSON.stringify(body.messages).includes('ISOLATED_TTUF_FACT_NO_NATIVE_AUTH'),'steered fact retained while normal Client continuation survives native revocation');
        report.checks.push({phase,step,count:actual.length,unique:true});
        tool=[4,11,12].includes(phase)&&step++===0?{name:'add_work_memory',arguments:JSON.stringify({what:'Isolated memory',desc:'Fixture only',impression_score:1})}:{name:'send_message',arguments:JSON.stringify({content:'CONTINUOUS_REPLY_'+phase,terminate:true})};
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'group-fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
      if(tool){frame({role:'assistant',tool_calls:[{index:0,id:'call-'+phase+'-'+step,type:'function',function:tool}]});frame({},'tool_calls');}
      else{frame({role:'assistant',content:'fixture title'});frame({},'stop');}
      res.end('data: [DONE]\n\n');
    }catch(error){failures.push(error.message);if(!res.headersSent)res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'group fixture assertion failed'}}));}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const start=async()=>{
    runtime=createDshRuntime({projectRoot,dataDir:path.join(temporary,'runtime'),runtimeDir,pluginDir:process.env.SUNA_GROUP_FIXTURE_PLUGIN_DIR??path.join(projectRoot,'plugins/suna-dsh')});
    await runtime.setModelConfig({provider:'group-fixture',model:'group-fixture',baseURL:`http://127.0.0.1:${server.address().port}/v1`,api:'openai-completions',apiKey:'isolated-fixture-only'});
    const health=await runtime.start();assert(health.capabilities.includes('incremental-group-history-v1'));report.pluginVersion=health.pluginVersion;
  };
  await start();
  const run=async(messages,{contextId='group-incremental',characterId='arona',desktop=false}={})=>{
    step=0;report.currentContext=contextId;
    const decisions=messages.slice(0,16).map(m=>({batchId:'decision-'+m.id,anchorMessageId:m.id,inputUpperSequence:m.sequence,decision:{shouldReply:true,reason:'ISOLATED_DECISION_'+m.id,resolvedReferences:[]}}));
    const seen=decisionHistory.get(contextId)??new Map();for(const d of decisions)seen.set(d.batchId,d);decisionHistory.set(contextId,seen);
    const inputPrompt=withGroupDecisionContext((desktop?withDesktopModeratorInput:withChannelGroupInput)('ISOLATED_CURRENT_INPUT',{messages,trigger:messages.at(-1),characterId}),decisions);
    const result=await runtime.run({contextId,conversation:desktop?{...scope,channel:'desktop'}:scope,character:{id:characterId,name:characterId},messages,prompt:'Fixture: use send_message; normal assistant history must continue.',inputPrompt,testMode:true,workspace:path.join(temporary,'workspace'),signal:AbortSignal.timeout(45000),maxSteps:4,
      toolDefinitions:[{name:'send_message',...toolSchemas.send_message,terminate:true},{name:'add_work_memory',...toolSchemas.add_work_memory,terminate:false}],
      tools:{send_message:async args=>{sends++;return {status:'completed',content:args.content,terminate:true};},add_work_memory:async()=>{memoryCalls++;return {status:phase===11?'failed':'completed',memoryId:'fixture-memory',receipt:'MEMORY_RECEIPT',terminate:false};}}});
    assert.equal(result.status,'completed',JSON.stringify(result));assert.deepEqual(failures,[]);return result;
  };
  phase=1;const first=await run(rows(1,32));report.sessionId=first.sessionId;
  phase=2;assert.equal((await run(rows(17,48))).sessionId,first.sessionId);
  phase=3;await run(rows(33,64));
  phase=4;await run(rows(34,65));assert.equal(memoryCalls,1);
  await runtime.close();runtime=null;await start();
  phase=5;assert.equal((await run(rows(40,71))).sessionId,first.sessionId);
  phase=6;await run(rows(40,71)); // identical delivery: nothing re-appended
  phase=7;await run(rows(72,103),{contextId:'other-group-session',characterId:'plana'}); // independent role scope
  phase=8;await run(rows(72,103)); // original role keeps its own read cursor
  phase=9;await run(rows(1,32),{contextId:'desktop-group',desktop:true});
  phase=10;await run(rows(17,48),{contextId:'desktop-group',desktop:true});
  phase=11;await run(rows(83,114));assert.equal(memoryCalls,2);
  phase=12;await run(rows(85,116));assert.equal(memoryCalls,3);
  assert.equal(sends,12);assert.equal(calls,15);assert.deepEqual(failures,[]);report.passed=true;
}catch(error){report.error={name:error.name,message:error.message.slice(0,4500)};process.exitCode=1;}
finally{
  try{await runtime?.close();}catch(error){report.cleanupError=error.message;report.passed=false;process.exitCode=1;}
  if(server){server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));}
  if(temporary)await rm(temporary,{recursive:true,force:true});
  report.officialDshUnchanged=before===hash(await readFile(cli));report.modelCalls=calls;report.sendCalls=sends;report.memoryCalls=memoryCalls;report.failures=failures;
  if(!report.officialDshUnchanged){report.passed=false;process.exitCode=1;}
  await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}
