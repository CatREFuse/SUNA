import {createServer} from 'node:http';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,mkdir,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {randomUUID,createHash} from 'node:crypto';
import {validateNapcatRuntime,createNapcatManaged} from '../src/plugins/napcat-managed.mjs';

// Real product Electron/preload/IPC/server/manager smoke. Only a clean,
// unscanned instance is created; no channel connect or send operation exists.
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const execute=promisify(execFile),sleep=ms=>new Promise(resolve=>{const timer=setTimeout(resolve,ms);timer.unref();});
const reportPath=path.join(root,'artifacts/napcat-native-ipc-smoke.json');
const originalPids=[9305,71441],identity=async pid=>{try{return (await execute('/bin/ps',['-ww','-p',String(pid),'-o','pid=,lstart=,comm='])).stdout.trim();}catch{return null;}};
const original=await Promise.all(originalPids.map(identity));
if(original.some(value=>!value))throw new Error('ORIGINAL_PROCESS_BASELINE_MISSING');
await validateNapcatRuntime(path.join(root,'runtime/napcat'));
const temporary=await realpath(await mkdtemp(path.join(tmpdir(),'suna-native-napcat-ipc-'))),dataDir=path.join(temporary,'data'),nonce=randomUUID();
const requestId='native-smoke-'+randomUUID(),report={createdAt:new Date().toISOString(),passed:false,originalPids,checks:[]};
let electron,exitPromise,rendererResult,resolveResult,instancePid,server,finished=false;
const resultPromise=new Promise(resolve=>{resolveResult=resolve;});
const html=`<!doctype html><meta charset="utf-8"><title>NapCat 原生 IPC 隔离验收</title><body><p id="state">正在验证原生创建接口</p><script>
const nonce=${JSON.stringify(nonce)},requestId=${JSON.stringify(requestId)};
(async()=>{let result,first,attempts=0;try{
 if(typeof window.sandbook?.createManagedChannel!=='function')throw new Error('PRELOAD_MISSING');
 const deadline=Date.now()+180000;
 do{result=await window.sandbook.createManagedChannel({pluginId:'suna-napcat',characterId:'aiko',requestId});attempts++;
  first??={accountId:result.accountId,instanceId:result.instanceId};
  if(result.accountId!==first.accountId||result.instanceId!==first.instanceId)throw new Error('IDEMPOTENCY_FAILED');
  if(result.login?.status==='confirmed'||result.login?.online===true)throw new Error('UNEXPECTED_LOGGED_IN');
  if(result.login?.qrContent)break;
  await new Promise(resolve=>setTimeout(resolve,1000));
 }while(Date.now()<deadline);
 if(!result.login?.qrContent)throw new Error('QR_NOT_READY');
 const retry=await window.sandbook.createManagedChannel({pluginId:'suna-napcat',characterId:'aiko',requestId});
 if(retry.accountId!==first.accountId||retry.instanceId!==first.instanceId)throw new Error('IDEMPOTENCY_FAILED');
 const safe={ok:true,preload:true,accountId:first.accountId,instanceId:first.instanceId,hasQr:true,loggedIn:false,state:result.state,attempts,idempotent:true};
 document.getElementById('state').textContent='独立实例与二维码已确认，正在清理';
 await fetch('/result/'+nonce,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(safe)});
 }catch(error){await fetch('/result/'+nonce,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ok:false,error: String(error.message).match(/(?:NAPCAT_[A-Z_]+|PRELOAD_MISSING|IDEMPOTENCY_FAILED|UNEXPECTED_LOGGED_IN|QR_NOT_READY)/)?.[0]??'IPC_FAILED'})});}
})();</script>`;
try{
 server=createServer(async(req,res)=>{if(req.url==='/result/'+nonce&&req.method==='POST'){let body='';for await(const chunk of req){body+=chunk;if(body.length>8192){res.writeHead(413).end();return;}}try{rendererResult=JSON.parse(body);resolveResult(rendererResult);res.writeHead(200).end('ok');}catch{res.writeHead(400).end();}return;}if(req.url==='/'&&req.method==='GET'){res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'}).end(html);return;}res.writeHead(404).end();});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const env={...process.env,SAND_DATA_DIR:dataDir,SAND_RENDERER_URL:`http://127.0.0.1:${server.address().port}/`,SAND_PORT:'0'};
 for(const key of ['SAND_API_URL','SAND_SMOKE_REPORT','ELECTRON_RUN_AS_NODE'])delete env[key];
 const executable=createRequire(import.meta.url)('electron');
 electron=spawn(executable,[root],{cwd:root,env,stdio:['ignore','ignore','ignore']});
 exitPromise=new Promise((resolve,reject)=>{electron.once('error',reject);electron.once('exit',(code,signal)=>resolve({code,signal}));});
 const result=await Promise.race([resultPromise,exitPromise.then(()=>{throw new Error('ELECTRON_EXITED_EARLY');}),sleep(240000).then(()=>{throw new Error('IPC_TIMEOUT');})]);
 if(!result.ok)throw new Error(result.error??'IPC_FAILED');
 report.checks.push('real product Electron preload exposes trusted createManagedChannel','native IPC creates independent instance with unscanned QR','same requestId reuses instance and account');
 report.result=result;
 const records=JSON.parse(await readFile(path.join(dataDir,'napcat-managed/instances.json'),'utf8')).instances;
 if(records.length!==1||records[0].id!==result.instanceId)throw new Error('INSTANCE_COUNT_MISMATCH');instancePid=records[0].process?.pid;if(!instancePid||originalPids.includes(instancePid))throw new Error('INSTANCE_PID_INVALID');
 const channels=JSON.parse(await readFile(path.join(dataDir,'channels/accounts.json'),'utf8'));
 report.channelDefaults=channels.accounts.map(row=>({autoConnect:row.autoConnect,autoReply:row.config.autoReply,receiveEvents:row.config.receiveEvents,administratorConfigured:!!row.administratorUid}));
 if(report.channelDefaults.length!==1||report.channelDefaults.some(row=>row.autoConnect||row.autoReply||row.receiveEvents||row.administratorConfigured))throw new Error('UNSAFE_CHANNEL_DEFAULTS');
 report.checks.push('new account does not connect, receive, reply, or configure an administrator');
 electron.kill('SIGTERM');const exit=await Promise.race([exitPromise,sleep(20000).then(()=>{throw new Error('SHUTDOWN_TIMEOUT');})]);finished=true;report.exit=exit;
 const stopped=JSON.parse(await readFile(path.join(dataDir,'napcat-managed/instances.json'),'utf8')).instances[0];
 report.createdProcessStopped=stopped.status==='stopped'&&!await identity(instancePid);if(!report.createdProcessStopped)throw new Error('INSTANCE_NOT_STOPPED');report.checks.push('product shutdown stops its own new QQ process');
 const after=await Promise.all(originalPids.map(identity));report.originalProcessesUnchanged=after.every((value,index)=>value===original[index]);if(!report.originalProcessesUnchanged)throw new Error('ORIGINAL_PROCESS_CHANGED');
 report.originalIdentityDigests=original.map(value=>createHash('sha256').update(value).digest('hex'));report.checks.push('original QQ process identities and start times unchanged');report.passed=true;
}catch(error){report.error=/^[A-Z_]+$/.test(error.message)?error.message:'SMOKE_FAILED';process.exitCode=1;}
finally{
 if(electron&&!finished&&electron.exitCode===null){electron.kill('SIGTERM');await Promise.race([exitPromise,sleep(20000)]).catch(()=>{});}
 if(server)await new Promise(resolve=>server.close(resolve));
 try{const cleanup=await createNapcatManaged({dataDir,runtimeDir:path.join(root,'runtime/napcat')});await cleanup.close();}catch{report.cleanupError='MANAGED_CLEANUP_FAILED';report.passed=false;process.exitCode=1;}
 report.originalProcessesUnchanged=(await Promise.all(originalPids.map(identity))).every((value,index)=>value===original[index]);
 // The isolated profile can contain a transient QR/token. Delete it entirely;
 // the durable report carries only booleans, IDs and process identity hashes.
 await rm(temporary,{recursive:true,force:true});await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2));
 console.log(JSON.stringify({passed:report.passed,error:report.error,checks:report.checks,originalProcessesUnchanged:report.originalProcessesUnchanged,report:reportPath}));
}
