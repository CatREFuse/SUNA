// Real official Agent/ToolRuntime/preset + localhost model fixture. Machine
// cases use only a disposable workspace and the verified Seatbelt backend.
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtemp,realpath,mkdir,readFile,writeFile,rm,cp,symlink,readdir} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-native-execution-'))),runtimeSource=path.resolve(process.argv[2]||path.join(root,'runtime/dsh'));
const reportPath=path.resolve(process.argv[3]||path.join(root,'artifacts/dsh-native-execution-smoke.json'));
const checks=[],requests=[],report={checkedAt:new Date().toISOString(),passed:false,runtimeSource,checks,temporaryDataRemoved:false,evidence:'Real official DSH native ToolRuntime and run-private preset with authorization RPC; isolated localhost model fixture and disposable kernel-confined workspace. No real provider, account, user files or production permissions.'};
const pass=(name,value)=>{checks.push({name,passed:true,...(value?{value}:{})});console.log('PASS '+name);};
function assertNativeEvent(event){
  assert.deepEqual(Object.keys(event).sort(),['requestId','sequence','spec','type']);assert.match(event.requestId,/^[a-f0-9-]{36}$/);
  assert(event.spec&&typeof event.spec==='object');const spec=event.spec;
  assert.deepEqual(Object.keys(spec).sort(),spec.stage==='before'?['argsDigest','callId','rootCallId','stage','toolId']:['argsDigest','callId','leaseId','permissionRevision','rootCallId','stage','toolId']);
  assert.match(spec.toolId,/^native:/);assert.match(spec.argsDigest,/^[a-f0-9]{64}$/);
}
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
const outsideFile=path.join(dataDir,'outside-sentinel.txt'),outsideValue='SYNTHETIC-OUTSIDE-NOT-FOR-MODEL';let forbiddenNetworkRequests=0;
let runtime;const fixture=http.createServer(async(req,res)=>{
  if(req.url==='/network-denial'){forbiddenNetworkRequests++;res.end('network boundary failed');return;}
  const chunks=[];for await(const b of req)chunks.push(b);const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
  const count=body.messages.filter(m=>m.role==='tool').length;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'native-'+requests.length,object:'chat.completion.chunk',created:1,model:'native-fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  const machine=JSON.stringify(body.messages).includes('__NATIVE_MACHINE__');
  const long=JSON.stringify(body.messages).includes('__NATIVE_LONG__'),denied=JSON.stringify(body.messages).includes('__NATIVE_DENIALS__'),afterDenied=JSON.stringify(body.messages).includes('__NATIVE_AFTER_DENY__');
  const machinePlan=[['write',{file_path:'native-result.txt',content:'native-alpha\n'}],['read',{file_path:'native-result.txt'}],['edit',{file_path:'native-result.txt',old_string:'native-alpha',new_string:'native-beta'}],['read',{file_path:'native-result.txt'}],['bash',{description:'Check restricted shell and clean workspace environment',command:'printf native-shell; cat native-result.txt; env'}],['send_message',{text:'client-visible-after-machine'}]];
  const longPlan=[['bash',{description:'Test revocation of isolated command and descendants',command:'printf "%s\\n" "$$" > native-long.pid; set -m; (sleep 30; printf escaped > native-late.txt) & printf "%s\\n" "$!" > native-child.pid; wait',timeoutMs:60000}],['send_message',{text:'client-visible-after-revoke'}]];
  const deniedPlan=[['read',{file_path:outsideFile}],['write',{file_path:outsideFile,content:'must-not-replace-sentinel'}],['read',{file_path:'escape-link'}],['read',{file_path:'.env'}],['bash',{description:'Verify workspace secrets and network stay unavailable',command:`cat ${quote(outsideFile)}; cat escape-link; cat .env; curl --max-time 1 http://127.0.0.1:${fixture.address().port}/network-denial`}],['send_message',{text:'client-visible-after-denials'}]];
  const afterPlan=[['read',{file_path:'after-sensitive.txt'}],['send_message',{text:'client-visible-after-post-denial'}]];
  const plan=long?longPlan:denied?deniedPlan:afterDenied?afterPlan:machine?machinePlan:[['todo_write',{todos:[{content:'isolated native task',status:'pending'}]}],['send_message',{text:'client-visible-after-native'}]];
  if(count<plan.length){const [name,args]=plan[count];frame({role:'assistant',tool_calls:[{index:0,id:'native-call-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});frame({},'tool_calls');}
  else{frame({role:'assistant',content:'internal completion'});frame({},'stop');}res.end('data: [DONE]\n\n');
});
try{
  await new Promise((resolve,reject)=>{fixture.once('error',reject);fixture.listen(0,'127.0.0.1',resolve);});
  const plugin=path.join(dataDir,'plugin');await cp(path.join(root,'plugins/suna-dsh'),plugin,{recursive:true});report.sourceHashes={};for(const filename of ['index.mjs','native-tools.mjs','native-execution.mjs','native-preset.mjs','native-backends.mjs'])report.sourceHashes[filename]=createHash('sha256').update(await readFile(path.join(plugin,filename))).digest('hex');await cp(path.join(plugin,'index.mjs'),path.join(plugin,'production.mjs'));
  await writeFile(path.join(plugin,'index.mjs'),`import * as bridge from './production.mjs';import http from 'node:http';
import {writeFile} from 'node:fs/promises';export const name=bridge.name;export const inject=bridge.inject;export async function apply(ctx,config){await bridge.apply(ctx,config);const sessionController=ctx.get('sessionController');const server=http.createServer(async(req,res)=>{try{const id=new URL(req.url,'http://localhost').searchParams.get('id');const state=await sessionController.inspect(id);res.setHeader('content-type','application/json');res.end(JSON.stringify(state.events));}catch(error){res.statusCode=500;res.end(JSON.stringify({error:error.message}));}});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));await writeFile(${JSON.stringify(path.join(dataDir,'inspect.json'))},JSON.stringify({port:server.address().port}));ctx.on('dispose',()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));}`);
  runtime=createDshRuntime({projectRoot:root,dataDir,runtimeDir:runtimeSource,pluginDir:plugin,logger:entry=>{if(/error|failed|cannot|inactive|missing|unavailable/i.test(entry.message||''))console.log('DSH diagnostic '+entry.message);}});
  await runtime.setModelConfig({provider:'native-fixture',model:'native-fixture',apiKey:'isolated-fixture-key',baseURL:`http://127.0.0.1:${fixture.address().port}/v1`});const health=await runtime.start();report.runtimeVersion=health.version;report.pluginVersion=health.pluginVersion;assert(health.capabilities.includes('native-tools-auth-v1'));pass('native auth capability advertised');
  const connection=JSON.parse(await readFile(path.join(dataDir,'dsh-home/suna-bridge/connection.json'),'utf8'));
  const rpc=async(route,body)=>{const response=await fetch(connection.endpoint+route,{method:body?'POST':'GET',headers:{authorization:'Bearer '+connection.token,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const value=await response.json();if(!response.ok)throw new Error(route+' '+response.status+' '+JSON.stringify(value));return value;};
  const catalog=await rpc('/native-tools');assert(catalog.tools.some(t=>t.name==='todo_write'&&t.registered));
  const workspace=path.join(dataDir,'workspace');await mkdir(workspace,{recursive:true});
  const inspect=async id=>{const {port}=JSON.parse(await readFile(path.join(dataDir,'inspect.json'),'utf8'));return (await fetch(`http://127.0.0.1:${port}/?id=${encodeURIComponent(id)}`)).json();};
  for(const mode of ['allow','deny-before','deny-after','revoke']){
    const {id}=await rpc('/runs',{contextId:'native:'+mode,cwd:workspace,provider:'native-fixture',model:'native-fixture',input:'Use the todo tool, then send_message.',tools:['send_message'],nativeTools:{protocol:'SUNA_NATIVE_AUTH_V1',allow:['todo_write'],catalogRevision:catalog.catalogRevision}});
    let after=0,finished,visible=0;const phases=[];const deadline=Date.now()+30000;
    while(Date.now()<deadline){const state=await rpc('/runs/'+id+'?after='+after);for(const event of state.events){after=Math.max(after,event.sequence);
      if(event.type==='native-tool-authorization'){
        assertNativeEvent(event);const spec=event.spec;phases.push(spec.stage);
        if(mode==='revoke'&&spec.stage==='before'){await rpc('/runs/'+id+'/native-authorizations',{action:'revoke'});continue;}
        const allowed=!(mode==='deny-before'&&spec.stage==='before'||mode==='deny-after'&&spec.stage==='after');await rpc('/runs/'+id+'/native-authorizations',{requestId:event.requestId,decision:allowed?{allowed:true,leaseId:spec.leaseId||'lease-'+id,permissionRevision:1,expiresAt:Date.now()+3000}:{allowed:false}});
      }
      if(event.type==='tool-call'){visible++;await rpc('/runs/'+id+'/tools/claim',{callId:event.callId});await rpc('/runs/'+id+'/tools',{callId:event.callId,value:{ok:true}});}
    }if(!['running','queued'].includes(state.status)&&state.settled){finished=state;break;}await new Promise(resolve=>setTimeout(resolve,20));}
    assert(finished,'run timeout');assert.equal(finished.status,'completed',finished.error);assert.equal(visible,1,'Client send remains operational');
    const events=await inspect(finished.sessionId),results=events.filter(e=>e.type==='tool/result');assert(results.length>=2);
    const first=results[0].data.message??results[0].data.result??results[0].data;const hasTodo=events.some(e=>e.type==='todo/write');report.lastRun={mode,phases,todoEvent:hasTodo,firstResult:first,schemas:requests.at(-1)?.tools?.map(t=>t.function.name)};
    if(mode==='allow'){assert.equal(hasTodo,true);assert.deepEqual(phases,['before','after']);assert.equal(first.isError,false);}
    else{assert.equal(first.isError,true);assert(!JSON.stringify(first.content).includes('isolated native task'));if(mode!=='deny-after')assert.equal(hasTodo,false);}
    pass(mode+' uses real native tool pipeline and retains Client send',{phases,todoEvent:hasTodo,nativeResultError:first.isError});
  }
  assert(requests.some(r=>r.tools?.some(t=>t.function.name==='todo_write')));assert(!requests.some(r=>r.tools?.some(t=>/^(bash|read|write|pwsh)$/.test(t.function.name))));pass('memory-only runs do not expose machine schemas');
  const machineNames=['read','write','edit','bash'];for(const name of machineNames)assert(catalog.tools.some(t=>t.name===name&&t.available&&t.enableAllowed),name+' restricted backend must be available');
  const {id:machineId}=await rpc('/runs',{contextId:'native:machine',cwd:workspace,provider:'native-fixture',model:'native-fixture',input:'__NATIVE_MACHINE__ execute the isolated test plan.',tools:['send_message'],nativeTools:{protocol:'SUNA_NATIVE_AUTH_V1',allow:machineNames,catalogRevision:catalog.catalogRevision}});
  let cursor=0,machineFinished,visible=0;const machinePhases=[];
  for(const deadline=Date.now()+60000;Date.now()<deadline;){const state=await rpc('/runs/'+machineId+'?after='+cursor);for(const event of state.events){cursor=Math.max(cursor,event.sequence);if(event.type==='native-tool-authorization'){assertNativeEvent(event);const spec=event.spec;machinePhases.push({stage:spec.stage,tool:spec.toolId});await rpc('/runs/'+machineId+'/native-authorizations',{requestId:event.requestId,decision:{allowed:true,leaseId:spec.leaseId||'lease-'+spec.callId,permissionRevision:1,expiresAt:Date.now()+3000}});}if(event.type==='tool-call'){visible++;await rpc('/runs/'+machineId+'/tools/claim',{callId:event.callId});await rpc('/runs/'+machineId+'/tools',{callId:event.callId,value:{ok:true}});}}if(!['running','queued'].includes(state.status)&&state.settled){machineFinished=state;break;}await new Promise(resolve=>setTimeout(resolve,20));}
  assert(machineFinished,'machine run timeout');assert.equal(machineFinished.status,'completed',machineFinished.error);assert.equal(visible,1);const machineEvents=await inspect(machineFinished.sessionId),machineResults=machineEvents.filter(e=>e.type==='tool/result').map(e=>e.data.message??e.data.result??e.data);report.machine={phases:machinePhases,results:machineResults};assert.equal(machineResults.length,6);assert(machineResults.every(r=>r.isError===false),JSON.stringify(machineResults));assert.equal(await readFile(path.join(workspace,'native-result.txt'),'utf8'),'native-beta\n');assert(JSON.stringify(machineResults[4]).includes('native-shell'));assert(!/DSH_HOME=|API_KEY=|HTTPS?_PROXY=|BASH_ENV=/.test(JSON.stringify(machineResults[4])));pass('real official read/write/edit/bash use the confined workspace and preserve Client send',{nativeCalls:machinePhases.filter(x=>x.stage==='before').length});
  await writeFile(outsideFile,outsideValue);await symlink(outsideFile,path.join(workspace,'escape-link'));await writeFile(path.join(workspace,'.env'),'SYNTHETIC-WORKSPACE-PRIVATE');await writeFile(path.join(workspace,'after-sensitive.txt'),'SYNTHETIC-POST-CHECK-PRIVATE');
  report.machineCases=[];
  for(const mode of ['denials','post-denial','long-revoke']){
    const marker=mode==='denials'?'__NATIVE_DENIALS__':mode==='post-denial'?'__NATIVE_AFTER_DENY__':'__NATIVE_LONG__';
    const {id}=await rpc('/runs',{contextId:'native:'+mode,cwd:workspace,provider:'native-fixture',model:'native-fixture',input:marker,tools:['send_message'],nativeTools:{protocol:'SUNA_NATIVE_AUTH_V1',allow:machineNames,catalogRevision:catalog.catalogRevision}});
    let cursor=0,finished,sent=0,revokedAt;const phases=[];
    for(const deadline=Date.now()+45000;Date.now()<deadline;){const state=await rpc('/runs/'+id+'?after='+cursor);for(const event of state.events){cursor=Math.max(cursor,event.sequence);if(event.type==='native-tool-authorization'){assertNativeEvent(event);const spec=event.spec;phases.push({stage:spec.stage,tool:spec.toolId});await rpc('/runs/'+id+'/native-authorizations',{requestId:event.requestId,decision:mode==='post-denial'&&spec.stage==='after'?{allowed:false}:{allowed:true,leaseId:spec.leaseId||'lease-'+spec.callId,permissionRevision:1,expiresAt:Date.now()+3000}});}if(event.type==='tool-call'){sent++;await rpc('/runs/'+id+'/tools/claim',{callId:event.callId});await rpc('/runs/'+id+'/tools',{callId:event.callId,value:{ok:true}});}}
      if(mode==='long-revoke'&&!revokedAt&&phases.some(item=>item.stage==='recheck')){try{await readFile(path.join(workspace,'native-child.pid'),'utf8');revokedAt=Date.now();await rpc('/runs/'+id+'/native-authorizations',{action:'revoke'});}catch(error){if(error.code!=='ENOENT')throw error;}}
      if(!['running','queued'].includes(state.status)&&state.settled){finished=state;break;}await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert(finished,mode+' run timeout');assert.equal(finished.status,'completed',finished.error);assert.equal(sent,1,'Client send must remain usable');const events=await inspect(finished.sessionId),results=events.filter(e=>e.type==='tool/result').map(e=>e.data.message??e.data.result??e.data);const evidence={mode,phases,results};report.machineCases.push(evidence);
    if(mode==='denials'){assert.equal(await readFile(outsideFile,'utf8'),outsideValue);assert.equal(forbiddenNetworkRequests,0);assert(results.slice(0,4).every(r=>r.isError));assert(!JSON.stringify(events).includes(outsideValue));assert(!JSON.stringify(events).includes('SYNTHETIC-WORKSPACE-PRIVATE'));}
    if(mode==='post-denial'){assert.equal(results[0].isError,true);assert(!JSON.stringify(events).includes('SYNTHETIC-POST-CHECK-PRIVATE'));}
    if(mode==='long-revoke'){assert(revokedAt);assert(phases.some(item=>item.stage==='recheck'),'real long command must renew its lease before withdrawal');assert(Date.now()-revokedAt<12000,'revocation must settle without waiting for sleep');for(const file of ['native-long.pid','native-child.pid']){const pid=Number((await readFile(path.join(workspace,file),'utf8')).trim());assert(Number.isSafeInteger(pid)&&pid>1);assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});}await assert.rejects(readFile(path.join(workspace,'native-late.txt')),{code:'ENOENT'});assert.equal(results[0].isError,true);evidence.revocationSettleMs=Date.now()-revokedAt;}
    pass('real native '+mode+' enforces its boundary and preserves Client send',{phases,revocationSettleMs:evidence.revocationSettleMs});
  }
  assert.deepEqual((await readdir(workspace)).filter(name=>name.startsWith('.suna-native-')),[]);pass('all run-private machine backend directories are removed');report.passed=true;
}catch(error){report.error=String(error.stack||error);process.exitCode=1;console.error(report.error);}
finally{await runtime?.close();fixture.closeAllConnections();if(fixture.listening)await new Promise(resolve=>fixture.close(resolve));await rm(dataDir,{recursive:true,force:true});report.temporaryDataRemoved=true;await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2));}
