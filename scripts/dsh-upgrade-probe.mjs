import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-upgrade-probe-'));
const runtime=createDshRuntime({projectRoot:process.cwd(),dataDir,runtimeDir:process.argv[2]});
const report={passed:false};
try {
 const health=await runtime.start();assert.equal(health.version,'0.2.2-rc.1');
 const catalog=await runtime.getRuntimePermissionCatalog();assert.equal(catalog.status,'connected');assert(catalog.options.some(option=>option.value==='auto'));
 const probe=await runtime.probe();assert.deepEqual(probe.tools,['no_reply','send_message']);
 const gui=await runtime.openGui();const first=await fetch(gui,{redirect:'manual'});assert.equal(first.status,303);const cookie=first.headers.get('set-cookie');assert(cookie);const clean=new URL(gui);clean.search='';const page=await fetch(clean,{headers:{cookie:cookie.split(';')[0]}});assert(page.ok);assert.match(await page.text(),/<html/);
 Object.assign(report,{passed:true,version:health.version,probeTools:probe.tools,guiAuthentication:true,capabilities:health.capabilities,permissionCatalog:catalog,modelCalls:0});
} catch(error){report.error=String(error.stack??error);process.exitCode=1;}
finally{await runtime.close();await rm(dataDir,{recursive:true,force:true});report.temporaryDataRemoved=true;await writeFile(process.argv[3],JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));}
