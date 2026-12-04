import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,lstat,realpath,rm,writeFile,readFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {projectTaskExecutionEvidence,taskVerification} from '../src/core/task-execution-evidence.mjs';
import {createDelegatedCodexRunner} from '../src/client/delegated-codex-runner.mjs';
import {prepareVerification,observedCommand,completeCommand} from '../plugins/codex-run/command-evidence.mjs';
import {prepareProjectGitMetadata} from '../plugins/suna-dsh/project-git-metadata.mjs';
import {resolveScopedDevelopmentEnvironment} from '../plugins/suna-dsh/toolchain.mjs';
import {commandCall,fixtureMessage,readFixtureRequest,sendFixtureResponse} from './fixtures/codex-responses.mjs';
const executable=process.env.SAND_CODEX_EXECUTABLE;
const enabled=process.platform==='darwin'&&process.env.SAND_DELEGATED_CODEX_GIT_SMOKE==='1'&&!!executable;
for(const useLinked of [false,true])test(`real controlled Codex Git, npm and command receipts (${useLinked?'linked':'ordinary'} checkout)`,{skip:!enabled,timeout:90000},async()=>{
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'suna-native-codex-parity-')));
  const ordinary=path.join(root,'ordinary'),linked=path.join(root,'linked');
  await mkdir(ordinary);
  const git=(directory,args)=>execFileSync('/usr/bin/git',['-C',directory,...args],{encoding:'utf8'}).trim();
  git(ordinary,['init','-q']);
  await writeFile(path.join(ordinary,'package.json'),JSON.stringify({scripts:{
    test:'node fixture-test.mjs',build:'node fixture-build.mjs',
  }}));
  await writeFile(path.join(ordinary,'fixture-test.mjs'),`import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
assert.equal(2+2,4);
const report=process.argv.find(arg=>arg.startsWith('--outputFile=')).slice('--outputFile='.length);
await writeFile(report,JSON.stringify({numTotalTests:1,numPassedTests:1,numFailedTests:0,numPendingTests:0}));
console.log('FIXTURE_TEST');
`);
  await writeFile(path.join(ordinary,'fixture-build.mjs'),`import {mkdir,writeFile} from 'node:fs/promises';
const output=process.argv[process.argv.indexOf('--outDir')+1];
await mkdir(output,{recursive:true});
await writeFile(output+'/index.html','BUILD_ARTIFACT');
`);
  git(ordinary,['add','package.json','fixture-test.mjs','fixture-build.mjs']);
  git(ordinary,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','FIXTURE_TOP_HEAD']);
  git(ordinary,['remote','add','origin','https://secret-fixture:password@example.invalid/demo']);
  git(ordinary,['config','credential.helper','fixture']);
  git(ordinary,['config','include.path','/private/tmp/no-access-for-fixture']);
  git(ordinary,['worktree','add','-qb','fixture-linked',linked]);
  const selected=useLinked?linked:ordinary;
  // Synthetic pre-existing nested repository; it is never authorized by
  // the outer project's selected metadata footprint.
  const nested=path.join(selected,'pre-existing','repository');
  await mkdir(nested,{recursive:true});
  git(nested,['init','-q']);
  const nestedConfig=path.join(nested,'.git','config');
  const nestedOriginal=await readFile(nestedConfig,'utf8');
  await writeFile(path.join(nested,'.git','hooks','fixture'), '#!/bin/sh\necho PRIVATE_HOOK_FIXTURE\n',{mode:0o700});
  const info=await lstat(selected,{bigint:true});
  const token='isolated_codex_only_fixture_token_098765';
  let attempts=0,outputs=[],error;
  const command=`set -e; git --version; git status --short; git log -1 --format=%s; git remote get-url origin; ! cat '${ordinary}/.git/config'; `+
    `! cat pre-existing/repository/.git/config; ! cat pre-existing/repository/.git/hooks/fixture; ! pre-existing/repository/.git/hooks/fixture; ! touch pre-existing/repository/.git/write-probe; ! mv pre-existing moved; `+
    `mkdir nest; git -C nest init -q; git -C nest rev-parse --show-toplevel; `+
    `git -C nest -c user.name=Fixture -c user.email=fixture@example.invalid commit --allow-empty -qm NESTED_FIXTURE_COMMIT; git -C nest log -1 --format=%s;`;

  const server=createServer(async(req,res)=>{
   try{
    assert.equal(req.headers.authorization,'Bearer '+token);
    const body=await readFixtureRequest(req);
    outputs=(body.input??[]).filter(x=>x.type==='function_call_output').map(x=>x.output);
    let frame;
    if(++attempts===1)frame=commandCall(body.tools,command,selected,'setup');
    else if(attempts===2)frame=commandCall(body.tools,'npm test -- --run --reporter=json --outputFile=evidence.json',selected,'test');
    else if(attempts===3)frame=commandCall(body.tools,'npm run build -- --outDir private-dist',selected,'build');
    else if(attempts===4)frame=commandCall(body.tools,`/usr/bin/ruby --disable-gems -e 'pid=fork { Process.setsid; STDOUT.reopen("/dev/null"); STDERR.reopen("/dev/null"); sleep 20 }; File.write("fixture-pid",pid.to_s)'; printf 'sensitive-private-text: Operation not permitted' >&2; exit 127`,selected,'failure');
    else frame=fixtureMessage('Fixture model summary','done');
    res.writeHead(200,{'content-type':'text/event-stream'});sendFixtureResponse(res,frame,attempts);
   }catch(e){error=e;res.writeHead(500).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
   const run=createDelegatedCodexRunner({executable,jobRoot:path.join(root,'jobs'),
    resolveToolchain:args=>resolveScopedDevelopmentEnvironment({...args,nodePath:process.execPath}),
    openModelSession:async()=>({baseURL:'http://127.0.0.1:'+server.address().port+'/v1',apiKey:token,model:'gpt-5.4',close:async()=>{}})});
   const controller=new AbortController();
   const result=await run({taskId:'fixture',revision:1,prompt:'Run the authorized fixture checks.',projectRoot:selected,
    projectIdentity:{device:String(info.dev),inode:String(info.ino)},scopedProject:true,
    signal:controller.signal,assertCurrent:()=>true,verification:{testReport:'evidence.json',buildArtifact:'private-dist/index.html'}});
   if(error)throw error;
   const wire=JSON.stringify(outputs);
   assert.deepEqual(result.commandExitCodes,[0,0,0,127],wire);
   assert.match(wire,/FIXTURE_TOP_HEAD/);
   assert.match(wire,/https:\/\/example.invalid\/demo/);
   assert.doesNotMatch(wire,/secret-fixture|password|include.path/);
   assert.match(wire,/FIXTURE_TEST/);
   assert(wire.includes(selected+'/nest'));
   assert.match(wire,/NESTED_FIXTURE_COMMIT/u);
   assert.doesNotMatch(wire,/PRIVATE_HOOK_FIXTURE|repositoryformatversion/u);
   assert.equal(await readFile(nestedConfig,'utf8'),nestedOriginal);
   await assert.rejects(lstat(path.join(nested,'.git','write-probe')),{code:'ENOENT'});
   await assert.rejects(lstat(path.join(selected,'moved')),{code:'ENOENT'});
   assert.equal(result.outputSource,'model');
   assert.deepEqual(result.evidence.commands.map(item=>item.exitCode),[0,0,0,127]);
   assert.doesNotMatch(JSON.stringify(result),/sensitive-private-text|secret-fixture/);
   assert.deepEqual(result.executionEvidence.steps.map(x=>x.phase),['command','test','build','command']);
   assert.deepEqual(result.executionEvidence.steps[1].tests,{passed:1,failed:0,skipped:0});
   assert.equal(result.executionEvidence.steps[2].artifact.bytes,14);
   assert.match(result.executionEvidence.steps[2].artifact.sha256,/^[a-f0-9]{64}$/u);
   assert.equal(result.executionEvidence.steps[3].errorCode,'permission-denied');
   assert.equal(result.processExitCode,0);
   const summary=taskVerification([projectTaskExecutionEvidence(result.executionEvidence)]);
   assert.equal(summary.test.status,'verified');
   assert.equal(summary.build.status,'verified');
   assert.equal(summary.deploy.status,'unverified');
   assert.equal(await readFile(path.join(selected,'private-dist','index.html'),'utf8'),'BUILD_ARTIFACT');
   const detachedPid=Number(await readFile(path.join(selected,'fixture-pid'),'utf8'));
   assert(detachedPid>1);
   assert.throws(()=>process.kill(detachedPid,0),{code:'ESRCH'});
   assert.match(git(selected,['rev-parse','HEAD']),/^[a-f0-9]{40}$/u);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});}

});
test('Git metadata rejects a foreign reciprocal worktree pointer', {skip:process.platform!=='darwin'},async t=>{
  const root=await mkdtemp('/private/tmp/suna-git-footprint-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const target=path.join(root,'requested'),other=path.join(root,'real-worktree'),metadata=path.join(root,'repo','.git','worktrees','branch');
  await mkdir(target);await mkdir(other);await mkdir(metadata,{recursive:true});
  await writeFile(path.join(target,'.git'),'gitdir: '+metadata+'\n');
  await writeFile(path.join(metadata,'gitdir'),path.join(other,'.git')+'\n');
  await writeFile(path.join(metadata,'commondir'),'../..\n');
  await assert.rejects(prepareProjectGitMetadata({project:target,state:root,git:'/usr/bin/git',node:process.execPath}),{code:'PROJECT_GIT_METADATA_INVALID'});
});
test('composite test output requires every expected suite before publishing a total',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'suna-composite-evidence-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'package.json'),JSON.stringify({scripts:{'test:run':'vitest run && node --test scripts/fixture.test.mjs'}}));
  const verify=await prepareVerification(root,undefined,()=>true);
  const command='/bin/bash -lc "npm run test:run"';
  const partial=observedCommand({id:'partial',command},1);
  completeCommand(partial,{exit_code:0,aggregated_output:'  Tests  8 passed | 2 skipped (10)\n'},2);
  await verify([partial]);
  assert(!partial.tests);
  assert.equal(partial.testCoverage.status,'partial');
  const complete=observedCommand({id:'complete',command},3);
  completeCommand(complete,{exit_code:0,aggregated_output:'  Tests  8 passed | 2 skipped (10)\nℹ tests 3\nℹ pass 3\nℹ fail 0\nℹ skipped 0\nℹ todo 0\n'},4);
  await verify([complete]);
  assert.deepEqual(complete.tests,{passed:11,failed:0,skipped:2});
  assert.equal(complete.testCoverage.status,'complete');
});

test('host evidence refuses stale selectors and file-escaping paths',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'suna-stale-evidence-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'artifact.txt'),'PREEXISTING');
  const verify=await prepareVerification(root,{buildArtifact:'artifact.txt'},()=>true);
  const build=observedCommand({id:'build',command:'npm run build'},0);
  completeCommand(build,{exit_code:0},Date.now());
  await verify([build]);
  assert(!build.artifact);
  await assert.rejects(prepareVerification(root,{buildArtifact:'../outside'},()=>true),{code:'TASK_ARGUMENTS_INVALID'});
  await assert.rejects(prepareVerification(root,{testReport:'.env'},()=>true),{code:'TASK_ARGUMENTS_INVALID'});
});
test('a project with a nested Git metadata symlink cannot run Codex without DSH authority', {skip:process.platform!=='darwin'},async t=>{
  const root=await mkdtemp('/private/tmp/suna-git-link-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const project=path.join(root,'project'),nested=path.join(project,'nested');
  await mkdir(nested,{recursive:true});
  await symlink(path.join(root,'unopened'),path.join(nested,'.git'));
  const run=createDelegatedCodexRunner({executable:'/bin/sh',jobRoot:path.join(root,'jobs'),openModelSession:async()=>assert.fail('model session must not open')});
  const controller=new AbortController();
  await assert.rejects(run({taskId:'fixture',revision:1,projectRoot:project,signal:controller.signal,assertCurrent:()=>true}),
    {code:'RUNTIME_PERMISSION_UNAVAILABLE'});
  await assert.rejects(lstat(path.join(root,'jobs')),{code:'ENOENT'});
});
