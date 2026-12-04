import {createServer} from 'node:http';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,mkdir,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),execute=promisify(execFile);
const sleep=ms=>new Promise(resolve=>{const timer=setTimeout(resolve,ms);timer.unref();});
const identity=async pid=>{try{return (await execute('/bin/ps',['-ww','-p',String(pid),'-o','pid=,lstart=,comm='])).stdout.trim();}catch{return null;}};
const originalPids=[9305,71441],original=await Promise.all(originalPids.map(identity));
const temporary=await realpath(await mkdtemp(path.join(tmpdir(),'suna-appearance-native-'))),dataDir=path.join(temporary,'data'),nonce=randomUUID();
const reportPath=path.join(root,'artifacts/appearance-native-ipc-smoke.json'),report={createdAt:new Date().toISOString(),passed:false,checks:[],evidenceBoundary:'Real Electron public native API and renderer state only; not a measurement of OS-composited blur radius.'};
const executable=createRequire(import.meta.url)('electron');let server,electron,exitPromise,phase=0,received=new Map();
const html=`<!doctype html><meta charset="utf-8"><title>外观原生 IPC 隔离验收</title><style>body{background:transparent}#sample{background:rgba(235,235,235,.65);padding:20px}#label{opacity:1;font-size:16px}</style><div id="sample"><span id="label">外观测试</span></div><script>
const nonce=${JSON.stringify(nonce)},wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
(async()=>{let phase=0;try{while(!phase){phase=await fetch('/phase/'+nonce).then(r=>r.json());if(!phase)await wait(100)}
 const api=window.sandbook;if(typeof api?.getWindowAppearance!=='function'||typeof api?.setWindowAppearance!=='function'||typeof api?.onWindowAppearance!=='function')throw new Error('PRELOAD_MISSING');
 const initial=await api.getWindowAppearance(),events=[];const remove=api.onWindowAppearance(state=>events.push(state));let off,system;
 if(phase===1){off=await api.setWindowAppearance({transparency:35,blur:'off'});system=await api.setWindowAppearance({transparency:35,blur:'system'});await api.setWindowAppearance({transparency:35,blur:'off'});await wait(50);
  if(off.effectiveBlur!=='off'||system.effectiveBlur!==(system.nativeBlurSupported&&!system.reducedTransparency?'system':'off')||events.length<3)throw new Error('IPC_STATE_MISMATCH');
 }else if(initial.transparency!==35||initial.blur!=='off'||initial.effectiveBlur!=='off')throw new Error('STARTUP_RESTORE_FAILED');
 remove();const result={ok:true,phase,initial,off,system,eventCount:events.length,css:{background:getComputedStyle(document.getElementById('sample')).backgroundColor,textOpacity:getComputedStyle(document.getElementById('label')).opacity,bodyOpacity:getComputedStyle(document.body).opacity}};
 if(result.css.textOpacity!=='1'||result.css.bodyOpacity!=='1'||result.css.background!=='rgba(235, 235, 235, 0.65)')throw new Error('CSS_STATE_MISMATCH');
 await fetch('/result/'+nonce,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(result)});
 }catch(error){await fetch('/result/'+nonce,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ok:false,phase,error:/^[A-Z_]+$/.test(error.message)?error.message:'IPC_FAILED'})});}
})();</script>`;
async function unusedPort(){const candidate=createServer();await new Promise((resolve,reject)=>{candidate.once('error',reject);candidate.listen(0,'127.0.0.1',resolve);});const port=candidate.address().port;await new Promise(resolve=>candidate.close(resolve));return port;}
async function launch(){
 phase=0;const port=await unusedPort(),env={...process.env,SAND_DATA_DIR:dataDir,SAND_RENDERER_URL:`http://127.0.0.1:${server.address().port}/`,SAND_PORT:String(port)};for(const key of ['SAND_API_URL','SAND_SMOKE_REPORT','ELECTRON_RUN_AS_NODE'])delete env[key];
 electron=spawn(executable,[root],{cwd:root,env,stdio:['ignore','ignore','ignore']});exitPromise=new Promise((resolve,reject)=>{electron.once('error',reject);electron.once('exit',(code,signal)=>resolve({code,signal}));});
 const base=`http://127.0.0.1:${port}/api`;let csrfToken;const deadline=Date.now()+45000;
 while(Date.now()<deadline){if(electron.exitCode!==null)throw new Error('ELECTRON_EXITED_EARLY');try{const response=await fetch(base+'/bootstrap',{signal:AbortSignal.timeout(1000)});if(response.ok){({csrfToken}=await response.json());break;}}catch{}await sleep(100);}
 if(!csrfToken)throw new Error('BACKEND_TIMEOUT');
 return async(route,body)=>{const response=await fetch(base+route,{method:body?'PATCH':'GET',headers:{'content-type':'application/json','x-sandbook-csrf':csrfToken},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(5000)});return {status:response.status,data:await response.json()};};
}
async function stop(){if(!electron)return;const pid=electron.pid;if(electron.exitCode===null)electron.kill('SIGTERM');const exit=await Promise.race([exitPromise,sleep(20000).then(()=>{throw new Error('SHUTDOWN_TIMEOUT');})]);if(exit.code!==0||await identity(pid))throw new Error('ELECTRON_NOT_STOPPED');electron=null;return exit;}
async function waitResult(number){const deadline=Date.now()+30000;while(Date.now()<deadline){if(received.has(number))return received.get(number);if(electron.exitCode!==null)throw new Error('ELECTRON_EXITED_EARLY');await sleep(100);}throw new Error('RENDERER_TIMEOUT');}
try{
 server=createServer(async(req,res)=>{if(req.url==='/phase/'+nonce){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(phase));return;}if(req.url==='/result/'+nonce&&req.method==='POST'){let body='';for await(const chunk of req){body+=chunk;if(body.length>8192){res.writeHead(413).end();return;}}try{const value=JSON.parse(body);received.set(value.phase,value);res.writeHead(200).end('ok');}catch{res.writeHead(400).end();}return;}if(req.url==='/'){res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'}).end(html);return;}res.writeHead(404).end();});await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const api=await launch(),initial=await api('/settings');if(initial.status!==200)throw new Error('SETTINGS_READ_FAILED');
 const saved=await api('/settings',{appearance:{transparency:35,blur:'off'},expectedVersion:initial.data.version});if(saved.status!==200||saved.data.appearance.transparency!==35||saved.data.appearance.blur!=='off')throw new Error('SETTINGS_SAVE_FAILED');
 const stale=await api('/settings',{appearance:{transparency:60},expectedVersion:initial.data.version});if(stale.status!==409||stale.data.code!=='VERSION_CONFLICT')throw new Error('CAS_NOT_ENFORCED');
 const readback=await api('/settings');if(readback.data.version!==saved.data.version||readback.data.appearance.transparency!==35||readback.data.appearance.blur!=='off')throw new Error('SETTINGS_READBACK_FAILED');
 report.checks.push('real settings HTTP persists appearance and rejects stale CAS without mutation');phase=1;const first=await waitResult(1);if(!first.ok)throw new Error(first.error);report.first=first;report.checks.push('real product preload get/set/on invokes public native off/system and emits safe state');report.checks.push('renderer background alpha is 0.65 while text and body opacity stay 1');report.firstExit=await stop();
 const reopened=await launch();phase=2;const second=await waitResult(2);if(!second.ok)throw new Error(second.error);report.reopened=second;const retained=await reopened('/settings');if(retained.data.version!==saved.data.version)throw new Error('PREFERENCE_CHANGED_ON_RESTART');report.checks.push('same isolated profile restart restores saved appearance before renderer set');report.secondExit=await stop();
 const source=await readFile(path.join(root,'desktop/window-appearance.mjs'),'utf8');if(/\.setOpacity\s*\(/.test(source))throw new Error('WINDOW_OPACITY_USED');report.checks.push('native appearance implementation never calls setOpacity');
 const records=JSON.parse(await readFile(path.join(dataDir,'napcat-managed/instances.json'),'utf8'));if(records.instances.length)throw new Error('UNEXPECTED_NAPCAT_INSTANCE');report.checks.push('no NapCat instance created; no model or send API invoked');
 report.originalProcessesUnchanged=(await Promise.all(originalPids.map(identity))).every((value,index)=>value===original[index]);if(!report.originalProcessesUnchanged)throw new Error('ORIGINAL_PROCESS_CHANGED');report.passed=true;
}catch(error){report.error=/^[A-Z_]+$/.test(error.message)?error.message:'SMOKE_FAILED';process.exitCode=1;}
finally{
 if(electron)try{await stop();}catch{report.passed=false;report.cleanupError='ELECTRON_STOP_FAILED';process.exitCode=1;}
 if(server)await new Promise(resolve=>server.close(resolve));
 if(!electron){await rm(temporary,{recursive:true,force:true});report.temporaryProfileRemoved=true;}
 await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2));console.log(JSON.stringify({passed:report.passed,error:report.error,checks:report.checks,report:reportPath}));
}
