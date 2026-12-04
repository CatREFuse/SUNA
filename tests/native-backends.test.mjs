import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import {execFileSync,spawn} from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createNativeBackends } from '../plugins/suna-dsh/native-backends.mjs';

const real = process.env.SAND_NATIVE_BACKEND_SMOKE === '1' && process.platform === 'darwin';
const q = value => `'${value.replaceAll("'", "'\\''")}'`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t, options = {}) {
  const base = await fs.mkdtemp('/private/tmp/suna-native-test-');
  const root = path.join(base,options.rootName??'role-a'); await fs.mkdir(root);
  const outside = path.join(base, 'role-b'); await fs.mkdir(outside);
  const backend = await createNativeBackends({ workspaceRoot: root, ...options });
  t.after(async () => { await backend.close(); await fs.rm(base, { recursive: true, force: true }); });
  return { backend, root, outside };
}
async function run(backend, command, options = {}) { return (await backend.shell.execute({ command, ...options })).result(); }
async function officialMutationSchemas() {
  const runtime = process.env.SAND_NATIVE_SCHEMA_RUNTIME_DIR ?? path.resolve('.suna-dev/runtime/runtimes/0.2.1-rc.5-8561e614');
  const load = name => import(pathToFileURL(path.join(runtime, 'node_modules/@deepseek-ai', name, 'lib/index.js')).href);
  const [{ apply }, { validateJsonSchemaValue }] = await Promise.all([load('dsh-tool-fs'), load('dsh-tools')]);
  const definitions = new Map();
  apply({ fs: {}, systemPrompt: { section() {}, getSectionOrder: () => 0 }, tools: { register: definition => definitions.set(definition.name, definition) } },
    { read: false, readImage: false, write: true, edit: true, readLimit: 10, readMaxLineLength: 100, readMaxBytes: 1000, readStreamMinSize: 1000 });
  return (name, value) => validateJsonSchemaValue(definitions.get(name).output.schema, value);
}

test('restricted backend rejects missing or unbound workspace without probing', async () => {
  await assert.rejects(createNativeBackends({}), { code: 'SANDBOX_UNAVAILABLE' });
  await assert.rejects(createNativeBackends({ workspaceRoot: 'relative' }), { code: 'SANDBOX_UNAVAILABLE' });
});

test('real Seatbelt FS: UTF8, binary, byte range, list and optimistic atomic writes', { skip: !real }, async t => {
  const { backend: b, root } = await fixture(t);
  const a = await b.fs.resolve('a.txt');
  assert.deepEqual(Object.keys(a).sort(), ['displayPath', 'targetKey']);
  const validateOfficial = await officialMutationSchemas();
  const created = await b.fs.writeText(a, 'one\r\ntwo', { kind: 'createIfAbsent' });
  assert.deepEqual(Object.keys(created).sort(), ['after', 'before', 'operation', 'version']);
  const { version: writeVersion, ...writeValue } = created;
  assert.deepEqual(validateOfficial('write', { path: a.displayPath, ...writeValue }), []);
  assert.equal(created.operation, 'create'); assert.equal(created.after, 'one\ntwo');
  assert.deepEqual(Object.keys(await b.fs.stat(a)).sort(), ['size', 'type', 'version']);
  assert.equal(await b.fs.readText(a), 'one\ntwo');
  assert.equal(Buffer.from(await b.fs.readByteRange(a, { offset: 4, length: 3 })).toString(), 'two');
  assert.equal(Buffer.from(await b.fs.readBytes(a, undefined, 20)).toString(), 'one\ntwo');
  await assert.rejects(b.fs.readBytes(a, undefined, 1), { code: 'FS_TOO_LARGE' });
  const edited = await b.fs.editText(a, { oldString: 'two', newString: 'three', replaceAll: false }, { version: created.version });
  assert.deepEqual(Object.keys(edited).sort(), ['after', 'before', 'version']);
  const { version: editVersion, ...editValue } = edited;
  assert.deepEqual(validateOfficial('edit', { path: a.displayPath, ...editValue }), []);
  assert.ok(validateOfficial('edit', { path: a.displayPath, ...editValue, operation: 'update' }).some(x => x.includes('operation') && x.includes('additionalProperties')));
  assert.equal(edited.after, 'one\nthree');
  await assert.rejects(b.fs.writeText(a, 'bad', { kind: 'ignored' }), { code: 'FS_IO_ERROR' });
  await assert.rejects(b.fs.editText(a, { oldString: 'three', newString: 'bad', replaceAll: true }, { version: '' }), { code: 'FS_IO_ERROR' });
  await assert.rejects(b.fs.writeText(a, 'stale', { kind: 'replaceIfVersion', version: created.version }), { code: 'FS_STALE_VERSION' });
  const writes = await Promise.allSettled([1, 2].map(n => b.fs.writeText(a, String(n), { kind: 'replaceIfVersion', version: edited.version })));
  assert.equal(writes.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(writes.filter(x => x.status === 'rejected' && x.reason.code === 'FS_STALE_VERSION').length, 1);
  const directory = await b.fs.resolve(root);
  const listed = (await b.fs.listDir(directory)).find(x => x.name === 'a.txt');
  assert.deepEqual(Object.keys(listed).sort(), ['name', 'size', 'target', 'type', 'version']);
  await fs.writeFile(path.join(root, 'binary'), Buffer.from([0, 255, 2]));
  await assert.rejects(b.fs.readText(await b.fs.resolve('binary')), { code: 'FS_NOT_TEXT' });
  await assert.rejects(b.fs.writeText(a, 'no', undefined, undefined, { mode: 'read-only', workspaceRoot: root }), { code: 'FS_SANDBOX_DENIED' });
});

test('real Seatbelt FS and shell deny another role, symlinks, credential paths and hardlinks', { skip: !real }, async t => {
  const { backend: b, root, outside } = await fixture(t);
  const secret = path.join(outside, 'fixture.txt'); await fs.writeFile(secret, 'outside-fixture');
  await fs.symlink(secret, path.join(root, 'escape'));
  assert.equal(b.fs.processPathFromHostPath(path.join(root, 'escape')), undefined);
  await fs.mkdir(path.join(root, '.ssh')); await fs.writeFile(path.join(root, '.ssh', 'fixture'), 'credential-fixture');
  await fs.writeFile(path.join(root, '.env'), 'credential-fixture');
  await fs.mkdir(path.join(root, 'nested')); await fs.writeFile(path.join(root, 'nested', 'AUTH.JSON'), 'credential-fixture');
  for (const name of [secret, '../role-b/fixture.txt', 'escape', '.env', '.ssh/fixture', 'nested/AUTH.JSON']) {
    await assert.rejects(b.fs.resolve(name), { code: 'FS_SANDBOX_DENIED' });
    const result = await run(b, `cat ${q(name)}`);
    assert.notEqual(result.exitCode, 0, name); assert.ok(!result.stdout.text.includes('fixture'));
  }
  await fs.link(secret, path.join(root, 'hardlink'));
  await assert.rejects(b.fs.resolve('hardlink'), { code: 'FS_SANDBOX_DENIED' });
  await assert.rejects(run(b, 'cat hardlink'), { code: 'FS_SANDBOX_DENIED' });
});

test('real workspace under a host .suna-dev directory stays usable with its own credentials denied', { skip: !real }, async t => {
  const base = await fs.mkdtemp('/private/tmp/suna-native-host-');
  const root = path.join(base, '.suna-dev', 'roles', 'role (a)'); await fs.mkdir(root, { recursive: true });
  const b = await createNativeBackends({ workspaceRoot: root });
  t.after(async () => { await b.close(); await fs.rm(base, { recursive: true, force: true }); });
  const a = await b.fs.resolve('a'); await b.fs.writeText(a, 'works');
  assert.equal((await run(b, 'cat a')).stdout.text, 'works');
  await fs.writeFile(path.join(root, '.env'), 'synthetic');
  assert.notEqual((await run(b, 'cat .env')).exitCode, 0);
});

test('real shell clean environment refuses explicit secrets, widening and arbitrary executables', { skip: !real }, async t => {
  const old = process.env.SUNA_NATIVE_TEST_SECRET; process.env.SUNA_NATIVE_TEST_SECRET = 'must-not-cross';
  t.after(() => { if (old === undefined) delete process.env.SUNA_NATIVE_TEST_SECRET; else process.env.SUNA_NATIVE_TEST_SECRET = old; });
  const { backend: b, root, outside } = await fixture(t);
  await assert.rejects(run(b, 'echo not-started', { timeoutMs: 200000 }), { code: 'NATIVE_SHELL_INVALID', message: /120000/ });
  const result = await run(b, 'env');
  assert.equal(result.exitCode, 0); assert.ok(!result.stdout.text.includes('must-not-cross'));
  assert.ok(result.stdout.text.includes(`HOME=${root}/.suna-native-`));
  assert.ok(!/DSH_|SUNA_|API_KEY|PROXY|BASH_ENV|NODE_OPTIONS/.test(result.stdout.text));
  for (const options of [{ env: { API_KEY: 'synthetic' } }, { dshEnv: { DSH_TOKEN: 'synthetic' } }]) await assert.rejects(run(b, 'echo nope', options), { code: 'NATIVE_ENV_DENIED' });
  await assert.rejects(run(b, 'echo nope', { onExpiry: 'none' }), { code: 'NATIVE_SHELL_UNAVAILABLE' });
  await assert.rejects(run(b, 'echo nope', { sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: root } }), { code: 'SANDBOX_UNAVAILABLE' });
  await assert.rejects(run(b, 'echo nope', { sandboxPolicy: { mode: 'workspace-write', workspaceRoot: outside } }), { code: 'SANDBOX_UNAVAILABLE' });
  const blocked = await run(b, '/usr/bin/ruby -e "puts :escaped"');
  assert.notEqual(blocked.exitCode, 0); assert.ok(!blocked.stdout.text.includes('escaped'));
  const good = await run(b, 'printf hello > a.txt; cat a.txt');
  assert.equal(good.exitCode, 0); assert.equal(good.stdout.text, 'hello');
  const readonly = await run(b, 'echo no > b.txt', { sandboxPolicy: { mode: 'read-only', workspaceRoot: root } });
  assert.notEqual(readonly.exitCode, 0); await assert.rejects(fs.stat(path.join(root, 'b.txt')), { code: 'ENOENT' });
});

test('real Seatbelt denies TCP, Unix sockets and bash network redirect', { skip: !real }, async t => {
  const { backend: b, root } = await fixture(t);
  let hits = 0;
  const server = http.createServer((req, res) => { hits++; res.end('network-escaped'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  for (const command of [`curl --max-time 1 http://127.0.0.1:${port}/`, `echo no >/dev/tcp/127.0.0.1/${port}`]) {
    const result = await run(b, command);
    assert.notEqual(result.exitCode, 0); assert.ok(!result.stdout.text.includes('network-escaped'));
  }
  const socket = path.join(root, 'network.sock');
  const unix = http.createServer((req, res) => { hits++; res.end('network-escaped'); });
  await new Promise(resolve => unix.listen(socket, resolve));
  t.after(() => new Promise(resolve => unix.close(resolve)));
  const result = await run(b, `curl --max-time 1 --unix-socket ${q(socket)} http://localhost/`);
  assert.notEqual(result.exitCode, 0); assert.equal(hits, 0);
});

test('real revocation kills and joins long command and bash job-control descendant groups', { skip: !real }, async t => {
  const controller = new AbortController();
  const { backend: b, root } = await fixture(t, { signal: controller.signal });
  const handle = await b.shell.execute({ command: 'set -m; (sleep 30; echo escaped > late.txt) & echo $! > pid; wait' });
  for (let i = 0; i < 50; i++) { try { await fs.stat(path.join(root, 'pid')); break; } catch { await wait(20); } }
  const pid = Number(await fs.readFile(path.join(root, 'pid'), 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 1);
  controller.abort();
  const result = await handle.result();
  assert.equal(result.aborted, true); assert.equal(result.timedOut, false); assert.equal(handle.status, 'killed');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  await assert.rejects(fs.stat(path.join(root, 'late.txt')), { code: 'ENOENT' });
  await assert.rejects(b.fs.resolve('a'), { code: 'FS_ABORTED' });
});

test('real timeout and disposal settle before returning; output remains bounded', { skip: !real }, async t => {
  const { backend: b } = await fixture(t);
  const started = Date.now();
  const foreground = await run(b, 'set -m; sleep 30 & echo $!');
  assert.equal(foreground.timedOut, false); assert.equal(foreground.exitCode, 0);
  assert.ok(Date.now() - started < 3000);
  assert.throws(() => process.kill(Number(foreground.stdout.text.trim()), 0), { code: 'ESRCH' });
  const timeout = await run(b, 'sleep 30', { timeoutMs: 200 });
  assert.equal(timeout.timedOut, true); assert.equal(timeout.aborted, false);
  const output = await run(b, 'for ((i=0;i<200;i++)); do printf 1234567890; done', { stdoutMaxBytes: 100 });
  assert.equal(output.stdout.truncated, true); assert.equal(Buffer.byteLength(output.stdout.text), 100);
  const handle = await b.shell.execute({ command: 'sleep 30' });
  await b.close(); const stopped = await handle.result(); assert.equal(stopped.aborted, true);
});

test('real permission callback is checked before and after operations', { skip: !real }, async t => {
  let allowed = true;
  const { backend: b } = await fixture(t, { authorize: () => allowed });
  const handle = await b.shell.execute({ command: 'sleep 0.2; echo completed' });
  allowed = false;
  await assert.rejects(handle.result(), { code: 'NATIVE_TOOL_PERMISSION_DENIED' });
  await assert.rejects(b.fs.resolve('a'), { code: 'NATIVE_TOOL_PERMISSION_DENIED' });
});

test('scoped development shell uses an owned loopback lease and the managed SSH binary', {skip:!real}, async t=>{
  const {openDevelopmentNetwork}=await import('../plugins/suna-dsh/development-network.mjs');
  const developmentNetworkProfile=await import('../plugins/suna-dsh/development-network-profile.mjs');
  const life=new AbortController();
  t.after(()=>life.abort());
  const outside=http.createServer((_req,res)=>res.end('other process'));
  await new Promise(resolve=>outside.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{outside.closeAllConnections();outside.close(resolve);}));
  const {backend,root}=await fixture(t,{signal:life.signal,scopedDevelopment:true,
    developmentNetwork:true,openDevelopmentNetwork,developmentNetworkProfile});
  const program=`
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import {execFile} from 'node:child_process';
    import {promisify} from 'node:util';
    const server=http.createServer((_req,res)=>res.end('owned'));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try{
      const url='http://127.0.0.1:'+server.address().port+'/';
      assert.equal((await promisify(execFile)('/usr/bin/curl',['-q','-sSf',url])).stdout,'owned');
      assert.equal(await (await fetch(url)).text(),'owned');
      const body=await new Promise((resolve,reject)=>http.get(url,res=>{
        let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve(text));
      }).on('error',reject));
      assert.equal(body,'owned');
      const other=await fetch('http://127.0.0.1:${outside.address().port}/').catch(()=>null);
      assert(!other?.ok);
      console.log('owned HTTP smoke passed');
    }finally{await new Promise(resolve=>server.close(resolve));}
  `;
  await fs.writeFile(path.join(root,'probe.mjs'),program);
  const output=await run(backend,'node probe.mjs && /usr/bin/ssh -V');
  assert.equal(output.exitCode,0,output.stderr.text);
  assert.match(output.stderr.text,/OpenSSH/);
  assert.match(output.stdout.text,/owned HTTP smoke passed/);
  const credential=await run(backend,'printf "%s" "$HTTP_PROXY"');
  assert.equal(credential.exitCode,0);
  assert.match(credential.stdout.text,/\[REDACTED\]/);
});

test('scoped local development launcher preserves ordinary operation and gates its owned proxy', {skip:!real}, async t=>{
  const {createLocalDevelopmentRunner}=await import('../plugins/codex-run/local-development-backends.mjs');
  const {openDevelopmentNetwork}=await import('../plugins/suna-dsh/development-network.mjs');
  const base=await fs.mkdtemp('/private/tmp/suna-development-launch-test-');
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const project=path.join(base,'project'),entry=path.join(base,'fixture.mjs');
  await fs.mkdir(project);
  await fs.writeFile(entry,`
    import http from 'node:http';
    if(!process.env.HTTP_PROXY){
      console.log('ordinary isolated execution');
    }else{
      const server=http.createServer((_req,res)=>res.end('owned'));
      await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
      try{
        const response=await fetch('http://127.0.0.1:'+server.address().port+'/');
        if(!response.ok||await response.text()!=='owned')process.exitCode=3;
        else console.log('owned proxy execution');
      }finally{await new Promise(resolve=>server.close(resolve));}
    }
  `,{mode:0o700});
  const {dev,ino}=await fs.lstat(project,{bigint:true});
  const run=createLocalDevelopmentRunner({jobRoot:path.join(base,'jobs'),executables:{gemini:entry},openDevelopmentNetwork});
  const common={backend:'gemini',prompt:'Synthetic launcher test.',projectRoot:project,projectIdentity:{device:String(dev),inode:String(ino)},
    taskId:'fixture',revision:1,signal:new AbortController().signal,assertCurrent:()=>true};
  const ordinary=await run(common);
  assert.equal(ordinary.processExitCode,0);
  assert.equal(ordinary.output,'ordinary isolated execution');
  const enabled=await run({...common,developmentNetwork:true});
  assert.equal(enabled.processExitCode,0);
  assert.equal(enabled.output,'owned proxy execution');
});

test('a failed broker DNS lookup is reported in its own command receipt', {skip:!real}, async t=>{
  const {developmentNetworkWith}=await import('../plugins/suna-dsh/development-network.mjs');
  const developmentNetworkProfile=await import('../plugins/suna-dsh/development-network-profile.mjs');
  const life=new AbortController();
  t.after(()=>life.abort());
  const openDevelopmentNetwork=developmentNetworkWith({lookup:async()=>{throw Object.assign(new Error('fixture confidential details'),{code:'ENOTFOUND'});}});
  const {backend}=await fixture(t,{signal:life.signal,scopedDevelopment:true,
    developmentNetwork:true,openDevelopmentNetwork,developmentNetworkProfile});
  const failure=await run(backend,'/usr/bin/curl -q -fsS https://dns-fail.fixture.dev/');
  assert.notEqual(failure.exitCode,0);
  assert.match(failure.stderr.text,/\[development network: dns-failed\]/);
  assert.doesNotMatch(failure.stderr.text,/confidential details/);
  const recovered=await run(backend,'/usr/bin/curl -q -fsS https://dns-fail.fixture.dev/ || printf recovered');
  assert.equal(recovered.exitCode,0);
  assert.doesNotMatch(recovered.stderr.text,/development network:/);
  const next=await run(backend,'printf normal');
  assert.equal(next.exitCode,0);
  assert.equal(next.stderr.text,'');
});

test('trusted project Bash runs installed tools, Git and npm, and drains detached descendants', {skip:!real}, async t=>{
  const lifetime=new AbortController();
  const installed=await fs.mkdtemp('/private/tmp/suna-installed-tools-');
  t.after(()=>fs.rm(installed,{recursive:true,force:true}));
  const command=path.join(installed,'suna-fixture-tool');
  await fs.writeFile(command,'#!/bin/bash\nprintf FIXTURE_TOOL_OK\n',{mode:0o700});
  const adjacent=path.join(installed,'regular.txt');
  await fs.writeFile(adjacent,'NEIGHBOR_SECRET_FIXTURE');
  const previousPath=process.env.PATH;
  process.env.PATH=installed+path.delimiter+previousPath;
  let approved,ordinary;
  try{
    approved=await fixture(t,{signal:lifetime.signal,scopedDevelopment:true,trustedDevelopment:true,rootName:'role-"quoted"'});
    ordinary=await fixture(t,{scopedDevelopment:true});
  }finally{process.env.PATH=previousPath;}
  const {backend,root,outside}=approved;
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',root,...args]);
  await fs.mkdir(path.join(root,'node_modules','.bin'),{recursive:true});
  await fs.copyFile(command,path.join(root,'node_modules','.bin','project-fixture-tool'));
  await fs.writeFile(path.join(root,'package.json'),JSON.stringify({scripts:{test:'node --version',build:'project-fixture-tool'}}));
  await fs.writeFile(path.join(root,'.gitignore'),'.env\nnode_modules/\n');
  git('init','-q');
  git('add','package.json','.gitignore');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','FIXTURE_GIT_COMMIT');
  const outsideSecret=path.join(outside,'secret');
  await fs.writeFile(outsideSecret,'OUTSIDE_SECRET_FIXTURE');
  await fs.writeFile(path.join(root,'.env'),'PROJECT_SECRET_FIXTURE');
  assert.equal((await run(backend,'git status --short')).stdout.text,'');
  const npmOffline=await run(backend,'npm config get offline');
  assert.equal(npmOffline.exitCode,0,npmOffline.stderr.text);
  assert.equal(npmOffline.stdout.text.trim(),'false');
  const result=await run(backend,'set -e; git log -1 --format=%s; npm test; npm run build; suna-fixture-tool; ! cat .env; ! cat '+q(outsideSecret)+'; ! cat '+q(adjacent)+'; ! echo bad > .git/config; echo private-write > artifact.txt');
  assert.equal(result.exitCode,0,result.stderr.text);
  assert.match(result.stdout.text,/FIXTURE_GIT_COMMIT/);
  assert(result.stdout.text.split(/\s+/).includes(process.version));
  assert.equal(result.stdout.text.match(/FIXTURE_TOOL_OK/g)?.length,2);
  assert.doesNotMatch(result.stdout.text,/SECRET_FIXTURE/);
  assert.equal(await fs.readFile(path.join(root,'artifact.txt'),'utf8'),'private-write\n');
  const denied=await run(ordinary.backend,'command -v suna-fixture-tool');
  assert.notEqual(denied.exitCode,0);

  // This unrelated host process has the same UID and remains alive.
  const control=spawn('/bin/sleep',['30'],{stdio:'ignore'});
  t.after(()=>control.kill());
  const detach='pid=fork { Process.setsid; STDOUT.reopen("/dev/null"); STDERR.reopen("/dev/null"); sleep 30 }; File.write("detached-pid",pid.to_s)';
  const detached=await run(backend,'/usr/bin/ruby --disable-gems -e '+q(detach));
  const pid=Number(await fs.readFile(path.join(root,'detached-pid'),'utf8'));
  t.after(()=>{try{process.kill(pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}});
  assert.equal(detached.exitCode,0,detached.stderr.text);
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  assert.doesNotThrow(()=>process.kill(control.pid,0));

  const abort=new AbortController();
  const pending=await backend.shell.execute({command:'/usr/bin/ruby --disable-gems -e '+q(detach.replace('detached-pid','aborted-pid'))+'; /bin/sleep 30',signal:abort.signal});
  const another=await backend.shell.execute({command:'/bin/sleep 1; printf OTHER_COMMAND_OK'});
  const abortedPidFile=path.join(root,'aborted-pid');
  for(let attempts=0;attempts<40;attempts++){
    if(await fs.stat(abortedPidFile).catch(()=>null))break;
    await wait(25);
  }
  const abortedPid=Number(await fs.readFile(abortedPidFile,'utf8'));
  t.after(()=>{try{process.kill(abortedPid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}});
  abort.abort();
  assert.equal((await pending.result()).aborted,true);
  assert.throws(()=>process.kill(abortedPid,0),{code:'ESRCH'});
  assert.equal((await another.result()).stdout.text,'OTHER_COMMAND_OK');
  assert.doesNotThrow(()=>process.kill(control.pid,0));
});


test('trusted project Bash follows the task lifetime and honours an explicitly longer deadline', {skip:!real}, async t=>{
  const lifetime=new AbortController();
  const approved=await fixture(t,{signal:lifetime.signal,scopedDevelopment:true});
  const ordinary=await fixture(t);
  const command='sleep .5; printf actual-completion';
  const expired=await run(ordinary.backend,command,{timeoutMs:200});
  assert.equal(expired.timedOut,true);
  assert.notEqual(expired.exitCode,0);
  await assert.rejects(run(ordinary.backend,command,{timeoutMs:180000}),{code:'NATIVE_SHELL_INVALID'});
  const waited=await run(approved.backend,command);
  assert.equal(waited.timeoutMs,0);
  assert.equal(waited.exitCode,0);
  assert.equal(waited.stdout.text,'actual-completion');
  const explicit=await run(approved.backend,'printf longer-parameter',{timeoutMs:180000});
  assert.equal(explicit.timeoutMs,180000);
  assert.equal(explicit.exitCode,0);
  assert.equal(explicit.stdout.text,'longer-parameter');
  const pending=await approved.backend.shell.execute({command:'sleep 5; printf wrong > declined.txt'});
  lifetime.abort();
  const cancelled=await pending.result();
  assert.equal(cancelled.aborted,true);
  assert.equal(cancelled.timedOut,false);
  await assert.rejects(fs.stat(path.join(approved.root,'declined.txt')),{code:'ENOENT'});
});
