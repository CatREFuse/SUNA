import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createNapcatManaged,validateNapcatRuntime,napcatRuntimeInventory,NAPCAT_ISOLATION_LOADER} from '../src/plugins/napcat-managed.mjs';
async function fixture(t,{wait}={}){
 const base=await mkdtemp(path.join(tmpdir(),'suna-napcat-managed-')),runtimeDir=path.join(base,'runtime'),dataDir=path.join(base,'data');
 for(const name of ['QQ.app/Contents/MacOS','QQ.app/Contents/Resources/app','shell'])await mkdir(path.join(runtimeDir,name),{recursive:true});
 for(const [file,text] of Object.entries({'QQ.app/Contents/MacOS/QQ':'fixture-executable','QQ.app/Contents/Resources/app/suna-loader.cjs':NAPCAT_ISOLATION_LOADER,'shell/napcat.mjs':'if (!process.env.SUNA_QQ_DATA_DIR) throw Error("required");','shell/package.json':'{}'}))await writeFile(path.join(runtimeDir,file),text);
 const manifest={schemaVersion:1,isolationVersion:1,platform:'darwin',arch:process.arch,qqVersion:'fixture',files:await napcatRuntimeInventory(runtimeDir)};await writeFile(path.join(runtimeDir,'manifest.json'),JSON.stringify(manifest));
 const calls=[],running=new Set(),driver={async start(dir,port){calls.push({type:'start',dir,port});running.add(dir);return {pid:100,signature:'fixture'};},async alive(_record,dir){return running.has(dir);},async wait(...args){calls.push({type:'wait'});await wait?.(...args);},async stop(_record,dir){calls.push({type:'stop',dir});running.delete(dir);}};
 const manager=await createNapcatManaged({dataDir,runtimeDir,processDriver:driver});t.after(async()=>{await manager.close();await rm(base,{recursive:true,force:true});});return {base,dataDir,runtimeDir,manager,calls,driver};
}
test('prepared runtime rejects tampered software, mutable account data and escaping symlinks',async t=>{
 const f=await fixture(t);assert.equal((await validateNapcatRuntime(f.runtimeDir)).qqVersion,'fixture');
 await writeFile(path.join(f.runtimeDir,'shell/package.json'),'tamper');await assert.rejects(validateNapcatRuntime(f.runtimeDir),/INTEGRITY/);
 await symlink('/tmp',path.join(f.runtimeDir,'shell/escape'));await assert.rejects(napcatRuntimeInventory(f.runtimeDir),/LINK_INVALID/);
});
test('managed creation is idempotent, private, independently configured and persistently bound',async t=>{
 const f=await fixture(t);const [a,b]=await Promise.all([f.manager.create({characterId:'aiko',requestId:'request-1'}),f.manager.create({characterId:'aiko',requestId:'request-1'})]);assert.equal(a.id,b.id);assert.equal(f.calls.filter(item=>item.type==='start').length,1);assert.equal(a.status,'running');
 assert.equal(JSON.stringify(a).includes('token'),false);assert.equal(JSON.stringify(a).includes(f.base),false);
 const config=f.manager.connection(a.id);assert.match(config.webuiUrl,/^http:\/\/127\.0\.0\.1:\d+$/);assert.equal(config.webuiToken.length,64);assert.equal(config.receiveEvents,false);assert.equal(config.autoReply,false);
 const instanceDir=f.calls.find(item=>item.type==='start').dir,webui=JSON.parse(await readFile(path.join(instanceDir,'work/config/webui.json'),'utf8'));assert.equal(webui.host,'127.0.0.1');assert.equal(webui.autoLoginAccount,'');assert.equal(webui.token,config.webuiToken);
 await f.manager.bindAccount(a.id,'napcat-'+a.id);assert.equal(f.manager.getByRequest({characterId:'aiko',requestId:'request-1'}).accountId,'napcat-'+a.id);
 await assert.rejects(f.manager.create({characterId:'other',requestId:'request-1'}),/CONFLICT/);await assert.rejects(f.manager.bindAccount(a.id,'wrong'),/CONFLICT/);
 const second=await f.manager.create({characterId:'aiko',requestId:'request-2'});assert.notEqual(second.id,a.id);assert.notEqual(f.manager.connection(second.id).webuiToken,config.webuiToken);
 await f.manager.stop(a.id);assert.equal(f.manager.get(a.id).status,'stopped');assert.throws(()=>f.manager.connection(a.id),/NOT_RUNNING/);assert.equal(f.manager.get(second.id).status,'running');
 await f.manager.remove(second.id);await assert.rejects(f.manager.create({characterId:'aiko',requestId:'request-2'}),/FINISHED/);
 const restored=await createNapcatManaged({dataDir:f.dataDir,runtimeDir:f.runtimeDir,processDriver:f.driver});assert.equal(restored.get(a.id).accountId,'napcat-'+a.id);const resumed=await restored.create({characterId:'aiko',requestId:'request-1'});assert.equal(resumed.id,a.id);assert.equal(resumed.accountId,'napcat-'+a.id);assert.equal(restored.connection(a.id).webuiToken,config.webuiToken);assert.equal(restored.connection(a.id).webuiUrl,config.webuiUrl);await restored.close();
});
test('close cancels pending readiness and stops only its owned instance',async t=>{
 let entered;const ready=new Promise(resolve=>entered=resolve);const f=await fixture(t,{wait:async(_process,_dir,_port,signal)=>{entered();await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(new Error('cancelled'),{code:'NAPCAT_START_CANCELLED'})),{once:true}));}});
 const creating=f.manager.create({characterId:'aiko',requestId:'pending'});void creating.catch(()=>{});await ready;await f.manager.close();await assert.rejects(creating,/CANCELLED/);assert.ok(f.calls.some(item=>item.type==='stop'));assert.equal(f.manager.list()[0].status,'failed');
});
test('invalid request and unavailable software fail before process launch without leaking errors',async t=>{
 const f=await fixture(t);await assert.rejects(f.manager.create({characterId:'../escape',requestId:'x'}),/REQUEST_INVALID/);await rm(path.join(f.runtimeDir,'manifest.json'));await assert.rejects(f.manager.create({characterId:'aiko',requestId:'missing'}),/START_FAILED/);assert.equal(f.calls.filter(item=>item.type==='start').length,0);assert.equal(f.manager.list()[0].error,'NAPCAT_START_FAILED');
});

test('stop cancels readiness and concurrent starts reuse one instance without copying account data',async t=>{
 const f=await fixture(t);const item=await f.manager.create({characterId:'aiko',requestId:'start-race'});await f.manager.stop(item.id);
 const instanceDir=f.calls.find(call=>call.type==='start').dir;await writeFile(path.join(instanceDir,'qq-data/preserved-marker'),'isolated-only');
 const before=f.calls.filter(call=>call.type==='start').length;const values=await Promise.all([f.manager.start(item.id),f.manager.start(item.id)]);assert.equal(values[0].id,item.id);assert.equal(values[1].id,item.id);assert.equal(f.calls.filter(call=>call.type==='start').length,before+1);assert.equal(await readFile(path.join(instanceDir,'qq-data/preserved-marker'),'utf8'),'isolated-only');
});

test('restart rejects changed instance software before launching it',async t=>{
 const f=await fixture(t),item=await f.manager.create({characterId:'aiko',requestId:'integrity'});await f.manager.stop(item.id);const instanceDir=f.calls.find(call=>call.type==='start').dir;await writeFile(path.join(instanceDir,'shell/napcat.mjs'),'tampered');const before=f.calls.filter(call=>call.type==='start').length;await assert.rejects(f.manager.start(item.id),/START_FAILED/);assert.equal(f.calls.filter(call=>call.type==='start').length,before);
});
