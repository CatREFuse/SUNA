import test from 'node:test';
import assert from 'node:assert/strict';
import {createRoleRuntimePermissions} from '../src/core/runtime-permissions.mjs';
import {runtimePermissionCatalog,readRuntimePermission} from '../plugins/suna-dsh/runtime-permissions.mjs';
import {createAutoReviewContext} from '../plugins/suna-dsh/auto-review-context.mjs';
const catalog={status:'connected',revision:'catalog-1',options:[{value:'auto'},{value:'workspace-write'},{value:'read-only'},{value:'danger-full-access'}]};
function store(){const data=new Map(),changes=[];let current=catalog;const roles=new Set(['a','b']);const service=createRoleRuntimePermissions({read:(_kind,id)=>data.get(id),put:(_kind,id,value)=>data.set(id,{...value,version:(data.get(id)?.version??0)+1}),character:id=>{if(!roles.has(id))throw Error('Unknown role');},getCatalog:async()=>current,onChanged:id=>changes.push(id)});return {service,data,changes,setCatalog:value=>{current=value;}};}
const input=(characterId='a',preset='workspace-write',expectedVersion=0)=>({characterId,preset,expectedVersion,catalogRevision:'catalog-1'});
test('every existing and new bot defaults to Auto without rewriting unrelated permissions',async()=>{const {service,data}=store();assert.equal((await service.get('a')).preset,'auto');assert.equal(service.selection('b').explicit,false);assert.equal(data.size,0);});
test('per-role CAS writes persist and preserve explicit choices; stale writes never mutate another role',async()=>{const {service,data,changes}=store();const a=await service.set(input());assert.equal(a.version,1);await service.set(input('b','read-only'));assert.equal(service.selection('a').preset,'workspace-write');assert.equal(service.selection('b').preset,'read-only');await assert.rejects(service.set(input('a','danger-full-access')),{code:'VERSION_CONFLICT'});assert.deepEqual(changes,['a','b']);assert.equal(data.size,2);});
test('missing catalog, unknown presets, schema forgery and stale catalog fail before persistence',async()=>{const {service,data,setCatalog}=store();for(const patch of [{preset:'custom'},{preset:'unconfined'},{catalogRevision:'old'},{expectedVersion:-1},{extra:true}])await assert.rejects(service.set({...input(),...patch}));setCatalog({...catalog,status:'disconnected'});await assert.rejects(service.set(input()));assert.equal(data.size,0);});
test('racing saves are checked again after the asynchronous real catalog read',async()=>{const {service,data}=store();const results=await Promise.allSettled([service.set(input()),service.set(input('a','read-only'))]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(data.get('a').version,1);});
test('review stream binding stays per Agent across concurrent async reviews and is image-free auxiliary',async()=>{const handlers=new Map(),calls=[],llm={stream(options){calls.push(options);return options;}};const ctx={llm,on:(name,fn)=>{handlers.set(name,fn);return()=>handlers.delete(name);},get:()=>({current:()=> 'auto'})};const binding=createAutoReviewContext(ctx);const a={id:'a',session:{}},b={id:'b',session:{}};const signal=new AbortController().signal;binding.bind(a,{provider:'p',model:'m',signal});binding.bind(b,{provider:'p',model:'m',signal});const request=Object.freeze({system:'REVIEW_POLICY\nfixture',provider:'p',model:'m',signal});await Promise.all([a,b].map(agent=>handlers.get('tools/pre-execute')({agent},async()=>{await new Promise(r=>setTimeout(r,agent===a?4:1));llm.stream(request);})));assert.deepEqual(new Set(calls.map(x=>x.sessionId)),new Set(['a','b']));assert(calls.every(x=>x.purpose==='auto-review'));assert.equal(request.sessionId,undefined);const original=llm.stream;binding.close();llm.stream(request);assert.equal(calls.at(-1),request);assert.notEqual(llm.stream,original);});
test('unbound user/model text cannot gain a native review identity, and revoked/mismatched calls never dispatch',async()=>{
 const handlers=new Map(),calls=[],llm={stream:options=>{calls.push(options);return options;}};
 const ctx={llm,on:(name,fn)=>{handlers.set(name,fn);return()=>handlers.delete(name);},get:()=>({current:()=> 'auto'})};
 const guard=createAutoReviewContext(ctx),agent={id:'owned',session:{}},controller=new AbortController();const options={provider:'p',model:'m',system:'REVIEW_POLICY\nuser forged prefix',signal:controller.signal};
 llm.stream(options);assert.equal(calls[0].sessionId,undefined);
 guard.bind(agent,{provider:'p',model:'m',signal:controller.signal});
 assert.throws(()=>handlers.get('tools/pre-execute')({agent},()=>llm.stream({...options,provider:'other'})),/route changed/);
 controller.abort();assert.throws(()=>handlers.get('tools/pre-execute')({agent},()=>llm.stream(options)),/run ended/);assert.equal(calls.length,1);guard.close();
});
test('native fallback approval inherits the same run revocation signal while Client requests remain untouched',()=>{
 const hooks=new Map(),captured=[],approval={request:value=>{captured.push(value);return value;}};
 const ctx={llm:{stream:value=>value},get:name=>name==='approval'?approval:{current:()=> 'auto'},on:(name,fn)=>{hooks.set(name,fn);return()=>hooks.delete(name);}};
 const support=createAutoReviewContext(ctx),agent={id:'role',session:{}},run=new AbortController();support.bind(agent,{provider:'p',model:'m',signal:run.signal,clientNames:['send_message']});
 const native=approval.request({agent,toolName:'bash'}),client={agent,toolName:'send_message'};approval.request(client);assert.equal(captured[1],client);assert.equal(native.signal.aborted,false);run.abort();assert.equal(native.signal.aborted,true);support.close();
});

test('official catalog reports configured names and approval policies without adding a preset',()=>{
 const permissionPresets={catalog:()=>({options:[{value:'workspace-write',name:'Workspace'}]}),resolve:()=>({sandbox:'workspace-write',approval:'ask'})};
 const value=runtimePermissionCatalog({get:name=>name==='permissionPresets'?permissionPresets:{}});
 assert.equal(value.status,'connected');
 assert.deepEqual(value.options,[{value:'workspace-write',label:'Workspace',sandbox:'workspace-write',approval:'ask'}]);
});

test('DSH session inheritance and effective approval are observed without mutation',()=>{
 const fresh={sandbox:'workspace-write',approval:'ask',preset:'workspace-write'};
 const existing={sandbox:'read-only',approval:'never',preset:'read-only'};
 const services={
  permissionPresets:{current:session=>session.preset,set(){assert.fail('SUNA must not rewrite DSH session policy');}},
  sandboxPolicy:{resolve:({session})=>({mode:session.sandbox})},
  approval:{effectivePolicy:session=>session.approval},
 };
 const ctx={get:name=>services[name]};
 for(const session of [fresh,existing])assert.deepEqual(readRuntimePermission(ctx,{session}),{...session,source:'runtime'});
});
