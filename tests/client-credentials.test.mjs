import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,stat,mkdir,readdir} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {existsSync,mkdirSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createClientCredentials} from '../plugins/suna-dsh/client-credentials.mjs';
import {createModelProviders} from '../plugins/suna-dsh/model-providers.mjs';

const moduleUrl=new URL('../plugins/suna-dsh/client-credentials.mjs',import.meta.url).href;
const script=`import {createClientCredentials} from ${JSON.stringify(moduleUrl)};
import {readFile,writeFile} from 'node:fs/promises';import path from 'node:path';
const root=process.argv[1],mode=process.argv[2];
const store=createClientCredentials({root,lockTimeoutMs:2000,pollMs:5});
if(mode==='holder'){
 const keep=setInterval(()=>{},1000);
 await store.modifyRecord('',async current=>{console.log('locked');await new Promise(()=>{});return current;});clearInterval(keep);
}else if(mode==='cancel'){
 const controller=new AbortController();setTimeout(()=>controller.abort(),30);
 try{await store.modifyRecord('',()=>({bad:true}),{signal:controller.signal});console.log('unexpected');}catch(error){console.log(error.code);}
}else{
 await store.modifyRecord('',async current=>{
  if(current.payload.expires>Date.now())return current;
  let count=0;try{count=Number(await readFile(path.join(root,'refresh-count'),'utf8'));}catch{}
  await writeFile(path.join(root,'refresh-count'),String(count+1));
  await new Promise(resolve=>setTimeout(resolve,80));
  return {kind:'grant',payload:{access:'ROTATED_FIXTURE',expires:Date.now()+3600000}};
 });console.log('done');
}`;
async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'suna-client-credentials-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
function child(t,root,mode){
 const process=spawn(globalThis.process.execPath,['--input-type=module','-e',script,root,mode],{stdio:['ignore','pipe','pipe']});
 let output='',errors='';process.stdout.on('data',chunk=>{output+=chunk;});process.stderr.on('data',chunk=>{errors+=chunk;});
 const done=new Promise(resolve=>process.once('close',(code,signal)=>resolve({code,signal,output,errors})));
 t.after(async()=>{if(process.exitCode===null&&process.signalCode===null)process.kill('SIGKILL');await done;});
 return {process,done,async wait(text){const deadline=Date.now()+3000;while(!output.includes(text)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));assert.ok(output.includes(text),`child did not report ${text}: ${errors}`);}};
}

test('two real subprocesses sharing client credentials perform one OAuth refresh',async t=>{
 const root=await fixture(t);await writeFile(path.join(root,'client-openai.json'),JSON.stringify({kind:'grant',payload:{access:'EXPIRED_FIXTURE',expires:0}}));
 const a=child(t,root,'refresh'),b=child(t,root,'refresh');
 for(const result of await Promise.all([a.done,b.done])){assert.equal(result.code,0,result.errors);assert.equal(result.output.trim(),'done');}
 assert.equal(await readFile(path.join(root,'refresh-count'),'utf8'),'1');assert.equal((await createClientCredentials({root}).readRecord()).payload.access,'ROTATED_FIXTURE');
 assert.equal((await stat(path.join(root,'client-openai.json'))).mode&0o777,0o600);
});

test('live lock waits are bounded/cancellable across processes, and killed holder can be recovered',async t=>{
 const root=await fixture(t);const initial={kind:'grant',payload:{access:'FIXTURE',expires:0}};await writeFile(path.join(root,'client-openai.json'),JSON.stringify(initial));
 const holder=child(t,root,'holder');await holder.wait('locked');
 const waiter=child(t,root,'cancel');const cancelled=await waiter.done;assert.equal(cancelled.code,0,cancelled.errors);assert.equal(cancelled.output.trim(),'CLIENT_AUTH_CANCELLED');
 const store=createClientCredentials({root,lockTimeoutMs:40,pollMs:5});
 await assert.rejects(store.modifyRecord('',()=>({bad:true})),{code:'CLIENT_AUTH_LOCK_TIMEOUT'});
 assert.deepEqual(await store.readRecord(),initial,'a live owner is never stolen');
 holder.process.kill('SIGKILL');await holder.done;
 await store.modifyRecord('',current=>({...current,recovered:true}));assert.equal((await store.readRecord()).recovered,true);
});

test('login replacement and logout wait behind refresh and cannot be overwritten by its stale grant',async t=>{
 const root=await fixture(t);const store=createClientCredentials({root,pollMs:5});
 await store.modifyRecord('',()=>({kind:'grant',payload:{access:'OLD',expires:0}}));
 let release,started;const gate=new Promise(resolve=>{release=resolve;});const ready=new Promise(resolve=>{started=resolve;});
 const refresh=store.modifyRecord('',async()=>{started();await gate;return {kind:'grant',payload:{access:'ROTATED',expires:1}};});await ready;
 const other=createClientCredentials({root,pollMs:5});const replacement=other.modifyRecord('',()=>({kind:'grant',payload:{access:'NEW_LOGIN',expires:2}}));
 release();await refresh;await replacement;assert.equal((await store.readRecord()).payload.access,'NEW_LOGIN');
 let unblock,startedAgain;const secondGate=new Promise(resolve=>{unblock=resolve;});const secondReady=new Promise(resolve=>{startedAgain=resolve;});
 const another=store.modifyRecord('',async current=>{startedAgain();await secondGate;return current;});await secondReady;
 const logout=other.deleteRecord();unblock();await another;await logout;assert.equal(await store.readRecord(),undefined);
});

test('a lock is released only when the stored owner token belongs to this operation',async t=>{
 const root=await fixture(t);const store=createClientCredentials({root});const ownerFile=path.join(root,'client-openai.json.lock/owner.json');
 await store.modifyRecord('',async()=>{const owner=JSON.parse(await readFile(ownerFile,'utf8'));owner.token='00000000-0000-0000-0000-000000000000';await writeFile(ownerFile,JSON.stringify(owner));return {kind:'grant'};});
 await stat(ownerFile);
});

test('model provider login waiting on shared lock cannot persist after cancel or close',async t=>{
 const root=await fixture(t);const piDist=path.join(root,'pi'),adapterPath=path.join(root,'adapter.mjs');await mkdir(path.join(piDist,'providers'),{recursive:true});
 await writeFile(path.join(piDist,'package.json'),'{"type":"module"}');
 await writeFile(path.join(piDist,'providers/openai.js'),`export const openaiProvider=()=>({auth:{oauth:{login:async()=>({type:'oauth',access:'LOGIN_FIXTURE',expires:9999999999999})}}});`);
 await writeFile(adapterPath,`export const recordKeyFor=()=> 'openai';export class PiAiAdapter{}`);
 const holding=createClientCredentials({root,pollMs:5});let release,started;const gate=new Promise(resolve=>{release=resolve;});const ready=new Promise(resolve=>{started=resolve;});
 const lock=holding.modifyRecord('',async()=>{started();await gate;return {kind:'grant',payload:{access:'ORIGINAL_FIXTURE',expires:1}};});await ready;
 const providers=createModelProviders({}, {piDist,adapterPath,model:'fixture',credentialDir:root},root);t.after(()=>providers.close());
 const attempt=await providers.start();assert.equal(attempt.status,'pending');
 await providers.respond({id:attempt.id,cancel:true});providers.close();release();await lock;
 const deadline=Date.now()+1000;let status;do{status=await providers.status();if(status.status==='cancelled')break;await new Promise(resolve=>setTimeout(resolve,5));}while(Date.now()<deadline);
 assert.equal(status.status,'cancelled');assert.equal((await holding.readRecord()).payload.access,'ORIGINAL_FIXTURE');
});

test('native adapter credential wrapper forwards cancellation while waiting for shared lock',async t=>{
 const root=await fixture(t),piDist=path.join(root,'pi'),adapterPath=path.join(root,'adapter.mjs');await mkdir(path.join(piDist,'providers'),{recursive:true});
 await writeFile(path.join(piDist,'package.json'),'{"type":"module"}');
 await writeFile(path.join(piDist,'providers/openai.js'),`export const openaiProvider=()=>({id:'openai',getModels:()=>[],auth:{oauth:{}}});`);
 await writeFile(adapterPath,`export const recordKeyFor=()=> 'openai';export class PiAiAdapter{constructor(options){this.options=options;}}`);
 let adapter;const providers=createModelProviders({llm:{registerAdapter(_ids,value){adapter=value;}}},{piDist,adapterPath,model:'fixture',credentialDir:root},root);t.after(()=>providers.close());await providers.ready();
 const store=createClientCredentials({root});let release,started;const gate=new Promise(resolve=>{release=resolve;}),ready=new Promise(resolve=>{started=resolve;});
 const holding=store.modifyRecord('',async()=>{started();await gate;return {kind:'grant',payload:{access:'ORIGINAL_FIXTURE',expires:1}};});await ready;
 const controller=new AbortController();let invoked=false;
 const pending=adapter.options.auth.credentials.modify('suna-openai',()=>{invoked=true;return {access:'WRONG_FIXTURE'};},{signal:controller.signal});controller.abort();
 await assert.rejects(pending,{code:'CLIENT_AUTH_CANCELLED'});release();await holding;assert.equal(invoked,false);assert.equal((await store.readRecord()).payload.access,'ORIGINAL_FIXTURE');
});


test('login credential rename failure reports failed and never claims authorization completed',async t=>{
 const root=await fixture(t),piDist=path.join(root,'pi'),adapterPath=path.join(root,'adapter.mjs');await mkdir(path.join(piDist,'providers'),{recursive:true});
 await writeFile(path.join(piDist,'package.json'),'{"type":"module"}');
 let release;globalThis.__sunaReviewGrant=new Promise(resolve=>{release=resolve;});
 t.after(()=>{delete globalThis.__sunaReviewGrant;});
 await writeFile(path.join(piDist,'providers/openai.js'),`export const openaiProvider=()=>({auth:{oauth:{login:()=>globalThis.__sunaReviewGrant}}});`);
 await writeFile(adapterPath,`export const recordKeyFor=()=> 'openai';export class PiAiAdapter{}`);
 const providers=createModelProviders({}, {piDist,adapterPath,model:'fixture',credentialDir:root},root);t.after(()=>providers.close());
 assert.equal((await providers.start()).status,'pending');
 // Create the obstruction only after the store reads the missing record and
 // begins serializing the grant; the temporary file can be written, but rename fails.
 const file=path.join(root,'client-openai.json');let serialized=false;
 const lock=path.join(root,'client-openai.json.lock');
 release({toJSON(){serialized=true;mkdirSync(file);return {type:'oauth',access:'UNSAVED_FIXTURE_SECRET',expires:9999999999999};}});
 const deadline=Date.now()+1000;
 while((!serialized||existsSync(lock))&&Date.now()<deadline)await new Promise(resolve=>setImmediate(resolve));
 assert.equal(serialized,true);assert.equal(existsSync(lock),false,'failed write released the lock');await rm(file,{recursive:true});
 const status=await providers.status();assert.equal(status.status,'failed');assert.equal(status.authorized,false);assert.doesNotMatch(JSON.stringify(status),/UNSAVED_FIXTURE_SECRET/);
 const names=await readdir(root);assert.equal(names.some(name=>name.endsWith('.tmp')||name.endsWith('.lock')),false);
});
