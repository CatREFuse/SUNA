import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fork} from 'node:child_process';
import {createZip,sha256} from '../src/channels/archive.mjs';
import {TtufHost} from '../src/plugins/ttuf-host.mjs';

async function fixture(t,source,options={}){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-ttuf-'));const calls=[],logs=[];
  const manifest={id:'suna-ttuf-test',name:'Test',version:'1.0.0',kind:'ttuf',runtime:'node',apiVersion:1,entry:'index.mjs',capabilities:['runtime.ttm','channel.send'],configSchema:{secret:{type:'secret',label:'密钥'},content:{type:'textarea',label:'内容',required:true}},files:{'index.mjs':sha256(Buffer.from(source))},...options.manifest};
  const zip=path.join(directory,'plugin.zip');await fs.writeFile(zip,createZip(new Map([['manifest.json',Buffer.from(JSON.stringify(manifest))],['index.mjs',Buffer.from(source)]])));
  const host=new TtufHost({pluginRoot:path.join(directory,'plugins'),sendTTM:async value=>{calls.push(value);return {status:'accepted'}},sendChannel:async value=>{calls.push(value);return {status:'accepted'}},log:(...value)=>logs.push(value),...options.host});
  await host.init();t.after(async()=>{await host.close();await fs.rm(directory,{recursive:true,force:true})});
  return {host,zip,calls,logs,directory};
}
const payload="{characterId:'role',conversationId:'conversation',deliveryId:'once',mode:'queue',content:config.content}";
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve}};
async function promptly(task){let timer;try{return await Promise.race([task,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('lifecycle operation did not settle promptly')),1000)})])}finally{clearTimeout(timer)}}
async function blockState(host,operation){
  const backup=host.stateFile+'.committed';await fs.rename(host.stateFile,backup);await fs.mkdir(host.stateFile);
  try{return await operation(await fs.readFile(backup,'utf8'))}finally{await fs.rm(host.stateFile,{recursive:true,force:true});await fs.rename(backup,host.stateFile)}
}
test('import is data only; start executes plugin-owned sends and stop disposes its timer',async t=>{
  const {host,zip,calls}=await fixture(t,`export async function activate({config,sendTTM,signal}){await sendTTM(${payload});const timer=setInterval(()=>{if(!signal.aborted)void sendTTM({...${payload},deliveryId:String(Date.now())})},30);return()=>clearInterval(timer)}`);
  assert.equal((await host.importPlugin(zip)).status,'stopped');assert.equal(calls.length,0);
  await assert.rejects(host.start('suna-ttuf-test'),/PLUGIN_CONFIG_REQUIRED/);
  await host.configure('suna-ttuf-test',{content:'test'});assert.equal((await host.start('suna-ttuf-test')).status,'running');
  assert.equal(calls[0].pluginId,'suna-ttuf-test');assert.equal(calls[0].content,'test');
  await host.stop('suna-ttuf-test');const count=calls.length;await new Promise(resolve=>setTimeout(resolve,90));assert.equal(calls.length,count);assert.equal(calls[0].signal.aborted,true);
});
test('configuration secrets are omitted from status and survive partial edits',async t=>{
  const {host,zip,directory}=await fixture(t,'export function activate(){}');await host.importPlugin(zip);
  await host.configure('suna-ttuf-test',{secret:'VERY_PRIVATE',content:'before'});const view=await host.configure('suna-ttuf-test',{content:'after'});
  assert.deepEqual(view.hasSecrets,['secret']);assert.equal(JSON.stringify(host.listPlugins()).includes('VERY_PRIVATE'),false);
  const state=JSON.parse(await fs.readFile(path.join(directory,'plugins/state.json')));assert.equal(state.plugins['suna-ttuf-test'].config.secret,'VERY_PRIVATE');assert.equal((await fs.stat(path.join(directory,'plugins/state.json'))).mode&0o777,0o600);
  await assert.rejects(host.configure('suna-ttuf-test',{owner:true}),/UNKNOWN_FIELD/);
});
test('forged authority and undeclared capability cannot reach host send handler',async t=>{
  const source=`export async function activate({config,sendTTM,sendChannel}){try{await sendTTM({...${payload},isOwner:true})}catch{}try{await sendChannel({characterId:'role',conversationId:'conversation',content:'test',deliveryId:'x'})}catch{}}`;
  const {host,zip,calls}=await fixture(t,source,{manifest:{capabilities:['runtime.ttm']}});await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});await host.start('suna-ttuf-test');assert.equal(calls.length,0);
});
test('tampered installed entry is rejected before execution',async t=>{
  const {host,zip,calls}=await fixture(t,'export function activate(){}');await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});
  await fs.appendFile(path.join(host.record('suna-ttuf-test').directory,'index.mjs'),'\n//tamper');await assert.rejects(host.start('suna-ttuf-test'),/INTEGRITY/);assert.equal(calls.length,0);
});
test('process crash is failed rather than reporting running and never exposes thrown secret',async t=>{
  const {host,zip}=await fixture(t,'export function activate({config}){throw new Error(config.secret)}');await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test',secret:'VERY_PRIVATE'});
  await assert.rejects(host.start('suna-ttuf-test'),/PLUGIN_EXECUTION_FAILED/);const view=host.listPlugins()[0];assert.equal(view.status,'failed');assert.equal(JSON.stringify(view).includes('VERY_PRIVATE'),false);
});
test('enabled state resumes after host restart; explicit stop persists disabled',async t=>{
  const {host,zip,directory}=await fixture(t,'export function activate(){}');await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});await host.start('suna-ttuf-test');await host.close();
  const next=new TtufHost({pluginRoot:path.join(directory,'plugins')});t.after(()=>next.close());await next.init();assert.equal(next.listPlugins()[0].status,'stopped');await next.resume();assert.equal(next.listPlugins()[0].status,'running');await next.stop('suna-ttuf-test');
  assert.equal(JSON.parse(await fs.readFile(path.join(directory,'plugins/state.json'))).plugins['suna-ttuf-test'].enabled,false);
});
test('spawn error settles start and close without waiting for a nonexistent exit event',async t=>{
  const {host,zip}=await fixture(t,'export function activate(){}',{host:{forkProcess:(entry,args,options)=>fork(entry,args,{...options,execPath:'/nonexistent/suna-test-node'})}});
  await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});
  await assert.rejects(host.start('suna-ttuf-test'),/PLUGIN_PROCESS_FAILED/);await host.close();
});
test('stop interrupts a plugin that never completes activation',async t=>{
  const {host,zip}=await fixture(t,'export async function activate(){await new Promise(()=>{})}');await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});
  const starting=host.start('suna-ttuf-test');const failed=assert.rejects(starting,/PLUGIN_STOPPED/);
  for(let i=0;i<100&&!host.record('suna-ttuf-test').process;i++)await new Promise(resolve=>setTimeout(resolve,5));
  const stopped=await host.stop('suna-ttuf-test');await failed;assert.equal(stopped.status,'stopped');
});

test('same-turn stop cancels queued starts before any fork and a later explicit start remains usable',async t=>{
  let forks=0;const {host,zip}=await fixture(t,'export function activate(){}',{host:{forkProcess:(...args)=>{forks++;return fork(...args)}}});
  await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});
  const first=host.start('suna-ttuf-test'),firstRejected=assert.rejects(first,/PLUGIN_STOPPED/),second=host.start('suna-ttuf-test'),secondRejected=assert.rejects(second,/PLUGIN_STOPPED/);
  const stopping=host.stop('suna-ttuf-test');await promptly(Promise.all([firstRejected,secondRejected,stopping]));assert.equal(forks,0);assert.equal(host.record('suna-ttuf-test').enabled,false);
  assert.equal((await host.start('suna-ttuf-test')).status,'running');assert.equal(forks,1);
});

test('stop interrupts verification without waiting for its late result, then a new start works',async t=>{
  let forks=0;const {host,zip}=await fixture(t,'export function activate(){}',{host:{forkProcess:(...args)=>{forks++;return fork(...args)}}});await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});
  const entered=deferred(),verification=deferred(),verify=host.verify.bind(host);let delay=true;
  host.verify=async(...args)=>{if(delay){delay=false;entered.resolve();await verification.promise}return verify(...args)};
  const firstRejected=assert.rejects(host.start('suna-ttuf-test'),/PLUGIN_STOPPED/);await entered.promise;
  await promptly(host.stop('suna-ttuf-test'));await firstRejected;assert.equal(forks,0);
  verification.resolve();await new Promise(setImmediate);assert.equal((await host.start('suna-ttuf-test')).status,'running');assert.equal(forks,1);
});

test('close during verification cannot fork even when verification resolves after shutdown',async t=>{
  let forks=0;const {host,zip}=await fixture(t,'export function activate(){}',{host:{forkProcess:(...args)=>{forks++;return fork(...args)}}});await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});
  const entered=deferred(),verification=deferred(),verify=host.verify.bind(host);
  host.verify=async(...args)=>{entered.resolve();await verification.promise;return verify(...args)};
  const rejected=assert.rejects(host.start('suna-ttuf-test'),/PLUGIN_STOPPED|PLUGIN_HOST_CLOSED/);await entered.promise;
  const closing=host.close();assert.equal(host.close(),closing);await promptly(closing);await rejected;
  verification.resolve();await new Promise(setImmediate);assert.equal(forks,0);assert.equal(host.record('suna-ttuf-test').process,null);
});

test('stop arriving during enable persistence finishes committed state and prevents execution',async t=>{
  let forks=0;const {host,zip}=await fixture(t,'export function activate(){}',{host:{forkProcess:(...args)=>{forks++;return fork(...args)}}});await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});
  const entered=deferred(),writing=deferred(),save=host.save.bind(host);let delay=true;
  host.save=async(id,value)=>{if(delay&&value.enabled){delay=false;entered.resolve();await writing.promise}return save(id,value)};
  const rejected=assert.rejects(host.start('suna-ttuf-test'),/PLUGIN_STOPPED/);await entered.promise;const stopping=host.stop('suna-ttuf-test');assert.equal(forks,0);writing.resolve();
  await promptly(Promise.all([rejected,stopping]));assert.equal(forks,0);assert.equal(host.state.plugins['suna-ttuf-test'].enabled,false);assert.equal(JSON.parse(await fs.readFile(host.stateFile)).plugins['suna-ttuf-test'].enabled,false);
});

test('a start explicitly requested after stop is queued after it and not cancelled by its older generation',async t=>{
  const {host,zip}=await fixture(t,'export function activate(){}');await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});
  const rejected=assert.rejects(host.start('suna-ttuf-test'),/PLUGIN_STOPPED/),stopping=host.stop('suna-ttuf-test'),restart=host.start('suna-ttuf-test');
  await promptly(Promise.all([rejected,stopping]));assert.equal((await restart).status,'running');assert.equal(host.record('suna-ttuf-test').enabled,true);
});

test('failed configuration persistence keeps committed memory and a later write cannot resurrect failed fields',async t=>{
  const {host,zip}=await fixture(t,'export function activate(){}');await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'committed',secret:'COMMITTED_SECRET'});
  const committed=JSON.stringify(host.state);
  await blockState(host,async bytes=>{
    await assert.rejects(host.configure('suna-ttuf-test',{content:'FAILED_CONTENT',secret:'FAILED_SECRET'}));
    assert.equal(JSON.stringify(host.state),committed);assert.equal(host.record('suna-ttuf-test').config.content,'committed');assert.equal(host.record('suna-ttuf-test').config.secret,'COMMITTED_SECRET');assert.deepEqual(host.state,JSON.parse(bytes));
  });
  await host.configure('suna-ttuf-test',{content:'later successful value'});const persisted=await fs.readFile(host.stateFile,'utf8');assert.doesNotMatch(persisted,/FAILED_CONTENT|FAILED_SECRET/);assert.equal(JSON.parse(persisted).plugins['suna-ttuf-test'].config.secret,'COMMITTED_SECRET');
});

test('failed enable/disable persistence follows the last committed enabled state',async t=>{
  let forks=0;const {host,zip}=await fixture(t,'export function activate(){}',{host:{forkProcess:(...args)=>{forks++;return fork(...args)}}});await host.importPlugin(zip);await host.configure('suna-ttuf-test',{content:'test'});
  await blockState(host,async()=>{await assert.rejects(host.start('suna-ttuf-test'));assert.equal(forks,0);assert.equal(host.record('suna-ttuf-test').enabled,false);assert.equal(host.state.plugins['suna-ttuf-test'].enabled,false)});
  await host.start('suna-ttuf-test');
  await blockState(host,async()=>{await assert.rejects(host.stop('suna-ttuf-test'));assert.equal(host.record('suna-ttuf-test').enabled,true);assert.equal(host.record('suna-ttuf-test').status,'running');assert.equal(host.state.plugins['suna-ttuf-test'].enabled,true)});
  await host.stop('suna-ttuf-test');assert.equal(host.record('suna-ttuf-test').enabled,false);
});
