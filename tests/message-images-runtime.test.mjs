import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

test('message attachment scope, TTUF, test mode and revoked admission fail before starting DSH or loading bytes',async t=>{
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-message-preflight-')),runtime=createDshRuntime({dataDir,runtimeDir:path.join(dataDir,'absent')});let loads=0;
 t.after(async()=>{await runtime.close();await rm(dataDir,{recursive:true,force:true});});
 const access={characterId:'a',conversationId:'c',assertCurrent:()=>{},load:async()=>{loads++;return {images:[]};}},request={character:{id:'a'},conversation:{id:'c'},contextId:'ctx',messageImageAccess:access};
 for(const patch of [{testMode:true},{inputSource:{kind:'suna-ttuf'}}])await assert.rejects(runtime.run({...request,...patch}),{code:'IMAGE_ACCESS_DISABLED'});
 for(const patch of [{character:{id:'other'}},{conversation:{id:'other'}},{character:undefined}])await assert.rejects(runtime.run({...request,...patch}),{code:'IMAGE_ACCESS_SCOPE_MISMATCH'});
 await assert.rejects(runtime.run({...request,messageImageAccess:{...access,load:undefined}}),{code:'IMAGE_ACCESS_INVALID'});
 await assert.rejects(runtime.run({...request,messageImageAccess:{...access,assertCurrent:undefined}}),{code:'IMAGE_ACCESS_INVALID'});
 await assert.rejects(runtime.run({...request,messageImageAccess:{...access,assertCurrent:()=>{throw Error('private source reason');}}}),error=>error.code==='IMAGE_ACCESS_REVOKED'&&!error.message.includes('private'));
 await assert.rejects(runtime.run({...request,messageImageAccess:{...access,assertCurrent:async()=>{}}}),{code:'IMAGE_ACCESS_REVOKED'});
 assert.equal(loads,0);assert.equal((await runtime.health()).status,'stopped');
});

test('external vision, unknown and text-only routes reject image attachment before loading or submitting a run',async t=>{
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-message-external-')),runtime=createDshRuntime({dataDir});let loads=0,runs=0,mode='vision';
 const server=http.createServer(async(req,res)=>{
  res.setHeader('content-type','application/json');
  if(req.url==='/health')return res.end(JSON.stringify({ok:true,pluginVersion:'0.3.9',apiVersion:1,runtimeVersion:'0.2.1-rc.5'}));
  if(req.url.startsWith('/model-info?')){if(mode==='unknown'){res.statusCode=404;return res.end('{}');}return res.end(JSON.stringify({known:true,imageInput:mode==='vision',inputModalities:mode==='vision'?['text','image']:['text']}));}
  if(req.url==='/runs')runs++;res.statusCode=404;res.end('{}');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{await runtime.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dataDir,{recursive:true,force:true});});
 const discoveryFile=path.join(dataDir,'external.json');await writeFile(discoveryFile,JSON.stringify({endpoint:`http://127.0.0.1:${server.address().port}`,token:'fixture-private-connection'}));await runtime.connectExternal({discoveryFile});await runtime.setModelConfig({provider:'external',model:'model'});
 for(mode of ['vision','unknown','text'])await assert.rejects(runtime.run({contextId:'ctx',character:{id:'a'},conversation:{id:'c'},input:'synthetic',messageImageAccess:{characterId:'a',conversationId:'c',assertCurrent:()=>{},load:async()=>{loads++;return {images:[]};}}}),{code:'IMAGE_UNSUPPORTED'});
 assert.equal(loads,0);assert.equal(runs,0);
});
