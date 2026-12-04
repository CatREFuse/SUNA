// Real explicitly versioned ZIP backend -> selected current bundle, using isolated data.
// Test content is created only through each version's own HTTP API. No UI runs.
import assert from 'node:assert/strict';
import {fork,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {mkdtemp,readFile,writeFile,mkdir,rm,realpath,cp} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
if(process.argv.length<7)throw Error('Usage: node scripts/upgrade-packaged-data-smoke.mjs old.zip current.app expectedOldVersion expectedNewVersion expectedOldArchiveSha256');
const expectedOld=process.argv[4],expectedNew=process.argv[5],expectedOldSha=process.argv[6];if(![expectedOld,expectedNew].every(value=>/^\d+\.\d+\.\d+$/.test(value))||! /^[a-f0-9]{64}$/.test(expectedOldSha))throw Error('Explicit versions and old release SHA-256 are required');
const oldArchive=await realpath(process.argv[2]),appPath=await realpath(process.argv[3]),execute=promisify(execFile);
// The old CLI compares import.meta.url to argv literally; macOS /var is a
// symlink to /private/var, so pass canonical paths to that untouched old entry.
const work=await realpath(await mkdtemp(path.join(os.tmpdir(),'sandbook-real-upgrade-')));let dataDir=path.join(work,'shared-data');
const resources=path.join(appPath,'Contents/Resources'),currentBackend=path.join(resources,'backend'),runtimeDir=path.join(resources,'dsh'),currentPlugin=path.join(resources,'plugins/suna-dsh'),nodePath=path.join(runtimeDir,'bin/node');
const oldRoot=path.join(work,'old'),oldBackend=path.join(oldRoot,'backend'),oldPlugin=path.join(oldRoot,'plugins/suna-dsh');
const reportPath=path.join(root,`artifacts/upgrade-${expectedOld}-to-${expectedNew}.json`),checks=[],requests=[];
let child,exitPromise,ready,headers,tail='',runtimePid,failed,stage='old',provenance,before,after,character,conversation,oldSchema,newSchema;
const pass=(name,detail={})=>{checks.push({name,passed:true,...detail});console.log('PASS '+name);};
const json=async file=>JSON.parse(await readFile(file,'utf8'));
const currentPackage=await json(path.join(currentBackend,'package.json'));assert.equal(currentPackage.version,expectedNew);
const currentBridge=await json(path.join(currentPlugin,'package.json'));assert.equal(currentBridge.version,expectedNew);
const appAsarSha256=createHash('sha256').update(await readFile(path.join(resources,'app.asar'))).digest('hex');
const extract=String.raw`
import sys,json,hashlib,plistlib,stat
from pathlib import Path,PurePosixPath
from zipfile import ZipFile
archive,dest,runtime=map(Path,sys.argv[1:4]);expected_version=sys.argv[4]
def digest(stream):
 h=hashlib.sha256()
 while block:=stream.read(1024*1024):h.update(block)
 return h.hexdigest()
with archive.open('rb') as f: archive_hash=digest(f)
count=0;size=0
with ZipFile(archive) as z:
 names=z.namelist()
 manifest_name=next(n for n in names if n.endswith('/Resources/dsh/manifest.json'))
 manifest=json.loads(z.read(manifest_name))
 current=json.loads((runtime/'manifest.json').read_text())
 assert manifest==current,'Official runtime manifests differ'
 node_name=next(n for n in names if n.endswith('/Resources/dsh/bin/node'))
 with z.open(node_name) as f: old_node=digest(f)
 with (runtime/'bin/node').open('rb') as f: new_node=digest(f)
 assert old_node==new_node,'Node binary differs'
 with (runtime/'node_modules/@deepseek-ai/dsh/lib/bin.js').open('rb') as f: cli_hash=digest(f)
 assert cli_hash==manifest['cliSha256'],'DSH CLI hash differs'
 info=plistlib.loads(z.read(next(n for n in names if n.endswith('.app/Contents/Info.plist') and len(PurePosixPath(n).parts)==3)))
 assert info['CFBundleShortVersionString']==expected_version
 for entry in z.infolist():
  name=entry.filename
  marker='/Contents/Resources/'
  if marker not in name:continue
  rel=name.split(marker,1)[1]
  if not (rel.startswith('backend/') or rel.startswith('plugins/suna-dsh/')):continue
  if rel.startswith('backend/dist/'):continue
  parts=PurePosixPath(rel).parts
  assert '..' not in parts and not rel.startswith('/')
  assert not stat.S_ISLNK(entry.external_attr>>16),'Unexpected source symlink'
  if entry.is_dir():continue
  target=dest.joinpath(*parts);target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(z.read(entry));count+=1;size+=entry.file_size
 print(json.dumps({'archiveSha256':archive_hash,'oldAppVersion':info['CFBundleShortVersionString'],'oldBridgeVersion':json.loads((dest/'plugins/suna-dsh/package.json').read_text())['version'],'runtimeVersion':manifest['version'],'nodeVersion':manifest['nodeVersion'],'runtimeManifestIdentical':True,'nodeBinarySha256':old_node,'dshCliSha256':cli_hash,'extractedFiles':count,'extractedBytes':size,'excluded':'Electron/frameworks/dist and complete duplicated DSH runtime'}))
`;
const fixture=http.createServer(async(req,res)=>{try{
  const chunks=[];for await(const part of req)chunks.push(part);const body=JSON.parse(Buffer.concat(chunks).toString());requests.push({stage,body});
  const names=body.tools?.map(tool=>tool.function.name)??[];res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:'upgrade-'+requests.length,object:'chat.completion.chunk',created:1,model:'upgrade-fixture',choices:[{index:0,delta,finish_reason}]})}\n\n`);
  if(!names.length||body.messages.at(-1)?.role==='tool'){frame({role:'assistant',content:!names.length?'Upgrade QA':'private completion'});frame({},'stop');}
  else{const tool=body.tools.find(tool=>tool.function.name==='send_message');assert(tool);const parameter=tool.function.parameters.properties.content?'content':'text';const content=stage==='old'?'旧版本真实 DSH 消息':'升级后真实 DSH 消息';frame({role:'assistant',tool_calls:[{index:0,id:'send-'+requests.length,type:'function',function:{name:'send_message',arguments:JSON.stringify({[parameter]:parameter==='content'?`<dialog>${content}</dialog>`:content})}}]});frame({},'tool_calls');}res.end('data: [DONE]\n\n');
}catch(error){if(!res.headersSent)res.writeHead(500);res.end(JSON.stringify({error:{message:error.message}}));}});
async function call(route,body){const response=await fetch(ready.url+'/api'+route,{method:body===undefined?'GET':'POST',headers:{...headers,'content-type':'application/json'},signal:AbortSignal.timeout(90000),...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();assert(response.ok,route+': '+JSON.stringify(value));return value;}
async function start(backend,plugin){
  ready=undefined;tail='';headers={};runtimePid=undefined;
  child=fork(path.join(backend,'src/server.mjs'),[],{execPath:nodePath,execArgv:[],cwd:backend,env:{PATH:path.join(runtimeDir,'bin')+path.delimiter+(process.env.PATH??''),HOME:process.env.HOME??'',LANG:'zh_CN.UTF-8',TMPDIR:os.tmpdir(),NODE_ENV:'production',SAND_DATA_DIR:dataDir,SAND_RUNTIME_DIR:runtimeDir,SAND_PLUGIN_DIR:plugin,SAND_UI_DIR:path.join(backend,'dist'),SAND_PORT:'0',SAND_PROJECT_ROOT:backend},stdio:['ignore','pipe','pipe','ipc']});
  const current=child;exitPromise=new Promise(resolve=>current.once('exit',(code,signal)=>resolve({code,signal})));for(const stream of [current.stdout,current.stderr])stream.on('data',chunk=>tail=(tail+chunk.toString()).slice(-3000));
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Backend ready timeout: '+tail)),30000);current.once('error',error=>{clearTimeout(timer);reject(error);});current.once('exit',code=>{clearTimeout(timer);if(!ready)reject(Error('Backend exited '+code+': '+tail));});current.on('message',message=>{if(message?.type==='ready'){clearTimeout(timer);ready=message;headers=message.nativeHeaders;resolve();}});});
}
async function stop(){if(!child||child.exitCode!==null)return;const current=child;if(current.connected)current.send({type:'shutdown'},()=>{});else current.kill('SIGTERM');const timer=setTimeout(()=>current.kill('SIGTERM'),12000),force=setTimeout(()=>current.kill('SIGKILL'),16000);const result=await exitPromise;clearTimeout(timer);clearTimeout(force);child=undefined;assert.equal(result.code,0,JSON.stringify(result));if(runtimePid){const deadline=Date.now()+4000;let alive=true;while(Date.now()<deadline){try{process.kill(runtimePid,0);}catch(error){if(error.code==='ESRCH'){alive=false;break;}throw error;}await new Promise(resolve=>setTimeout(resolve,40));}assert.equal(alive,false,'Owned DSH remained alive');}}
function schema(){const db=new DatabaseSync(path.join(dataDir,'book/book.sqlite'),{readOnly:true});try{return {userVersion:db.prepare('PRAGMA user_version').get().user_version,tables:db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row=>row.name)};}finally{db.close();}}
function prompt(snapshot,name,characterId){return snapshot.prompts.find(entry=>entry.scope==='runtime'&&entry.name===name&&(entry.characterId??undefined)===characterId);}
function preservation(snapshot){
  const person=snapshot.characters.find(person=>person.id===character.id),conv=snapshot.conversations.find(conv=>conv.id===conversation.id);assert.equal(person.name,character.name);assert.equal(person.persona,character.persona);assert.equal(conv.title,conversation.title);assert.deepEqual(conv.participantIds,[character.id]);
  for(const field of ['theme','petEnabled','groupScheduler','ownerBindings'])assert.deepEqual(snapshot.settings[field],before.settings[field]);
  for(const [name,id] of [['system',undefined],['dev',undefined],['system',character.id]]){const old=prompt(before,name,id),value=prompt(snapshot,name,id);assert(value);for(const key of ['content','draft','revision','version'])assert.deepEqual(value[key],old[key],`preserve ${name}/${id??'*'} ${key}`);}
  for(const message of before.messages){const kept=snapshot.messages.find(row=>row.id===message.id);assert(kept);assert.deepEqual(kept,message);}
}
try{
  provenance=JSON.parse((await execute('python3',['-c',extract,oldArchive,oldRoot,runtimeDir,expectedOld],{maxBuffer:1024*1024})).stdout);assert.equal(provenance.archiveSha256,expectedOldSha);assert.equal(provenance.oldAppVersion,expectedOld);pass('old source extracted from verified real '+expectedOld+' ZIP; identical official runtime reused',provenance);
  await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));const modelUrl=`http://127.0.0.1:${fixture.address().port}/v1`;
  await start(oldBackend,oldPlugin);assert.equal((await call('/bootstrap')).version,expectedOld);assert.equal((await call('/snapshot')).messages.length,0);
  character=await call('/characters',{name:'升级保留角色',persona:`旧 ${expectedOld} 用户自己的角色设定。`,color:'#736b99'});conversation=await call('/conversations',{title:'升级保留对话',participantIds:[character.id],kind:'direct'});
  await call('/settings',{theme:'dark',petEnabled:true,groupScheduler:{enabled:false,idleMs:2345},ownerBindings:[{channel:'desktop',accountId:'upgrade-local-owner'}],toneEnabled:false,background:{enabled:false}});
  const initial=await call('/snapshot');
  await call('/prompts/publish',{scope:'runtime',name:'system',content:'USER_PUBLISHED_OLD {{character_name}} 使用 send_message 回复。',expectedRevision:prompt(initial,'system').revision,expectedVersion:prompt(initial,'system').version});
  await call('/prompts/draft',{scope:'runtime',name:'system',content:'USER_UNPUBLISHED_SYSTEM_DRAFT_OLD {{character_name}}'});
  await call('/prompts/draft',{scope:'runtime',name:'dev',content:'USER_UNPUBLISHED_DEV_DRAFT_OLD'});
  await call('/prompts/publish',{scope:'runtime',name:'system',characterId:character.id,content:'USER_CHARACTER_PROMPT_OLD {{character_name}} 使用 send_message 回复。'});
  const screenDefault=initial.prompts.find(entry=>entry.scope==='tool'&&entry.name==='screenshot'&&!entry.characterId);
  if(screenDefault)await call('/prompts/publish',{scope:'tool',name:'screenshot',characterId:character.id,content:screenDefault.content,metadata:{...screenDefault.metadata,enabled:false}});
  await call('/runtime/model',{provider:'suna-upgrade-fixture',model:'upgrade-fixture',baseURL:modelUrl,apiKey:'local-upgrade-fixture-not-a-secret'});
  const oldRun=await call(`/conversations/${conversation.id}/messages`,{text:`旧 ${expectedOld} 创建的真实会话输入`,requestId:'old-message'});assert.equal(oldRun.runs[0].status,'completed');before=await call('/snapshot');assert(before.messages.some(message=>message.text==='旧版本真实 DSH 消息'));const oldRuntime=await call('/runtime/status');assert.equal(oldRuntime.pluginVersion,provenance.oldBridgeVersion);runtimePid=oldRuntime.pid;pass('old backend APIs create real user characters, conversation, messages, prompt revisions, drafts and configuration');
  await stop();oldSchema=schema();pass('old backend and owned DSH shut down before migration',{oldSchema});
  if(expectedOld!=='0.1.0'){
    const mainData=dataDir,disabledData=path.join(work,'explicitly-disabled-data');await cp(mainData,disabledData,{recursive:true,verbatimSymlinks:true});dataDir=disabledData;
    await start(oldBackend,oldPlugin);const oldSnapshot=await call('/snapshot'),screen=oldSnapshot.prompts.find(entry=>entry.scope==='tool'&&entry.name==='screenshot'&&!entry.characterId);assert(screen);assert.equal(screen.metadata.enabled,false);
    await call('/prompts/publish',{scope:'tool',name:'screenshot',content:screen.content,metadata:{...screen.metadata,enabled:false},expectedRevision:screen.revision,expectedVersion:screen.version});
    const explicitlyDisabled=(await call('/snapshot')).prompts.find(entry=>entry.id===screen.id);assert(explicitlyDisabled.revision>screen.revision);await stop();
    await start(currentBackend,currentPlugin);const preserved=(await call('/snapshot')).prompts.find(entry=>entry.id===screen.id);for(const key of ['content','draft','revision','version','metadata','draftMetadata'])assert.deepEqual(preserved[key],explicitlyDisabled[key],key);assert.equal(preserved.metadata.enabled,false);await stop();dataDir=mainData;
    pass('an explicit global screenshot disable published by the real old backend remains disabled after upgrade');
  }
  stage='new';await start(currentBackend,currentPlugin);assert.equal((await call('/bootstrap')).version,expectedNew);after=await call('/snapshot');preservation(after);pass('current packaged backend preserves old user data, published overrides and unpublished drafts');
  const config=await json(path.join(currentBackend,'src/core/config/r601.json'));assert.equal(config.source.revision,601);
  const untouched=prompt(before,'user_input'),migrated=prompt(after,'user_input'),expected=config.entries.find(entry=>entry.scope==='runtime'&&entry.name==='user_input');
  if(expectedOld==='0.1.0'){assert.notEqual(untouched.content,expected.content);assert.equal(migrated.content,expected.content);assert.equal(migrated.revision,untouched.revision+1);pass('untouched legacy default migrates to r601');}
  else{for(const key of ['content','draft','revision','version'])assert.deepEqual(migrated[key],untouched[key]);pass('existing r601 user-input default is preserved without redundant republishing');
    const oldScreen=before.prompts.find(entry=>entry.scope==='tool'&&entry.name==='screenshot'&&!entry.characterId),newScreen=after.prompts.find(entry=>entry.id===oldScreen.id),override=after.prompts.find(entry=>entry.scope==='tool'&&entry.name==='screenshot'&&entry.characterId===character.id),oldOverride=before.prompts.find(entry=>entry.id===override.id);
    assert.equal(oldScreen.metadata.enabled,false);assert.equal(oldScreen.revision,1);assert.equal(newScreen.metadata.enabled,true);assert.equal(newScreen.revision,oldScreen.revision+1);assert.equal(override.metadata.enabled,false);for(const key of ['content','draft','revision','version','metadata','draftMetadata'])assert.deepEqual(override[key],oldOverride[key]);
    pass('untouched screenshot default migrates once while explicitly disabled character override remains unchanged');
  }
  assert(after.prompts.some(entry=>entry.scope==='tool'&&entry.name==='recall_memory'));const exported=await call('/prompts/export');assert.equal(exported.source.revision,601);const model=await call('/runtime/model');assert.equal(model.provider,'suna-upgrade-fixture');assert.equal(model.model,'upgrade-fixture');assert.equal(model.baseURL,modelUrl);assert.equal(model.hasApiKey,true);assert.equal(model.apiKey,undefined);pass('new r601 entries and metadata are available; user model configuration remains');
  await call('/settings',{toneEnabled:false,background:{enabled:false}});
  const newRun=await call(`/conversations/${conversation.id}/messages`,{text:'升级后继续同一会话',requestId:'new-message'});assert.equal(newRun.runs[0].status,'completed');const upgraded=await call('/snapshot');assert(upgraded.messages.some(message=>message.text==='升级后真实 DSH 消息'));assert(upgraded.messageTasks.some(task=>task.status==='completed'));const newRuntime=await call('/runtime/status');assert.equal(newRuntime.pluginVersion,currentBridge.version);runtimePid=newRuntime.pid;const continued=requests.findLast(request=>request.stage==='new'&&request.body.tools?.some(tool=>tool.function.name==='send_message'));assert(continued.body.messages.some(message=>message.role==='user'&&JSON.stringify(message.content).includes(`旧 ${expectedOld} 创建的真实会话输入`)));pass('upgraded bridge '+currentBridge.version+' resumes old official DSH context and writes a new durable outbox message');
  await stop();newSchema=schema();assert(newSchema.tables.includes('worker_commits'));for(const table of oldSchema.tables)assert(newSchema.tables.includes(table));if(expectedOld==='0.1.0')assert(!oldSchema.tables.includes('worker_commits'));pass('current SQLite schema opens the genuine old database and preserves existing tables',{oldSchema,newSchema});
  await start(currentBackend,currentPlugin);const restarted=await call('/snapshot');preservation(restarted);assert.equal(restarted.messages.length,upgraded.messages.length);assert.equal(prompt(restarted,'user_input').revision,migrated.revision);await stop();pass('migration is restart-safe and does not repeatedly republish defaults');
}catch(error){failed=error.stderr?new Error(error.stderr.trim()):error;console.error(failed.message);}finally{
  try{await stop();}catch(error){failed??=error;}
  fixture.closeAllConnections();if(fixture.listening)await new Promise(resolve=>fixture.close(resolve));
  await rm(work,{recursive:true,force:true});await mkdir(path.dirname(reportPath),{recursive:true});
  await writeFile(reportPath,JSON.stringify({createdAt:new Date().toISOString(),fromVersion:expectedOld,toVersion:currentPackage.version,oldArchive,currentAppPath:appPath,currentAppAsarSha256:appAsarSha256,packagedBackend:true,nativeAppWindowTested:false,realOldBackend:true,provenance,checks,passed:!failed,modelRequests:requests.length,oldModelRequests:requests.filter(request=>request.stage==='old').length,newModelRequests:requests.filter(request=>request.stage==='new').length,temporaryDataRemoved:true,evidence:`Actual ${expectedOld} ZIP backend writes via its HTTP API, shuts down; packaged ${expectedNew} backend opens the same isolated SQLite/profile. Original bridge ${provenance?.oldBridgeVersion} then current ${currentBridge.version}; identical official DSH runtime reused. No normal user data, app windows or external accounts.`,...(failed?{error:failed.message}:{})},null,2));
}
if(failed)process.exitCode=1;else console.log('PASS real packaged-data upgrade ('+checks.length+' checks)');
