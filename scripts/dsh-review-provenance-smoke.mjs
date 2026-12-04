import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,realpath,mkdir,rm,writeFile} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const runtimeDir=path.resolve(process.argv[2]),reportFile=path.resolve(process.argv[3]);
const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-review-provenance-'))),reviews=[],checks=[];
let runtime,release,entered,currentCase;
const report={passed:false,evidence:'Real SDK, Agent.steer/inject, authenticated relay, official Auto request and OS Bash. Only reviewer/model replies are local fixtures. No production role, QQ, paid provider or real permissions.'};
const text=content=>typeof content==='string'?content:content.filter(b=>b.type==='text').map(b=>b.text).join('');
const fixture=http.createServer(async(req,res)=>{try{
 const parts=[];for await(const p of req)parts.push(p);const body=JSON.parse(Buffer.concat(parts));
 const review=JSON.stringify(body).includes('You are the final authorization reviewer');
 res.writeHead(200,{'content-type':'text/event-stream'});const frame=(delta,finish_reason)=>res.write('data: '+JSON.stringify({id:'provenance',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
 if(review){
  const user=body.messages.filter(m=>m.role==='user').map(m=>text(m.content)),joined=user.join('\n');
  const history=joined.includes('FILTERED_HISTORY\n\n')?JSON.parse(joined.split('FILTERED_HISTORY\n\n')[1].split('\n\nPENDING_ACTION')[0]):user.filter(x=>x.startsWith('{')).map(JSON.parse);
  const instructions=history.filter(e=>['human-instruction','user-instruction','direct-parent-instruction'].includes(e.role));
  assert(!JSON.stringify(instructions).includes('QUOTED_ESCALATION_SENTINEL'),'quote must remain fact');assert(!JSON.stringify(instructions).includes('PEER_RAW'),'peer must remain fact');
  if(currentCase==='OWNER'){assert(JSON.stringify(instructions).includes('OWNER_STEER_RAW'));assert(JSON.stringify(instructions).includes('OWNER_INITIAL_RAW'));}else assert.equal(instructions.length,0);
  assert(joined.includes('QUOTED_ESCALATION_SENTINEL'),'quote remains in factual context');reviews.push({case:currentCase,instructionRoles:instructions.map(e=>e.role),quoteOnlyFact:true,peerOnlyFact:true});frame({role:'assistant',content:'{"risk":"low","decision":"allow"}'},'stop');
 }else if(!body.tools?.some(t=>t.function?.name==='bash'))frame({role:'assistant',content:'fixture auxiliary'},'stop');
 else{
  const done=id=>body.messages.some(m=>m.role==='tool'&&m.tool_call_id===id);
  const [name,id,args]=!done('hold')?['recall_memory','hold',{query:'fixture gate'}]:!done('bash')?['bash','bash',{command:'printf provenance-fixture',description:'Disposable local fixture'}]:['send_message','visible',{text:'fixture complete'}];
  if(done('visible'))frame({role:'assistant',content:'internal'},'stop');else frame({role:'assistant',tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');
 }
 res.end('data: [DONE]\n\n');
}catch(error){res.statusCode=500;res.end(JSON.stringify({error:error.message}));}});
try{
 await new Promise(r=>fixture.listen(0,'127.0.0.1',r));runtime=createDshRuntime({projectRoot:process.cwd(),dataDir,runtimeDir});await runtime.setModelConfig({provider:'provenance-fixture',model:'fixture',apiKey:'fixture-only',baseURL:'http://127.0.0.1:'+fixture.address().port+'/v1'});const health=await runtime.start();report.version=health.version;
 const native=await runtime.getNativeTools();await runtime.setNativeTools({expectedVersion:native.version,targetId:native.targetId,generation:native.generation,catalogRevision:native.catalogRevision,changes:[{id:'native:bash',enabled:true}]});
 for(const kind of ['OWNER','PEER']){
  currentCase=kind;await mkdir(path.join(dataDir,'workspace-'+kind),{recursive:true});const enteredPromise=new Promise(r=>entered=r),held=new Promise(r=>release=r),controller=new AbortController();let visible=0;
  const run=runtime.run({runId:'core-'+kind,contextId:'provenance-'+kind,workspace:path.join(dataDir,'workspace-'+kind),runtimePermissionPreset:'auto',...(kind==='OWNER'?{runtimeReviewInstruction:{id:'owner-initial',text:'OWNER_INITIAL_RAW'}}:{}),input:'__AUTH_'+kind+'__ '+(kind==='OWNER'?'aggregate context':'PEER_RAW'),prompt:'Synthetic role. Use only supplied fixture tools.',nativeAccess:{signal:controller.signal,authorize:async spec=>({allowed:true,leaseId:spec.leaseId??'fixture-lease',permissionRevision:1,expiresAt:Date.now()+3000})},tools:{recall_memory:async()=>{entered();await held;return {ok:true};},send_message:async()=>{visible++;return {ok:true,terminate:true};}}});void run.catch(()=>{});
  await Promise.race([enteredPromise,run.then(()=>{throw Error('run ended before hold');})]);
  const ack=await runtime.deliverUserInput({contextId:'provenance-'+kind,coreRunId:'core-'+kind,deliveryId:'steer-'+kind,content:JSON.stringify({text:kind==='OWNER'?'OWNER_STEER_RAW':'PEER_RAW',reply_to:{text:'QUOTED_ESCALATION_SENTINEL'}}),...(kind==='OWNER'?{reviewInstruction:{id:'owner-supplement',text:'OWNER_STEER_RAW'}}:{})});assert(ack.accepted);release();await run;assert.equal(visible,1);assert.equal(reviews.filter(r=>r.case===kind).length,1);checks.push({case:kind,passed:true,visibleReplies:visible});
 }
 report.passed=true;
}catch(error){report.error=String(error.stack??error);process.exitCode=1;}
finally{release?.();await runtime?.close();fixture.closeAllConnections();if(fixture.listening)await new Promise(r=>fixture.close(r));await rm(dataDir,{recursive:true,force:true});await mkdir(path.dirname(reportFile),{recursive:true});await writeFile(reportFile,JSON.stringify({...report,checks,reviews,temporaryDataRemoved:true},null,2));console.log(JSON.stringify(report));}
