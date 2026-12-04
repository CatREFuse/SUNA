import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

test('image models are explicit registered IDs, atomic on invalid input and durable across restart',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-image-models-'));let runtime=createDshRuntime({dataDir});
  t.after(async()=>{await runtime.close();await rm(dataDir,{recursive:true,force:true});});
  assert.deepEqual((await runtime.getModelConfig()).imageModels,[]);
  const config={provider:'custom',model:'default',models:['vision','text'],baseURL:'http://127.0.0.1:1/v1',apiKey:'local-fixture-key'};
  const saved=await runtime.setModelConfig({...config,imageModels:['vision','vision']});assert.deepEqual(saved.imageModels,['vision']);
  const bytes=await readFile(path.join(dataDir,'runtime-model.json'),'utf8');
  await assert.rejects(runtime.setModelConfig({...config,imageModels:['not-registered']}),/已登记/);
  assert.equal(await readFile(path.join(dataDir,'runtime-model.json'),'utf8'),bytes);assert.deepEqual((await runtime.getModelConfig()).imageModels,['vision']);
  await runtime.close();runtime=createDshRuntime({dataDir});assert.deepEqual((await runtime.getModelConfig()).imageModels,['vision']);
  await runtime.setModelConfig({...config,imageModels:['default','vision']});assert.deepEqual((await runtime.getModelConfig()).imageModels,['default','vision']);
  await runtime.setModelConfig({...config,imageModels:[]});assert.deepEqual((await runtime.getModelConfig()).imageModels,[]);
});

test('external image-capable model cannot capture without supported transport; legacy capability query fails closed',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-external-images-')),runtime=createDshRuntime({dataDir});let legacy=false,settled=false,captures=0;
  const server=http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer external-image-fixture-token');res.setHeader('content-type','application/json');
    if(req.url==='/health')return res.end(JSON.stringify({ok:true,pluginVersion:'0.2.0',apiVersion:1,runtimeVersion:'0.2.1-rc.2'}));
    if(req.url.startsWith('/model-info?')){if(legacy){res.statusCode=404;return res.end('{"error":"Not found"}');}return res.end(JSON.stringify({provider:'external',model:'vision',known:true,inputModalities:['text','image'],imageInput:true}));}
    if(req.url==='/runs'&&req.method==='POST'){for await(const _part of req){}return res.end('{"id":"external-run"}');}
    if(req.url==='/runs/external-run/tools'){for await(const _part of req){}settled=true;return res.end('{"ok":true}');}
    if(req.url.startsWith('/runs/external-run?'))return res.end(JSON.stringify({status:settled?'completed':'running',sequence:1,events:settled?[]:[{sequence:1,type:'tool-call',name:'screenshot',callId:'call'}],sessionId:'external-session'}));
    res.statusCode=404;res.end('{}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{await runtime.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dataDir,{recursive:true,force:true});});
  await runtime.setModelConfig({provider:'bundled',model:'private',models:[],imageModels:['private'],baseURL:'http://127.0.0.1:1',apiKey:'kept-private'});
  const before=await readFile(path.join(dataDir,'runtime-model.json'),'utf8'),discoveryFile=path.join(dataDir,'external.json');await writeFile(discoveryFile,JSON.stringify({endpoint:`http://127.0.0.1:${server.address().port}`,token:'external-image-fixture-token'}));
  await runtime.connectExternal({discoveryFile});await runtime.setModelConfig({provider:'external',model:'vision',imageModels:[]});assert.equal(await readFile(path.join(dataDir,'runtime-model.json'),'utf8'),before);
  const capability=await runtime.getModelCapabilities();assert.equal(capability.imageInput,true);assert.equal(capability.ephemeralTransport,false);
  await assert.rejects(runtime.run({contextId:'external-context',input:'test',character:{id:'a'},conversation:{id:'c'},authority:{screenPermissionGranted:true},imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture:async()=>{captures++;}},tools:{screenshot:async(_args,execution)=>execution.captureImage()}}),{code:'model.images.unsupported'});assert.equal(captures,0);assert.equal(settled,false);
  legacy=true;const unknown=await runtime.getModelCapabilities();assert.equal(unknown.known,false);assert.equal(unknown.imageInput,false);
});

test('image access requires explicit tool permission and matching non-test character/conversation before starting DSH',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-image-authority-')),runtime=createDshRuntime({dataDir,runtimeDir:path.join(dataDir,'missing-runtime')});
  t.after(async()=>{await runtime.close();await rm(dataDir,{recursive:true,force:true});});
  const request={character:{id:'a'},conversation:{id:'c'},imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture:()=>{throw Error('must not run');}}};
  for(const screenPermissionGranted of [undefined,false,'true',1])await assert.rejects(runtime.run({...request,authority:{screenPermissionGranted}}),{code:'tool.disabled'});
  await assert.rejects(runtime.run({...request,authority:{screenPermissionGranted:true},testMode:true}),{code:'tool.disabled'});
  await assert.rejects(runtime.run({...request,authority:{screenPermissionGranted:true},conversation:{id:'other'}}),{code:'IMAGE_ACCESS_SCOPE_MISMATCH'});
  assert.equal((await runtime.health()).status,'stopped');
});

test('Client key survives DSH/OpenAI selection and never appears in public configuration',async t=>{
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-provider-config-'));let runtime=createDshRuntime({dataDir});
 t.after(async()=>{await runtime.close();await rm(dataDir,{recursive:true,force:true});});
 await runtime.setModelConfig({source:'client',model:'client-model',baseURL:'https://example.invalid/v1',apiKey:'client-secret-fixture',models:['client-extra'],imageModels:[]});
 await runtime.setModelConfig({source:'dsh',provider:'deepseek-official',model:'dsh-model',apiKey:'must-not-overwrite'});
 let config=await runtime.getModelConfig();assert.equal(config.source,'dsh');assert.equal(config.clientConfig.model,'client-model');assert.equal(config.clientConfig.hasApiKey,true);assert.equal(JSON.stringify(config).includes('secret-fixture'),false);
 await runtime.close();runtime=createDshRuntime({dataDir});
 await runtime.setModelConfig({source:'openai-auth',model:'authorized-model'});config=await runtime.getModelConfig();assert.equal(config.provider,'suna-openai');assert.equal(config.clientConfig.baseURL,'https://example.invalid/v1');
 const disk=JSON.parse(await readFile(path.join(dataDir,'runtime-model.json'),'utf8'));assert.equal(disk.apiKey,undefined);assert.equal(disk.clientConfig.apiKey,'client-secret-fixture');
 await runtime.setModelConfig({source:'client'});config=await runtime.getModelConfig();assert.equal(config.model,'client-model');assert.equal(config.hasApiKey,true);assert.deepEqual(config.models,['client-extra']);assert.equal(JSON.stringify(config).includes('client-secret-fixture'),false);
});

test('Tone client source is durable across API OAuth and DSH switches without taking DSH secrets',async t=>{
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-tone-source-'));let runtime=createDshRuntime({dataDir});
 t.after(async()=>{await runtime.close();await rm(dataDir,{recursive:true,force:true});});
 await runtime.setModelConfig({source:'client',model:'api-model',baseURL:'https://example.invalid/v1',apiKey:'client-only-fixture'});
 assert.equal((await runtime.getModelConfig()).clientSource,'client');
 await runtime.setModelConfig({source:'dsh',provider:'dsh-provider',model:'dsh-model',apiKey:'dsh-not-client'});
 let disk=JSON.parse(await readFile(path.join(dataDir,'runtime-model.json'),'utf8'));assert.equal(disk.clientSource,'client');assert.equal(disk.clientConfig.apiKey,'client-only-fixture');
 await runtime.close();runtime=createDshRuntime({dataDir});assert.equal((await runtime.getModelConfig()).clientSource,'client');
 await runtime.setModelConfig({source:'openai-auth',model:'oauth-model'});assert.equal((await runtime.getModelConfig()).clientSource,'openai-auth');
 await runtime.setModelConfig({source:'dsh',provider:'other',model:'dsh-other'});disk=JSON.parse(await readFile(path.join(dataDir,'runtime-model.json'),'utf8'));assert.equal(disk.clientSource,'openai-auth');assert.equal(disk.clientOpenAI.model,'oauth-model');assert.equal(disk.clientConfig.model,'api-model');
 await runtime.close();runtime=createDshRuntime({dataDir});assert.equal((await runtime.getModelConfig()).clientSource,'openai-auth');
 await runtime.setModelConfig({source:'client'});assert.equal((await runtime.getModelConfig()).clientSource,'client');assert.equal((await runtime.getModelConfig()).model,'api-model');
});

test('legacy saved Client selection acquires explicit Tone client source on switching to DSH',async t=>{
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-tone-legacy-'));
 await writeFile(path.join(dataDir,'runtime-model.json'),JSON.stringify({source:'openai-auth',provider:'suna-openai',model:'legacy-oauth',clientConfig:{model:'legacy-api',apiKey:'fixture-api'}}));
 const runtime=createDshRuntime({dataDir});t.after(async()=>{await runtime.close();await rm(dataDir,{recursive:true,force:true});});
 await runtime.setModelConfig({source:'dsh',model:'dsh-model'});const disk=JSON.parse(await readFile(path.join(dataDir,'runtime-model.json'),'utf8'));assert.equal(disk.clientSource,'openai-auth');assert.equal(disk.clientOpenAI.model,'legacy-oauth');assert.equal(disk.clientConfig.apiKey,'fixture-api');
});

test('DSH worker entry refuses every LLM worker before starting any runtime',async t=>{
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-tone-no-runtime-')),runtime=createDshRuntime({dataDir,runtimeDir:path.join(dataDir,'missing')});
 t.after(async()=>{await runtime.close();await rm(dataDir,{recursive:true,force:true});});
 for(const name of ['tone','emotion_update','env_update','work_memory_convolution','memory_dream','persona_dream','dream','diary','speech','associate_memory'])await assert.rejects(runtime.runWorker({name,messages:[{role:'user',content:'fixture'}]}),{code:'WORKER_CLIENT_REQUIRED'});
 assert.equal((await runtime.health()).status,'stopped');
});
