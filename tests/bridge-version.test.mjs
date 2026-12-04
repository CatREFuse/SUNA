import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {compareBridgeVersions} from '../src/runtime/bridge-version.mjs';

test('bridge versions use strict SemVer numeric and prerelease precedence',()=>{
  assert.equal(compareBridgeVersions('0.10.0','0.2.0'),1);
  assert.equal(compareBridgeVersions('0.2.0+build.01','0.2.0'),0);
  assert.equal(compareBridgeVersions('0.2.0-rc.10','0.2.0-rc.2'),1);
  assert.equal(compareBridgeVersions('0.2.0-1','0.2.0-alpha'),-1);
  assert.equal(compareBridgeVersions('0.2.0-alpha','0.2.0-alpha.1'),-1);
  assert.equal(compareBridgeVersions('0.2.0-rc.1','0.2.0'),-1);
  for(const value of ['v0.2.0','00.2.0','0.2','0.2.0-01','0.2.0-','0.2.0+','invalid',undefined])assert.equal(compareBridgeVersions(value),null);
});

test('actual loopback health gates external connections and persisted restarts while preserving upgrade configuration',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'suna-bridge-version-')),token='isolated-test-bridge-token';
  let version='0.1.0',apiVersion=1,runCalls=0;const server=http.createServer((request,response)=>{assert.equal(request.headers.authorization,`Bearer ${token}`);response.setHeader('content-type','application/json');if(request.url==='/health'){response.end(JSON.stringify({ok:true,pluginVersion:version,apiVersion,runtimeVersion:'0.2.1-rc.2'}));return;}if(request.url==='/runs')runCalls++;response.writeHead(404);response.end('{}');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const discovery=path.join(root,'connection.json'),dataDir=path.join(root,'runtime');await writeFile(discovery,JSON.stringify({endpoint:`http://127.0.0.1:${server.address().port}`,token}),{mode:0o600});
  let runtime=createDshRuntime({projectRoot:path.resolve('.'),dataDir});
  t.after(async()=>{await runtime.close();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});});
  for(const invalid of ['0.1.9','0.2.0-rc.1','0.2.0-01','01.2.0','garbage',undefined]){version=invalid;await assert.rejects(runtime.connectExternal({discoveryFile:discovery}),error=>error.code==='BRIDGE_UPGRADE_REQUIRED'&&/升级沙之书 DSH 桥接插件/.test(error.message));const status=await runtime.health();assert.equal(status.ok,false);assert.equal(status.requiresBridgeUpgrade,true);assert.equal(status.mode,'external');}
  const saved=JSON.parse(await readFile(path.join(dataDir,'runtime-external.json'),'utf8'));assert.equal(saved.discoveryFile,discovery);assert.equal(saved.mode,'external');assert.doesNotMatch(JSON.stringify(saved),new RegExp(token));
  for(const valid of ['0.2.0','0.2.0+build.1','0.2.1-rc.1','0.10.0']){version=valid;const status=await runtime.connectExternal({discoveryFile:discovery});assert.equal(status.ok,true);assert.equal(status.pluginVersion,valid);assert.equal(status.lastError,null);}
  apiVersion=2;await assert.rejects(runtime.connectExternal({discoveryFile:discovery}),{code:'BRIDGE_PROTOCOL_UNSUPPORTED'});apiVersion=1;
  version='0.1.0';await runtime.close();runtime=createDshRuntime({projectRoot:path.resolve('.'),dataDir});
  assert.equal((await runtime.health()).requiresBridgeUpgrade,true);
  await assert.rejects(runtime.run({contextId:'must-not-start',input:'test',tools:{}}),{code:'BRIDGE_UPGRADE_REQUIRED'});assert.equal(runCalls,0);
  version='0.2.0';assert.equal((await runtime.start()).ok,true);assert.equal((await runtime.health()).requiresBridgeUpgrade,undefined);
  await runtime.stop();const stopped=await runtime.health();assert.equal(stopped.ok,false);assert.equal(stopped.status,'stopped');assert.equal(stopped.mode,'external');
});
