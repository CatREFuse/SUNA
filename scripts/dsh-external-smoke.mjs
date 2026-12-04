// Official CLI installation of an explicitly selected delivered bridge archive.
// Separate DSH_HOME/workspaces; GUI is checked over HTTP only, no window opens.
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

if(!process.argv[2]||!/^\d+\.\d+\.\d+$/.test(process.argv[3]??''))throw Error('Usage: node scripts/dsh-external-smoke.mjs /absolute/delivered-bridge.tgz expectedPluginVersion');
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const packagePath=await realpath(process.argv[2]),pluginVersion=process.argv[3];
const tgzSha256=createHash('sha256').update(await readFile(packagePath)).digest('hex');
const archiveMetadata=JSON.parse((await promisify(execFile)('/usr/bin/tar',['-xOf',packagePath,'package/package.json'])).stdout);
assert.equal(archiveMetadata.version,pluginVersion);assert.equal(archiveMetadata.name,'@suna/dsh-bridge');
for(const file of ['index.mjs','ephemeral-adapter.mjs','ttm-input.mjs'])assert(archiveMetadata.files.includes(file));
const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'sandbook-external-'+pluginVersion+'-')));
const externalHome=path.join(dataDir,'separate-installation-home'),externalWorkspace=path.join(dataDir,'external-workspace');
const node=path.join(root,'runtime/dsh/bin/node'),cli=path.join(root,'runtime/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js');
const clientData=path.join(dataDir,'client'),checks=[];
let client,child,childExit,stderr='',failure,connected;
const pass=name=>{checks.push({name,passed:true});console.log('PASS '+name);};
try{
  client=createDshRuntime({projectRoot:root,dataDir:clientData});
  await client.setModelConfig({provider:'own-fixture',model:'own-model',baseURL:'http://127.0.0.1:9/v1',apiKey:'internal-only-fixture-credential'});
  const install=await client.installExternalPlugin({dshHome:externalHome,profileName:'web',executable:node,cliPath:cli,packagePath});
  const manifest=JSON.parse(await readFile(path.join(externalHome,'profiles/web/package.json'),'utf8'));
  assert(manifest.dsh.profile.bundles.includes('@suna/dsh-bridge'));pass('official DSH plugin manager installed and activated the delivered '+pluginVersion+' archive');
  await mkdir(externalWorkspace,{recursive:true});
  // Configure only this newly created test profile, including GUI workspace.
  await writeFile(path.join(externalHome,'profiles/web/cordis.patch.yml'),JSON.stringify([{id:'web-runtime',config:{openBrowser:false,printUrl:false}},{id:'workspace-controller',config:{documentsDirectory:externalWorkspace}}]));
  child=spawn(node,['--expose-internals',cli,'--profile','web','--port','0','--no-open'],{cwd:externalWorkspace,env:{PATH:path.join(root,'runtime/dsh/bin')+path.delimiter+(process.env.PATH||''),HOME:process.env.HOME,DSH_HOME:externalHome,DSH_AGENTS_HOME:path.join(externalHome,'agents'),DSH_DISABLE_TELEMETRY:'1'},stdio:['ignore','ignore','pipe']});
  childExit=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));child.stderr.on('data',bytes=>stderr=(stderr+bytes.toString()).slice(-6000));
  let ready=false;for(let i=0;i<300;i++){if(child.exitCode!==null)throw new Error(stderr);try{await readFile(install.discoveryFile);ready=true;break;}catch{}await new Promise(resolve=>setTimeout(resolve,100));}
  assert(ready,'External plugin discovery should become available');
  connected=await client.connectExternal({discoveryFile:install.discoveryFile});assert.equal(connected.mode,'external');assert.equal(connected.pluginVersion,pluginVersion);assert(connected.capabilities.includes('ttm'));pass('external bridge health reports the delivered version and TTM capability');
  await client.setModelConfig({provider:'deepseek-official',model:'deepseek-chat',apiKey:'never-persist-this-external-key',baseURL:'http://ignored.invalid'});
  assert.equal((await client.getModelConfig()).externallyManaged,true);assert(!(await readFile(path.join(clientData,'runtime-external.json'),'utf8')).includes('key'));
  assert.equal((await client.probe()).agentCreated,true);pass('external official DSH Agent, prompt, tools and persistence probe succeeds without a model account');
  const url=await client.openGui(),auth=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(10000)});assert.equal(auth.status,303);
  const cookie=auth.headers.get('set-cookie')?.split(';')[0];assert(cookie);const clean=new URL(url);clean.search='';
  const page=await fetch(clean,{headers:{cookie},signal:AbortSignal.timeout(10000)});assert.equal(page.status,200);assert.match(await page.text(),/<html/i);pass('official external GUI authentication and HTML are readable over loopback HTTP');
  await client.close();assert.equal(child.exitCode,null);process.kill(child.pid,0);pass('disconnecting the client leaves the independently owned DSH process alive');
  client=createDshRuntime({projectRoot:root,dataDir:clientData});assert.equal((await client.getModelConfig()).externallyManaged,true);assert.equal((await client.start()).mode,'external');assert.equal((await client.probe()).agentCreated,true);
  await client.useBundled();const restored=await client.getModelConfig();assert.equal(restored.provider,'own-fixture');assert.equal(restored.model,'own-model');assert.equal(restored.baseURL,'http://127.0.0.1:9/v1');assert.equal(restored.hasApiKey,true);assert.equal(JSON.parse(await readFile(path.join(clientData,'runtime-model.json'),'utf8')).apiKey,'internal-only-fixture-credential');
  await client.close();client=createDshRuntime({projectRoot:root,dataDir:clientData});assert.equal((await client.health()).mode,'bundled');await client.connectExternal({discoveryFile:install.discoveryFile});assert.equal((await client.getModelConfig()).provider,'deepseek-official');await client.close();
  assert.equal(child.exitCode,null);pass('external route persists independently and mode round trip preserves bundled model credentials');
}catch(error){failure=error;console.error(String(error.message).replace(/([?&]token=)[^\s&]+/g,'$1[redacted]'));}
finally{
  try{await client?.close();}catch(error){failure??=error;}
  if(child&&child.exitCode===null){const timer=setTimeout(()=>child.kill('SIGKILL'),8000);child.kill('SIGTERM');await childExit;clearTimeout(timer);}
  await rm(dataDir,{recursive:true,force:true});
  await mkdir(path.join(root,'artifacts'),{recursive:true});await writeFile(path.join(root,`artifacts/dsh-external-${pluginVersion}.json`),JSON.stringify({createdAt:new Date().toISOString(),packagePath,tgzSha256,pluginVersion,runtimeVersion:connected?.runtimeVersion,installation:'Isolated independent DSH_HOME, official CLI install of the delivered TGZ',passed:!failure,checks,guiProtocolOnly:true,nativeGuiWindowTested:false,realProviderAccountsTested:false,modelCalls:0,userExistingDshModified:false,temporaryDataRemoved:true,ownedTestProcessStopped:!child||child.exitCode!==null||child.signalCode!==null,...(failure?{error:failure.message}:{})},null,2));
}
if(failure)process.exitCode=1;else console.log('PASS '+checks.length+' external DSH '+pluginVersion+' checks');
