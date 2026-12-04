// Real official Agent/SystemPrompt/provider wire and persisted Session. The
// localhost model fixture only checks incoming instructions and calls Client
// send_message; it never calls Bash and does not prove real LLM understanding.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {mkdtemp,realpath,mkdir,readFile,readdir,writeFile,rm} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {systemMetricsInstructions} from '../plugins/suna-dsh/system-metrics.mjs';
import {decodeSessionJournal} from './session-journal.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const runtimeDir=path.resolve(process.argv[2]||process.env.SAND_SMOKE_RUNTIME_DIR||path.join(root,'runtime/dsh'));
const reportPath=path.resolve(process.argv[3]||process.env.SAND_SMOKE_REPORT_PATH||path.join(root,'artifacts/dsh-native-instructions-smoke.json'));
const temporary=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-native-instructions-')));
const dataDir=path.join(temporary,'runtime'),workspace=path.join(temporary,'workspace');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const prompt='Synthetic character instructions.\nKeep Unicode 字节、literal {{must_not_interpolate}} and whitespace.  \n';
const sourceFiles=['plugins/suna-dsh/index.mjs','plugins/suna-dsh/native-preset.mjs','plugins/suna-dsh/system-metrics.mjs'];
const report={checkedAt:new Date().toISOString(),passed:false,checks:[],sourceHashes:{},wires:[],evidence:'Real official DSH Agent, scoped native preset, SystemPrompt, provider wire and persisted Session. Fixed localhost model checks actual received text, then calls Client send_message only. No Bash execution, real model, account, channel, production data or settings; this proves instruction delivery, not LLM comprehension.'};
const cases=new Map(),errors=[];let runtime,health,auxiliaryRequests=0;
const pass=(name,details={})=>{report.checks.push({name,passed:true,...details});console.log('PASS '+name);};
const content=value=>typeof value==='string'?value:Array.isArray(value)?value.filter(block=>block.type==='text').map(block=>block.text).join(''):'';
const model=http.createServer(async(req,res)=>{
 try{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());
  const main=body.tools?.some(tool=>tool.function.name==='send_message');let item;
  if(main){
   const marker=JSON.stringify(body.messages).match(/__INSTRUCTIONS_[A-Z_]+__/g)?.at(-1);item=cases.get(marker);assert(item,'main request must map to its isolated case');
   item.requests++;assert.equal(item.requests,1,'terminal Client receipt must finish the fixture turn');
   const actual=body.messages.filter(message=>message.role==='system').map(message=>content(message.content)).join('\n');
   const expected=prompt+(item.helper?'\n\n'+systemMetricsInstructions:'');
   assert.equal(actual,expected,'actual provider system text must contain only the exact character prefix and eligible reviewed helper');
   assert(Buffer.from(actual).subarray(0,Buffer.byteLength(prompt)).equals(Buffer.from(prompt)),'character prompt must remain an exact UTF-8 byte prefix');
   const tools=body.tools.map(tool=>tool.function.name).sort();assert.deepEqual(tools,['send_message',...item.expectedNative].sort());
   report.wires.push({case:item.name,systemSha256:hash(actual),systemBytes:Buffer.byteLength(actual),prefixSha256:hash(prompt),exactPrefix:true,helperPresent:actual.includes('suna_system_metrics'),tools});
  }else auxiliaryRequests++;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'instructions-fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
  if(main){frame({role:'assistant',tool_calls:[{index:0,id:'instructions-'+item.name,type:'function',function:{name:'send_message',arguments:JSON.stringify({text:'Synthetic instruction delivery '+item.name})}}]});frame({},'tool_calls');}
  else{frame({role:'assistant',content:'Synthetic instructions title'});frame({},'stop');}
  res.end('data: [DONE]\n\n');
 }catch(error){errors.push(String(error.message));if(!res.headersSent)res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'Synthetic instruction wire assertion failed'}}));}
});
async function findJournal(sessionId){const base=path.join(dataDir,'dsh-home/sessions');for(const entry of await readdir(base,{withFileTypes:true})){if(!entry.isDirectory())continue;const file=path.join(base,entry.name,sessionId,'session.v4.jsonl.zstd');try{return decodeSessionJournal(await readFile(file)).toString().trim().split('\n').map(JSON.parse);}catch(error){if(error.code!=='ENOENT')throw error;}}throw Error('Isolated Session journal missing');}

try{
 for(const file of sourceFiles)report.sourceHashes[file]=hash(await readFile(path.join(root,file)));
 await mkdir(workspace,{recursive:true});
 await new Promise((resolve,reject)=>{model.once('error',reject);model.listen(0,'127.0.0.1',resolve);});
 runtime=createDshRuntime({projectRoot:root,dataDir,runtimeDir});
 await runtime.setModelConfig({provider:'instructions-fixture',model:'instructions-fixture',apiKey:'local-fixture-not-a-real-key',baseURL:`http://127.0.0.1:${model.address().port}/v1`});
 health=await runtime.start();
 const connection=JSON.parse(await readFile(path.join(dataDir,'dsh-home/suna-bridge/connection.json'),'utf8'));
 const rpc=async(route,body)=>{
  const response=await fetch(connection.endpoint+route,{method:body?'POST':'GET',headers:{authorization:'Bearer '+connection.token,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000)});
  const value=await response.json();assert(response.ok,`Isolated Bridge HTTP ${response.status}`);return value;
 };
 const catalog=await rpc('/native-tools');assert(catalog.tools.some(tool=>tool.name==='bash'&&tool.available&&tool.enableAllowed),'test requires a real supported confined Bash backend');
 const plans=[
  {name:'enabled',helper:true,allow:['bash'],expectedNative:['bash'],contextId:'instructions:resumed'},
  {name:'disabled',helper:false,allow:[],expectedNative:[],contextId:'instructions:resumed'},
  {name:'backend_unavailable',helper:false,allow:['bash'],expectedNative:[],contextId:'instructions:no-workspace',omitWorkspace:true},
  {name:'read_only',helper:false,allow:['read'],expectedNative:['read'],contextId:'instructions:read-only'},
 ];
 let resumedSession;
 for(const plan of plans){
  const item={...plan,requests:0,marker:'__INSTRUCTIONS_'+plan.name.toUpperCase()+'__'};cases.set(item.marker,item);
  const {id}=await rpc('/runs',{contextId:item.contextId,prompt,input:item.marker,provider:'instructions-fixture',model:'instructions-fixture',...(item.omitWorkspace?{}:{cwd:workspace}),tools:['send_message'],toolTerminations:{send_message:true},nativeTools:{protocol:'SUNA_NATIVE_AUTH_V1',allow:item.allow,catalogRevision:catalog.catalogRevision}});
  let after=0,finished,sendCalls=0,nativeCalls=0,unavailable=[];
  for(const deadline=Date.now()+30000;Date.now()<deadline;){
   const state=await rpc('/runs/'+id+'?after='+after);
   for(const event of state.events){after=Math.max(after,event.sequence);
    if(event.type==='native-tool-authorization'){nativeCalls++;await rpc('/runs/'+id+'/native-authorizations',{requestId:event.requestId,decision:{allowed:false}});}
    if(event.type==='native-tools-unavailable')unavailable.push(...event.tools);
    if(event.type==='tool-call'){assert.equal(event.name,'send_message');sendCalls++;await rpc('/runs/'+id+'/tools/claim',{callId:event.callId});await rpc('/runs/'+id+'/tools',{callId:event.callId,value:{ok:true,terminate:true}});}
   }
   if(!['running','queued'].includes(state.status)&&state.settled){finished=state;break;}
   await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert(finished,'isolated instruction run deadline exceeded');assert.equal(finished.status,'completed',errors.join('; ')||finished.error);assert.equal(item.requests,1);assert.equal(sendCalls,1);assert.equal(nativeCalls,0,'fixture must never execute native tools');
  const journal=await findJournal(finished.sessionId),system=journal.filter(event=>event.type==='system/message').at(-1),persisted=content(system?.data?.message?.content);assert.equal(persisted,prompt+(item.helper?'\n\n'+systemMetricsInstructions:''));
  if(item.name==='enabled')resumedSession=finished.sessionId;
  if(item.name==='disabled')assert.equal(finished.sessionId,resumedSession,'disabled case must remove helper from the same resumed Session');
  if(item.omitWorkspace)assert(unavailable.some(tool=>tool.name==='bash'),'missing bound workspace must report real native backend unavailability');
  pass(item.name+' receives the exact eligible system prompt on the real provider wire and in Session',{helperPresent:item.helper,nativeTools:item.expectedNative,requests:item.requests,systemSha256:hash(persisted),sameSessionResume:item.name==='disabled',unavailable:unavailable.map(tool=>tool.name),nativeToolCalls:nativeCalls});
 }
 assert.equal(errors.length,0,errors.join('; '));report.passed=true;
}catch(error){report.error={code:error.code||error.name,message:String(error.message).replaceAll(temporary,'[temporary]').replaceAll(root,'[project]').slice(0,1500)};process.exitCode=1;console.error(report.error);}
finally{
 try{await runtime?.close();report.ownedRuntimeStopped=true;}catch{report.passed=false;report.ownedRuntimeStopped=false;process.exitCode=1;}
 model.closeAllConnections();if(model.listening)await new Promise(resolve=>model.close(resolve));
 report.runtimeVersion=health?.version;report.pluginVersion=health?.pluginVersion;report.auxiliaryRequests=auxiliaryRequests;report.fixtureErrors=errors;report.sourceHashesAfter={};
 for(const file of sourceFiles)report.sourceHashesAfter[file]=hash(await readFile(path.join(root,file)));
 report.sourceUnchangedDuringRun=JSON.stringify(report.sourceHashes)===JSON.stringify(report.sourceHashesAfter);if(!report.sourceUnchangedDuringRun){report.passed=false;process.exitCode=1;}
 await rm(temporary,{recursive:true,force:true});report.temporaryDataRemoved=true;await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
}
