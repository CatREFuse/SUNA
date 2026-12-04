import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createPlan,runPlan,timeoutOptions} from '../scripts/test-chains.mjs';
async function fixture(t){const root=await mkdtemp(path.join(tmpdir(),'suna-chain-'));t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(path.join(root,'tests'));return root;}
test('full plan partitions every default test once and unknown changes expand scope',async t=>{
 const root=await fixture(t);for(const name of ['permission-boundary','group-example','channels-example','unknown'])await writeFile(path.join(root,'tests',name+'.test.mjs'),'');
 for(const changed of [[],['package.json'],['src/server.mjs'],['src/core/new-helper.mjs']]){
  const plan=await createPlan(root,{changed,full:true}),files=plan.chains.flatMap(c=>c.diagnostic);assert.equal(files.length,4);assert.equal(new Set(files).size,4);assert.equal(plan.scope,'all-chains');
 }
 const incremental=await createPlan(root,{changed:['src/core/group-decision-window.mjs']});assert.deepEqual(incremental.chains.map(c=>c.id),['boundary','group']);
});
test('a failed gate stops downstream, records diagnosis cost and retains failure even when diagnosis passes',async t=>{
 const root=await fixture(t),output=path.join(root,'results');
 await writeFile(path.join(root,'tests/fail.test.mjs'),"import test from 'node:test';test('fails',()=>{throw Error('retained failure')});");
 await writeFile(path.join(root,'tests/pass.test.mjs'),"import test from 'node:test';test('passes',()=>{});");
 const report=await runPlan({mode:'gate',chains:[{id:'first',gate:['tests/fail.test.mjs'],diagnostic:['tests/fail.test.mjs','tests/pass.test.mjs']},{id:'downstream',gate:['tests/pass.test.mjs'],diagnostic:[]}]},{root,output});
 assert.equal(report.exitCode,1);assert.deepEqual(report.steps.map(s=>s.phase),['gate','diagnostic']);assert(report.steps.every(s=>s.chain==='first'));assert.equal(report.steps[1].exitCode,0);assert.equal(report.durationMs,report.steps.reduce((n,s)=>n+s.durationMs,0));assert.match(await readFile(path.join(output,'1-first-gate.log'),'utf8'),/retained failure/);
});
test('timeout fails closed and never executes a later chain',async t=>{
 const root=await fixture(t);await writeFile(path.join(root,'tests/hang.test.mjs'),'setInterval(()=>{},1000);');
 const report=await runPlan({mode:'gate',chains:[{id:'hung',gate:['tests/hang.test.mjs'],diagnostic:[]},{id:'later',gate:['missing'],diagnostic:[]}]},{root,timeoutMs:100});
 assert.equal(report.exitCode,124);assert.equal(report.steps.length,1);assert.equal(report.steps[0].timedOut,true);assert.equal(report.steps[0].outcome,'timeout');
});

test('the real full plan schedules all existing test files exactly once',async()=>{
 const root=path.resolve(new URL('..',import.meta.url).pathname),plan=await createPlan(root,{full:true}),files=plan.chains.flatMap(c=>[...c.gate,...c.diagnostic.filter(f=>!c.gate.includes(f))]);
 assert.equal(files.length,plan.defaultFiles);assert.equal(new Set(files).size,plan.defaultFiles);
});

test('SIGTERM caught with real exit zero remains timeout failure and stops downstream',async t=>{
 const root=await fixture(t),output=path.join(root,'results'),node=path.join(root,'catch-term');
 await writeFile(node,`#!${process.execPath}\nprocess.on('SIGTERM',()=>{console.log('SIGTERM_EXIT_ZERO');process.exit(0)});console.log('HANDLER_READY');setInterval(()=>{},1000);\n`,{mode:0o755});
 const report=await runPlan({mode:'gate',chains:[{id:'caught',gate:['unused'],diagnostic:[]},{id:'later',gate:['must-not-run'],diagnostic:[]}]},{root,node,output,gateTimeoutMs:1500});
 console.log(await readFile(path.join(output,'1-caught-gate.log'),'utf8'));assert.equal(report.exitCode,124);assert.equal(report.steps.length,1);const step=report.steps[0];assert.equal(step.timedOut,true);assert.equal(step.rawExitCode,0);assert.equal(step.signal,null);assert.equal(step.exitCode,124);assert.equal(step.outcome,'timeout');assert.match(await readFile(path.join(output,'1-caught-gate.log'),'utf8'),/HANDLER_READY[\s\S]*SIGTERM_EXIT_ZERO/);
});
test('gate and regression limits are separate, configurable and reject timer overflow',async t=>{
 assert.deepEqual(timeoutOptions(),{gateTimeoutMs:60000,regressionTimeoutMs:600000});
 for(const value of [0,-1,1.5,NaN,Infinity,2147482648,'200'])assert.throws(()=>timeoutOptions({regressionTimeoutMs:value}),TypeError);
 const root=await fixture(t);await writeFile(path.join(root,'tests/pass.test.mjs'),"import test from 'node:test';test('pass',()=>{});");
 const report=await runPlan({mode:'full',chains:[{id:'limits',gate:['tests/pass.test.mjs'],diagnostic:['tests/pass.test.mjs','tests/other.test.mjs']}]},{root,gateTimeoutMs:500,regressionTimeoutMs:1500});
 assert.equal(report.steps[0].timeoutMs,500);assert.equal(report.steps[1].timeoutMs,1500);assert.equal(report.steps[1].outcome,'test-failure');assert.equal(report.steps[1].timedOut,false);
});
