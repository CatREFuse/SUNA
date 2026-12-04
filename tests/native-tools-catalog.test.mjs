import test from 'node:test';
import assert from 'node:assert/strict';
import {createNativeToolCatalog,apply} from '../plugins/suna-dsh/native-tools.mjs';

const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
function registry({schemas,acquire,dispose}={}){
  const definitions=new Map(),leases=new Set(),events=[];
  const ctx={
    agentPresets:{
      async register(definition){definitions.set(definition.id,definition);events.push(['register',definition.id]);return async()=>{events.push(['dispose',definition.id]);definitions.delete(definition.id);await dispose?.(definition);};},
      async acquireScope(id){const definition=definitions.get(id);await acquire?.(definition);const key={id};leases.add(key);events.push(['acquire',id]);return {key,async [Symbol.asyncDispose](){events.push(['release',id]);leases.delete(key);}};},
    },
    tools:{schemas(key){const definition=definitions.get(key.id);if(schemas)return schemas(definition);if(key.id.endsWith('-fs'))return [{name:'read',description:'Read workspace text',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}},{name:'write',description:'Write workspace text',parameters:{type:'object'}}];if(key.id.endsWith('-bash'))return [{name:'bash',description:'Run shell',parameters:{type:'object'}}];return [];},execute(){throw Error('Catalog must never execute tools');}},
  };
  return {ctx,definitions,leases,events};
}

test('catalog reports actual registered schemas separately from disabled execution and missing families',async()=>{
  const fixture=registry(),catalog=createNativeToolCatalog(fixture.ctx,{runtimeVersion:'rc5',pluginVersion:'test'});
  const first=await catalog.read();assert.equal(first.protocolVersion,1);assert(first.tools.length>50);assert.equal(new Set(first.tools.map(t=>t.name)).size,first.tools.length);
  const read=first.tools.find(t=>t.name==='read');assert.equal(read.registered,true);assert.match(read.schemaDigest,/^[a-f0-9]{64}$/);assert.equal(read.description,'Read workspace text');assert.equal(read.available,false);assert.equal(read.enableAllowed,false);assert.equal(read.reason,'native.execution_not_connected');
  const missing=first.tools.find(t=>t.name==='terminal_open');assert.equal(missing.registered,false);assert.equal(missing.schemaDigest,null);assert.equal(missing.reason,'native.not_registered');
  assert.equal(first.tools.find(t=>t.name==='send_message').reason,'native.client_owned');assert.equal(first.tools.find(t=>t.name==='run_code').reason,'native.transport_reserved');
  assert(first.tools.every(t=>t.declared===true&&t.available===false&&t.enableAllowed===false));assert.equal(fixture.leases.size,0);
  assert(fixture.definitions.size>20);assert([...fixture.definitions.values()].every(d=>d.plugins[0].name.endsWith('/native-tools.mjs')));
  const second=await catalog.read();assert.equal(second.catalogRevision,first.catalogRevision);assert.equal(fixture.events.filter(e=>e[0]==='register').length,fixture.definitions.size);
  await catalog.close();assert.equal(fixture.definitions.size,0);assert.equal(fixture.leases.size,0);await assert.rejects(catalog.read(),{code:'NATIVE_CATALOG_CLOSED'});
});

test('catalog schema hashes change with executable schema but canonical object ordering is stable',async()=>{
  let schema={name:'read',description:'Read',parameters:{type:'object',properties:{b:{type:'number'},a:{type:'string'}}}};
  const fixture=registry({schemas:d=>d.id.endsWith('-fs')?[schema]:[]}),catalog=createNativeToolCatalog(fixture.ctx);
  const first=await catalog.read();schema={parameters:{properties:{a:{type:'string'},b:{type:'number'}},type:'object'},description:'Read',name:'read'};
  assert.equal((await catalog.read()).catalogRevision,first.catalogRevision);schema.parameters.properties.b.type='string';const next=await catalog.read();assert.notEqual(next.catalogRevision,first.catalogRevision);assert.notEqual(next.tools.find(t=>t.name==='read').schemaDigest,first.tools.find(t=>t.name==='read').schemaDigest);await catalog.close();
});

test('catalog never serializes raw config, defaults, scopes, error messages or credential-shaped environment values',async()=>{
  const key='SUNA_NATIVE_CATALOG_TEST_SECRET',before=process.env[key];process.env[key]='private-secret-value-for-catalog';
  try{
    const fixture=registry({schemas:d=>d.id.endsWith('-fs')?[{name:'read',description:`Read\u0000 ${process.env[key]}`,parameters:{secretDefault:'raw-private-schema'},config:{token:'raw-private-config'},execute(){}}]:[],acquire:d=>{if(d.id.endsWith('-bash'))throw Error('private failure details');}}),catalog=createNativeToolCatalog(fixture.ctx);
    const result=await catalog.read(),text=JSON.stringify(result);assert(!text.includes(process.env[key]));assert(!text.includes('raw-private-'));assert(!text.includes('private failure details'));assert(!text.includes('parameters'));assert(!text.includes('config'));assert(!text.includes('execute'));assert.equal(result.tools.find(t=>t.name==='read').description,'Read [redacted]');assert.equal(result.tools.find(t=>t.name==='bash').registered,false);assert.equal(fixture.leases.size,0);await catalog.close();
  }finally{if(before===undefined)delete process.env[key];else process.env[key]=before;}
});

test('scope leases are released when schema collection fails and duplicate variant falls back only to a real registration',async()=>{
  const fixture=registry({schemas:d=>{if(d.id.endsWith('-fs'))throw Error('schema unavailable');if(d.id.endsWith('-bash-persistent'))return [{name:'bash',description:'Persistent variant',parameters:{type:'object'}}];return [];}}),catalog=createNativeToolCatalog(fixture.ctx);
  const result=await catalog.read();assert.equal(result.tools.find(t=>t.name==='read').registered,false);const bash=result.tools.find(t=>t.name==='bash');assert.equal(bash.registered,true);assert.equal(bash.origin,'@deepseek-ai/dsh-tool-bash-persistent');assert.equal(fixture.leases.size,0);await catalog.close();
});

test('unsupported runtimes produce explicit unavailable declarations without registering or executing',async()=>{
  const catalog=createNativeToolCatalog({});const result=await catalog.read();assert(result.tools.every(t=>!t.registered&&!t.available&&!t.enableAllowed));assert.equal(result.tools.find(t=>t.name==='read').reason,'native.catalog_api_unavailable');await catalog.close();
  assert.throws(()=>createNativeToolCatalog({}, {namespace:'other-preset'}),/Invalid native catalog namespace/);
});

test('close waits for an in-flight scope and prevents new acquisitions and late reads',async()=>{
  const entered=deferred(),resume=deferred();let blocked=false;
  const fixture=registry({acquire:async()=>{if(!blocked){blocked=true;entered.resolve();await resume.promise;}}}),catalog=createNativeToolCatalog(fixture.ctx);
  const reading=catalog.read();await entered.promise;const closing=catalog.close();assert.equal(catalog.close(),closing);await assert.rejects(catalog.read(),{code:'NATIVE_CATALOG_CLOSED'});let completed=false;void closing.then(()=>{completed=true;});await Promise.resolve();assert.equal(completed,false);resume.resolve();await assert.rejects(reading,{code:'NATIVE_CATALOG_CLOSED'});await closing;assert.equal(fixture.leases.size,0);assert.equal(fixture.definitions.size,0);assert.equal(fixture.events.filter(e=>e[0]==='acquire').length,1);
});

test('catalog scope plugin installs an unconditional execution denial',()=>{
  let guard;apply({tools:{guard(fn){guard=fn;}}});assert.equal(typeof guard,'function');assert.match(guard({name:'bash'}),/read-only/);assert.equal(guard({name:'read'}),guard({name:'run_code'}));
});

test('one failed definition disposer cannot leave the remaining catalog definitions live',async()=>{
  const fixture=registry({dispose:d=>{if(d.id.endsWith('-ptc'))throw Error('disposal failure');}}),catalog=createNativeToolCatalog(fixture.ctx);await catalog.read();const registered=fixture.definitions.size;
  await assert.rejects(catalog.close(),AggregateError);assert.equal(fixture.definitions.size,0);assert.equal(fixture.events.filter(e=>e[0]==='dispose').length,registered);await assert.rejects(catalog.read(),{code:'NATIVE_CATALOG_CLOSED'});
});

test('real execution capabilities require a registered schema, preserve Client ownership and revise catalog on backend loss',async()=>{
  let enabled=true;const fixture=registry({schemas:d=>d.id.endsWith('-fs')?[{name:'read',parameters:{type:'object'}}]:d.id.endsWith('-subagent-control')?[{name:'send_message',parameters:{type:'object'}}]:[]});
  const catalog=createNativeToolCatalog(fixture.ctx,{executionCapabilities:()=>({names:enabled?['read','write','send_message']:[],reasonFor:name=>name==='terminal_open'?'native.pty_backend_unavailable':undefined})});
  const first=await catalog.read();assert.equal(first.tools.find(t=>t.name==='read').available,true);assert.equal(first.tools.find(t=>t.name==='read').enableAllowed,true);assert.equal(first.tools.find(t=>t.name==='write').available,false,'a backend claim cannot manufacture a missing schema');assert.equal(first.tools.find(t=>t.name==='send_message').available,false);assert.equal(first.tools.find(t=>t.name==='send_message').reason,'native.client_owned');assert.equal(first.tools.find(t=>t.name==='terminal_open').reason,'native.pty_backend_unavailable');
  enabled=false;const next=await catalog.read();assert.equal(next.tools.find(t=>t.name==='read').available,false);assert.notEqual(next.catalogRevision,first.catalogRevision);await catalog.close();
});
