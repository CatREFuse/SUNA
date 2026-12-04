// Protocol-only QA of an explicitly selected macOS application bundle.
// No Electron window, UI input, browser evaluation or normal user profile is used.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {fork,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {mkdtemp,mkdir,readFile,writeFile,stat,rm,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
if(!process.argv[2]||!process.argv[3])throw new Error('Usage: node scripts/packaged-runtime-smoke.mjs /absolute/path/沙之书.app expectedVersion [expectedBridgeVersion]');
const appPath=await realpath(process.argv[2]),expectedVersion=process.argv[3],expectedBridgeVersion=process.argv[4]??expectedVersion;
if(!/^\d+\.\d+\.\d+$/.test(expectedVersion)||!/^\d+\.\d+\.\d+$/.test(expectedBridgeVersion))throw Error('Explicit SemVer versions are required');
const resources=path.join(appPath,'Contents/Resources'),backendRoot=path.join(resources,'backend'),runtimeDir=path.join(resources,'dsh'),pluginDir=path.join(resources,'plugins/suna-dsh'),nodePath=path.join(runtimeDir,'bin/node');
const reportPath=path.join(root,'artifacts',`packaged-runtime-${expectedVersion}.json`),checks=[],requests=[];
const execute=promisify(execFile),json=async file=>JSON.parse(await readFile(file,'utf8'));
await stat(path.join(appPath,'Contents/MacOS/Sandbook'));
const packageMetadata=await json(path.join(backendRoot,'package.json'));
const plistVersion=(await execute('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw','-o','-',path.join(appPath,'Contents/Info.plist')])).stdout.trim();
assert.equal(packageMetadata.version,expectedVersion);assert.equal(plistVersion,expectedVersion);
const appAsarSha256=createHash('sha256').update(await readFile(path.join(resources,'app.asar'))).digest('hex');
const nodeVersion=(await execute(nodePath,['--version'])).stdout.trim();
const runtimeManifest=await json(path.join(runtimeDir,'manifest.json')),bridgePackage=await json(path.join(pluginDir,'package.json'));
assert.equal(bridgePackage.version,expectedBridgeVersion);
const visibleText=`来自 ${expectedVersion} 包内真实 DSH 的协议验收消息。`;
const dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-package-'+expectedVersion+'-'));
let child,ready,headers={},tail='',exitPromise,runtimePid,failed,modelUrl;
const pass=(name,details={})=>{checks.push({name,passed:true,...details});console.log('PASS '+name);};
const deadlineSignal=()=>AbortSignal.timeout(90000);
const fixture=http.createServer(async(req,res)=>{
  try{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);const names=body.tools?.map(tool=>tool.function.name)??[];
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:'packaged-'+requests.length,object:'chat.completion.chunk',created:1,model:'packaged-fixture',choices:[{index:0,delta,finish_reason}]})}\n\n`);
    if(!names.length||body.messages.at(-1)?.role==='tool'){frame({role:'assistant',content:!names.length?'Package QA':'internal-only'});frame({},'stop');}
    else{assert(names.includes('send_message'));frame({role:'assistant',tool_calls:[{index:0,id:'package-send-'+requests.length,type:'function',function:{name:'send_message',arguments:JSON.stringify({content:`<dialog>${visibleText}</dialog>`})}}]});frame({},'tool_calls');}
    res.end('data: [DONE]\n\n');
  }catch(error){if(!res.headersSent)res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:error.message}}));}
});
async function call(route,body,method){const response=await fetch(ready.url+'/api'+route,{method:method??(body===undefined?'GET':'POST'),headers:{...headers,'content-type':'application/json'},signal:deadlineSignal(),...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();assert(response.ok,JSON.stringify(value));return value;}
async function start(){
  ready=undefined;headers={};tail='';
  child=fork(path.join(backendRoot,'src/server.mjs'),[],{execPath:nodePath,execArgv:[],cwd:backendRoot,env:{PATH:path.join(runtimeDir,'bin')+path.delimiter+(process.env.PATH??''),HOME:process.env.HOME??'',LANG:process.env.LANG??'zh_CN.UTF-8',TMPDIR:os.tmpdir(),NODE_ENV:'production',SAND_DATA_DIR:dataDir,SAND_RUNTIME_DIR:runtimeDir,SAND_PLUGIN_DIR:pluginDir,SAND_UI_DIR:path.join(backendRoot,'dist'),SAND_PORT:'0',SAND_PROJECT_ROOT:backendRoot},stdio:['ignore','pipe','pipe','ipc']});
  const current=child;exitPromise=new Promise(resolve=>current.once('exit',(code,signal)=>resolve({code,signal})));
  for(const stream of [current.stdout,current.stderr])stream.on('data',chunk=>{tail=(tail+chunk.toString()).slice(-3000);});
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Packaged backend ready timed out: '+tail)),30000);current.once('error',error=>{clearTimeout(timer);reject(error);});current.once('exit',code=>{clearTimeout(timer);if(!ready)reject(new Error('Packaged backend exited '+code+': '+tail));});current.on('message',message=>{if(message?.type==='ready'){clearTimeout(timer);ready=message;headers=message.nativeHeaders;assert.equal(new URL(message.url).hostname,'127.0.0.1');resolve();}});});
}
async function stop(){
  if(!child||child.exitCode!==null)return;
  const current=child;
  if(current.connected)current.send({type:'shutdown'},()=>{});else current.kill('SIGTERM');
  const timer=setTimeout(()=>current.kill('SIGTERM'),12000),force=setTimeout(()=>current.kill('SIGKILL'),16000);
  const exit=await exitPromise;clearTimeout(timer);clearTimeout(force);child=undefined;
  assert.equal(exit.code,0,'Packaged backend shutdown failed: '+JSON.stringify(exit));
  if(runtimePid){const deadline=Date.now()+4000;while(Date.now()<deadline){try{process.kill(runtimePid,0);}catch(error){if(error.code==='ESRCH')return;throw error;}await new Promise(resolve=>setTimeout(resolve,40));}throw Error('Owned DSH remained alive after backend shutdown');}
}
await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));modelUrl=`http://127.0.0.1:${fixture.address().port}/v1`;
try{
  await start();const bootstrap=await call('/bootstrap');assert.equal(bootstrap.version,expectedVersion);
  pass('packaged Node starts packaged backend; bundle and HTTP versions agree',{appVersion:bootstrap.version,nodeVersion});
  const initial=await call('/snapshot');assert.equal(initial.messages.length,0);assert.equal(initial.characters[0].name,'助手');
  const config=await json(path.join(backendRoot,'src/core/config/r601.json'));assert.equal(config.source.revision,601);assert.equal(config.entries.filter(entry=>entry.scope==='runtime').length,3);assert.equal(config.entries.filter(entry=>entry.scope==='tool').length,11);assert.equal(config.entries.filter(entry=>entry.scope==='worker').length,10);assert(initial.prompts.some(prompt=>prompt.name==='system'&&prompt.scope==='runtime'));pass('r601 fixed configuration and empty fresh profile',{revision:601});
  const channels=await call('/channels'),ids=channels.plugins.map(plugin=>plugin.id);for(const id of ['suna-napcat','suna-qq-official','suna-weixin-official'])assert(ids.includes(id));assert.equal(channels.connections.length,0);pass('three bundled channel archives are imported and listable',{pluginIds:ids,liveAccountsTested:false});
  await call('/settings',{toneEnabled:false,background:{enabled:false}});
  await call('/runtime/model',{provider:'suna-package-fixture',model:'packaged-fixture',baseURL:modelUrl,apiKey:'local-package-fixture-not-a-secret'});
  const run=await call('/conversations/welcome/messages',{text:'包内协议验收第一轮',requestId:'package-first'});assert.equal(run.runs[0].status,'completed');
  let state=await call('/snapshot');const visible=state.messages.filter(message=>message.sender.type==='character');assert.equal(visible.length,1);assert.equal(visible[0].status,'delivered');assert.equal(state.messageTasks[0].status,'completed');assert.equal(visible[0].text,visibleText);assert.equal(JSON.stringify(state).includes('local-package-fixture-not-a-secret'),false);
  const status=await call('/runtime/status');assert.equal(status.status,'running');assert.equal(status.pluginVersion,expectedBridgeVersion);runtimePid=status.pid;assert(Number.isInteger(runtimePid));pass('packaged official DSH and bridge execute send_message into persistent outbox',{runtimeVersion:status.version,bridgeVersion:status.pluginVersion});
  const gui=await call('/runtime/gui',{}),auth=await fetch(gui.url,{redirect:'manual',signal:deadlineSignal()});assert.equal(auth.status,303);const cookie=auth.headers.get('set-cookie')?.split(';')[0];assert(cookie);const clean=new URL(gui.url);clean.search='';const page=await fetch(clean,{headers:{cookie},signal:deadlineSignal()});assert.equal(page.status,200);assert.match(await page.text(),/<html/i);pass('official GUI authentication and HTML readable',{browserUIVerified:false});
  if(status.capabilities?.includes('ttm')){
    for(const file of ['ephemeral-adapter.mjs','ephemeral-native.mjs','ttm-input.mjs','client-credentials.mjs','session-ownership.mjs','retry-policy.mjs','registry-providers.mjs']){assert(bridgePackage.files.includes(file));await stat(path.join(pluginDir,file));}
    await stat(path.join(backendRoot,'src/plugins/ttuf-worker.mjs'));
    const plugins=await call('/plugins'),example=plugins.plugins.find(plugin=>plugin.id==='suna-ttuf-example');assert(example,'Bundled TTUF archive is missing');
    await call('/plugins/suna-ttuf-example/config',{config:{destination:'runtime',characterId:'aiko',conversationId:'welcome',mode:'queue',content:'PACKAGED_TTUF_MARKER',deliveryId:'packaged-'+expectedVersion}},'PATCH');
    assert.equal((await call('/plugins/suna-ttuf-example/start',{})).status,'running');
    const processList=(await execute('/bin/ps',['-axo','pid=,ppid=,command='])).stdout;
    const worker=processList.split('\n').map(line=>line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)).find(match=>match&&Number(match[2])===child.pid&&match[3].includes('ttuf-worker.mjs'));assert(worker,'Packaged TTUF child process was not observed');
    const deadline=Date.now()+15000;let sent=false;while(Date.now()<deadline){state=await call('/snapshot');if(state.messages.filter(message=>message.sender.type==='character').length===2){sent=true;break;}await new Promise(resolve=>setTimeout(resolve,40));}assert(sent,'TTUF child did not publish through DSH');
    assert(requests.some(request=>request.tools?.length&&JSON.stringify(request.messages).includes('PACKAGED_TTUF_MARKER')));
    await call('/plugins/suna-ttuf-example/stop',{});assert.equal((await call('/plugins')).plugins.find(plugin=>plugin.id===example.id).status,'stopped');
    assert.throws(()=>process.kill(Number(worker[1]),0),error=>error.code==='ESRCH');
    pass('packaged TTUF archive, dedicated child worker and SDK queue execute through real DSH/outbox',{workerPid:Number(worker[1]),workerStopped:true,pluginVersion:example.version});
  }else if(Number(expectedVersion.split('.')[0])>0||Number(expectedVersion.split('.')[1])>=3)throw Error('This package requires the TTUF bridge capability');
  const oldBackendUrl=ready.url;await stop();await assert.rejects(fetch(oldBackendUrl+'/api/bootstrap',{signal:AbortSignal.timeout(1000)}));pass('backend and owned DSH stop with IPC shutdown');runtimePid=undefined;
  await start();const restored=await call('/snapshot');assert.equal(restored.messages.length,state.messages.length);assert.equal(restored.messageTasks[0].status,'completed');
  await call('/conversations/welcome/messages',{text:'包内协议验收重启后',requestId:'package-restart'});const final=await call('/snapshot');assert.equal(final.messages.filter(message=>message.sender.type==='character').length,state.messages.filter(message=>message.sender.type==='character').length+1);const mainRequest=requests.findLast(request=>request.tools?.some(tool=>tool.function.name==='send_message'));assert(mainRequest.messages.some(message=>message.role==='user'&&JSON.stringify(message.content).includes('包内协议验收第一轮')));runtimePid=(await call('/runtime/status')).pid;pass('SQLite messages, outbox and official DSH context survive packaged backend restart');
  await stop();pass('final shutdown leaves no owned backend or DSH process');
}catch(error){failed=error;console.error(error.message);}finally{
  try{await stop();}catch(error){failed??=error;}
  fixture.closeAllConnections();await new Promise(resolve=>fixture.close(resolve));
  await rm(dataDir,{recursive:true,force:true});
  await mkdir(path.dirname(reportPath),{recursive:true});
  await writeFile(reportPath,JSON.stringify({createdAt:new Date().toISOString(),appPath,appVersion:packageMetadata.version,packagedBackend:true,nativeAppWindowTested:false,nodePath,nodeVersion,dshVersion:runtimeManifest.version,bridgeVersion:bridgePackage.version,appAsarSha256,checks,passed:!failed,modelRequests:requests.length,temporaryDataRemoved:true,realProviderAccountsTested:false,evidence:'Package-contained Node, backend, fixed config, DSH and bridge; localhost protocol fixture only. No UI automation or Electron application launch.',...(failed?{error:failed.message}:{})},null,2));
}
if(failed)process.exitCode=1;else console.log('PASS packaged backend '+packageMetadata.version+' ('+checks.length+' checks)');
