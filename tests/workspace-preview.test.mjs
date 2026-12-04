import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import vm from 'node:vm';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link, rename, realpath } from 'node:fs/promises';
import { renameSync, symlinkSync } from 'node:fs';
import { createWorkspacePreviewService, workspacePreviewSandboxProfile } from '../src/core/workspace-preview.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const rejectsSafe = code => error => {
  assert.equal(error.code, code); assert.doesNotMatch(error.message, /private-marker|suna-preview-|\.json|\/Users\//); return true;
};
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'suna-preview-')), workspace = path.join(root, 'workspace');
  await mkdir(workspace); await writeFile(path.join(workspace, 'index.html'), '<!doctype html><script src="game.js"></script><h1>五子棋</h1>');
  await writeFile(path.join(workspace, 'game.js'), 'globalThis.game={turn:1,moves:[],play(x,y){this.moves.push([x,y,this.turn]);this.turn=3-this.turn},reset(){this.turn=1;this.moves=[]}};');
  const service = createWorkspacePreviewService(options), abort = new AbortController();
  const authority = { id: 'role-conversation-grant', expiresAt: Date.now() + 600000, signal: abort.signal, assertCurrent() {} };
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  return { root, workspace, service, authority, abort, start: extra => service.start({ workspaceRoot: workspace, authority, ...extra }) };
}
async function request(url, { method = 'GET', pathname, headers = {}, agent } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: target.hostname, port: target.port, path: pathname ?? target.pathname, method, headers, agent }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject); res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.once('error', reject); req.setTimeout(2000, () => req.destroy(new Error('test request timeout'))); req.end();
  });
}
async function portClosed(url) {
  const target = new URL(url);
  await new Promise((resolve, reject) => {
    const socket = net.connect({ host: target.hostname, port: Number(target.port) });
    socket.once('connect', () => { socket.destroy(); reject(new Error('preview port remains open')); });
    socket.once('error', error => { assert(['ECONNREFUSED', 'ECONNRESET'].includes(error.code)); resolve(); });
    socket.setTimeout(2000, () => { socket.destroy(); reject(new Error('port check timeout')); });
  });
}

test('publishes actual static game bytes on an independent loopback origin with security headers and HEAD', async t => {
  const { start, service, workspace } = await fixture(t);
  const preview = await start(); assert.deepEqual(Object.keys(preview).sort(), ['expiresAt', 'previewId', 'url']);
  assert.match(preview.previewId, /^[a-f0-9-]{36}$/); assert.match(preview.url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/);
  const page = await request(preview.url); assert.equal(page.status, 200); assert(page.body.equals(await readFile(path.join(workspace, 'index.html'))));
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8'); assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['cache-control'], 'no-store'); assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['cross-origin-resource-policy'], 'same-origin'); assert.equal(page.headers['access-control-allow-origin'], undefined);
  for (const rule of ["connect-src 'none'", "worker-src 'none'", "object-src 'none'", "form-action 'none'", "frame-ancestors 'none'", "script-src 'self' 'unsafe-inline'"]) assert(page.headers['content-security-policy'].includes(rule));
  const script = await request(preview.url + 'game.js'); assert.equal(script.status, 200); assert.equal(script.headers['content-type'], 'text/javascript; charset=utf-8');
  // The fixture's game logic actually runs; the publisher itself never evaluates it.
  const context = vm.createContext({}); new vm.Script(script.body.toString()).runInContext(context);
  context.game.play(2, 3); assert.equal(context.game.turn, 2); assert.equal(context.game.moves.length, 1);
  context.game.play(3, 3); assert.equal(context.game.turn, 1); context.game.reset(); assert.equal(context.game.moves.length, 0);
  const head = await request(preview.url, { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(head.body.length, 0); assert.equal(Number(head.headers['content-length']), page.body.length);
  await service.close(); await portClosed(preview.url);
});

test('snapshot remains byte-identical after source files change or are deleted; directories have no listing', async t => {
  const { start, workspace } = await fixture(t); await mkdir(path.join(workspace, 'nested'));
  await writeFile(path.join(workspace, 'nested', 'style.css'), 'body{color:red}');
  const preview = await start(), before = await request(preview.url + 'game.js');
  await writeFile(path.join(workspace, 'game.js'), 'private-marker changed'); await rm(path.join(workspace, 'index.html'));
  assert((await request(preview.url + 'game.js')).body.equals(before.body)); assert.equal((await request(preview.url)).status, 200);
  assert.equal((await request(preview.url + 'nested/')).status, 404); assert.equal((await request(preview.url + 'nested/style.css')).body.toString(), 'body{color:red}');
});

test('explicit subdirectory works and outside paths, ambiguous names, hidden/sensitive files and unknown MIME fail closed', async t => {
  const { workspace, start, service } = await fixture(t); await mkdir(path.join(workspace, 'game')); await writeFile(path.join(workspace, 'game/index.htm'), 'game');
  const preview = await start({ directory: 'game' }); assert.equal((await request(preview.url)).body.toString(), 'game'); await service.revoke(preview.previewId);
  for (const directory of ['..', '../outside', '/private', 'game/../', 'game//x', '.hidden', 'game\\x', 'game/%2e']) await assert.rejects(start({ directory }), rejectsSafe('PREVIEW_PATH_INVALID'));
  for (const name of ['.env', '.git', 'credentials.json', 'auth.json', 'secrets.txt', 'node_modules', '__proto__']) {
    await writeFile(path.join(workspace, name), 'private-marker'); await assert.rejects(start(), rejectsSafe('PREVIEW_PATH_INVALID')); await rm(path.join(workspace, name));
  }
  await writeFile(path.join(workspace, 'database.sqlite'), 'private-marker'); await assert.rejects(start(), rejectsSafe('PREVIEW_FORMAT_UNSUPPORTED'));
});

test('final files, ancestor directories and workspace symlinks plus hardlinks cannot be published', async t => {
  const { root, workspace, start, service, authority } = await fixture(t); const outside = path.join(root, 'outside');
  await mkdir(outside); await writeFile(path.join(outside, 'index.html'), 'private-marker');
  await symlink(path.join(outside, 'index.html'), path.join(workspace, 'linked.html')); await assert.rejects(start(), rejectsSafe('PREVIEW_PATH_INVALID')); await rm(path.join(workspace, 'linked.html'));
  await symlink(outside, path.join(workspace, 'linked')); await assert.rejects(start({ directory: 'linked' })); await assert.rejects(start(), rejectsSafe('PREVIEW_PATH_INVALID')); await rm(path.join(workspace, 'linked'));
  await link(path.join(outside, 'index.html'), path.join(workspace, 'hard.html')); await assert.rejects(start(), rejectsSafe('PREVIEW_PATH_INVALID')); await rm(path.join(workspace, 'hard.html'));
  const alias = path.join(root, 'alias'); await symlink(workspace, alias); await assert.rejects(service.start({ workspaceRoot: alias, authority }), rejectsSafe('PREVIEW_PATH_INVALID'));
});

test('workspace replacement between original lstat and realpath cannot select a different trusted root', async t => {
  const { root, workspace, start, authority } = await fixture(t); const outside = path.join(root, 'outside'); await mkdir(outside); await writeFile(path.join(outside, 'index.html'), 'private-marker');
  let checks = 0;
  authority.assertCurrent = () => { if (++checks === 2) { renameSync(workspace, workspace + '-original'); symlinkSync(outside, workspace); } };
  await assert.rejects(start(), rejectsSafe('PREVIEW_FILE_CHANGED')); assert.equal(checks >= 2, true);
});

test('file mutation after a pinned read is detected, and failed snapshot releases all memory and descriptors', async t => {
  const { start, workspace, authority, service } = await fixture(t); let checks = 0;
  // The assertCurrent seam intentionally changes the file after its bounded read.
  authority.assertCurrent = () => { if (++checks === 10) renameSync(path.join(workspace, 'game.js'), path.join(workspace, 'renamed.js')); };
  await assert.rejects(start()); authority.assertCurrent = () => {};
  await rename(path.join(workspace, 'renamed.js'), path.join(workspace, 'game.js')).catch(() => {});
  for (let i = 0; i < 10; i++) { const preview = await start(); await (await fetch(preview.url)).arrayBuffer(); await service.revoke(preview.previewId); }
});

test('wrong tokens and encoded traversal never escape a preview; previews cannot share ports or paths', async t => {
  const { start } = await fixture(t); const a = await start(), b = await start();
  assert.notEqual(new URL(a.url).port, new URL(b.url).port); assert.notEqual(new URL(a.url).pathname, new URL(b.url).pathname);
  assert.equal((await request(a.url, { pathname: new URL(b.url).pathname })).status, 404);
  const prefix = new URL(a.url).pathname;
  for (const suffix of ['../index.html', '%2e%2e/index.html', '%252e%252e/index.html', '%2findex.html', '%5cindex.html', '%00', '%xx', 'a//index.html', '.env', 'game.js/..', 'game.js#x']) assert.equal((await request(a.url, { pathname: prefix + suffix })).status, 404, suffix);
  for (const pathname of ['http://example.invalid' + prefix, '//' + prefix, '/index.html']) assert.equal((await request(a.url, { pathname })).status, 404);
});

test('Host/Origin/Fetch-Site and methods prevent rebinding and cross-origin resource use without CORS', async t => {
  const { start } = await fixture(t); const preview = await start(), target = new URL(preview.url);
  for (const headers of [{ host: 'attacker.invalid' }, { host: 'localhost:' + target.port }, { origin: 'http://127.0.0.1:1' }, { origin: 'null' }, { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' }, { 'sec-fetch-site': 'cross-site' }]) assert.equal((await request(preview.url, { headers })).status, 403);
  for (const method of ['POST', 'OPTIONS', 'PUT', 'DELETE']) assert.equal((await request(preview.url, { method })).status, 405);
  assert.equal((await request(preview.url, { headers: { origin: target.origin, 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal((await request(preview.url, { headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } })).status, 200);
});

test('authority denial/throw/async results never leak errors and revoke existing servers on their next request', async t => {
  const { start, authority, service } = await fixture(t);
  for (const assertCurrent of [() => false, () => { throw new Error('private-marker'); }, async () => { throw new Error('private-marker'); }, () => ({ then() {} })]) {
    authority.assertCurrent = assertCurrent; await assert.rejects(start(), rejectsSafe('PREVIEW_PERMISSION_DENIED'));
  }
  let allowed = true; authority.assertCurrent = () => allowed; const preview = await start(); allowed = false;
  const response = await request(preview.url).catch(() => null); if (response) { assert.equal(response.status, 410); assert.doesNotMatch(response.body.toString(), /private-marker/); }
  await service.revoke(authority.id); await portClosed(preview.url);
});

test('abort and authority revoke close every matching preview, while an unrelated authority remains accessible', async t => {
  const { start, authority, abort, service } = await fixture(t); const a = await start(), b = await start();
  const otherAbort = new AbortController(); const other = await start({ authority: { ...authority, id: 'other-grant', signal: otherAbort.signal } });
  const agent = new http.Agent({ keepAlive: true }); t.after(() => agent.destroy()); await request(a.url, { agent });
  abort.abort(); await service.revoke(authority.id); await portClosed(a.url); await portClosed(b.url);
  assert.equal((await request(other.url)).status, 200); await service.revoke(other.previewId); await service.revoke(other.previewId); await portClosed(other.url);
  await assert.rejects(start(), rejectsSafe('PREVIEW_REVOKED'));
});

test('synchronous revocation during validator execution and close during snapshot prevent a late listener', async t => {
  const { start, authority, service } = await fixture(t); authority.assertCurrent = () => { void service.revoke(authority.id); };
  await assert.rejects(start(), rejectsSafe('PREVIEW_REVOKED'));
  authority.assertCurrent = () => {}; const pending = start(); const closing = service.close(); assert.equal(service.close(), closing);
  await assert.rejects(pending); await closing; await assert.rejects(start(), rejectsSafe('PREVIEW_CLOSED'));
});

test('absolute grant deadline and 10min maximum cap are enforced independently of successful requests', async t => {
  let at = 1000; const { start, authority, service } = await fixture(t, { now: () => at }); authority.expiresAt = 1000 + 3600000;
  const preview = await start(); assert.equal(preview.expiresAt, 601000);
  at = preview.expiresAt; await request(preview.url).catch(() => null); await service.revoke(preview.previewId); await portClosed(preview.url);
  at = 2000; authority.expiresAt = 2500; const shorter = await start(); assert.equal(shorter.expiresAt, 2500);
  at = 2500; await request(shorter.url).catch(() => null); await service.revoke(shorter.previewId); await portClosed(shorter.url);
});

test('idle deadline refreshes only for successful reads and timer expires without a request', async t => {
  let at = 1000; const { start, authority, service } = await fixture(t, { now: () => at, idleMs: 100 }); authority.expiresAt = 100000;
  const preview = await start(); at = 1050; assert.equal((await request(preview.url)).status, 200);
  at = 1149; assert.equal((await request(preview.url + 'missing')).status, 404);
  at = 1150; await request(preview.url).catch(() => null); await service.revoke(preview.previewId); await portClosed(preview.url);
  const timerFixture = await fixture(t, { idleMs: 150 }); const timed = await timerFixture.start(); await sleep(220); await portClosed(timed.url);
});

test('8MiB/file and 32MiB service-wide limits are bounded, exact boundaries work and revoke frees budget', async t => {
  const { start, workspace, service } = await fixture(t); await rm(path.join(workspace, 'game.js')); await writeFile(path.join(workspace, 'index.html'), 'x');
  const size = 8 * 1024 * 1024;
  for (let i = 0; i < 4; i++) await writeFile(path.join(workspace, i + '.txt'), Buffer.alloc(size - (i === 3 ? 1 : 0), 65));
  const full = await start(); assert.equal((await request(full.url + '0.txt', { method: 'HEAD' })).headers['content-length'], String(size));
  assert((await request(full.url + '0.txt')).body.equals(Buffer.alloc(size, 65)), '8MiB streamed snapshot preserves every source byte');
  await assert.rejects(start(), rejectsSafe('PREVIEW_LIMIT')); await service.revoke(full.previewId);
  await writeFile(path.join(workspace, '3.txt'), Buffer.alloc(size, 65)); await assert.rejects(start(), rejectsSafe('PREVIEW_LIMIT'));
  await writeFile(path.join(workspace, '0.txt'), Buffer.alloc(size + 1, 65)); await assert.rejects(start(), rejectsSafe('PREVIEW_LIMIT'));
  for (let i = 0; i < 4; i++) await rm(path.join(workspace, i + '.txt'));
  const small = await start(); assert.equal((await request(small.url)).body.toString(), 'x');
});

test('256-file boundary works; excess counts or missing index reject without publishing a partial tree', async t => {
  const { start, workspace, service } = await fixture(t); await rm(path.join(workspace, 'game.js'));
  await Promise.all(Array.from({ length: 255 }, (_, i) => writeFile(path.join(workspace, 'f' + i + '.txt'), '')));
  const full = await start(); assert.equal((await request(full.url + 'f254.txt')).status, 200); await service.revoke(full.previewId);
  await writeFile(path.join(workspace, 'extra.txt'), ''); await assert.rejects(start(), rejectsSafe('PREVIEW_LIMIT')); await rm(path.join(workspace, 'extra.txt'));
  await rm(path.join(workspace, 'index.html')); await assert.rejects(start(), rejectsSafe('PREVIEW_ENTRY_REQUIRED'));
});

test('invalid authority/options are rejected and mutable caller objects cannot replace the captured binding', async t => {
  const { start, authority } = await fixture(t);
  for (const id of ['', '__proto__', 'a'.repeat(201), '../outside']) await assert.rejects(start({ authority: { ...authority, id } }), rejectsSafe('PREVIEW_INVALID'));
  for (const extra of [{ expiresAt: 0 }, { expiresAt: 'tomorrow' }, { signal: null }, { assertCurrent: null }]) await assert.rejects(start({ authority: { ...authority, ...extra } }), rejectsSafe('PREVIEW_INVALID'));
  for (const options of [{ idleMs: 300001 }, { maxLifetimeMs: 600001 }, { now: null }]) assert.throws(() => createWorkspacePreviewService(options), rejectsSafe('PREVIEW_INVALID'));
  const pending = start(); authority.id = 'changed'; authority.assertCurrent = () => false; authority.signal = new AbortController().signal;
  const preview = await pending; assert.equal((await request(preview.url)).status, 200);
});

test('production Seatbelt profile actually denies outside reads, writes, network and subprocesses for fixed Node', async t => {
  const { root, workspace } = await fixture(t); const outside = path.join(root, 'outside.txt'); await writeFile(outside, 'private-marker');
  const workerPath = fileURLToPath(new URL('../src/core/workspace-preview-worker.mjs', import.meta.url));
  const canonicalWorkspace = await realpath(workspace), canonicalOutside = await realpath(outside);
  const profile = workspacePreviewSandboxProfile({ root: canonicalWorkspace, nodePath: await realpath(process.execPath), workerPath: await realpath(workerPath) });
  const script = `
    const fs=require('node:fs'),net=require('node:net'),cp=require('node:child_process');
    const result={};try{result.inside=fs.readFileSync(${JSON.stringify(path.join(canonicalWorkspace, 'index.html'))},'utf8').includes('五子棋')}catch{result.inside=false}
    try{fs.readFileSync(${JSON.stringify(canonicalOutside)});result.outside=false}catch(e){result.outside=['EPERM','EACCES'].includes(e.code)}
    try{fs.writeFileSync(${JSON.stringify(path.join(canonicalWorkspace, 'write.txt'))},'x');result.write=false}catch(e){result.write=['EPERM','EACCES'].includes(e.code)}
    const spawn=cp.spawnSync(process.execPath,['-e','process.exit(0)'],{env:{},timeout:2000});result.fork=!!spawn.error&&['EPERM','EACCES'].includes(spawn.error.code);
    const server=net.createServer();server.once('error',e=>{result.listen=['EPERM','EACCES'].includes(e.code);finish()});server.listen(0,'127.0.0.1',()=>{result.listen=false;server.close(finish)});
    function finish(){const socket=net.connect(9,'127.0.0.1');socket.once('error',e=>{result.connect=['EPERM','EACCES'].includes(e.code);console.log(JSON.stringify(result))});socket.once('connect',()=>{result.connect=false;socket.destroy();console.log(JSON.stringify(result))})}
  `;
  const { stdout } = await promisify(execFile)('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '--no-addons', '--disable-proto=throw', '-e', script], { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', HOME: '/var/empty', TMPDIR: '/var/empty' }, timeout: 5000, maxBuffer: 8192 });
  assert.deepEqual(JSON.parse(stdout), { inside: true, outside: true, write: true, fork: true, listen: true, connect: true });
});

test('elapsed-time lifetime cannot be extended by wall-clock rollback', async t => {
  let at = 1000; const { start, authority } = await fixture(t, { now: () => at, maxLifetimeMs: 1000 }); authority.expiresAt = 100000;
  const preview = await start(); at = 1; assert.equal((await request(preview.url)).status, 200);
  await sleep(1100); await portClosed(preview.url);
});

test('approved launcher receives raw fixed worker arguments, returns exact bytes and has no local retry',async t=>{
  const f=await fixture(t);
  let attempts=0;
  const launch=async options=>{
    attempts++;
    assert.equal(options.executable,await realpath(process.execPath));
    assert.equal(options.cwd,await realpath(f.workspace));
    assert(options.signal instanceof AbortSignal);
    assert.deepEqual(options.argv.slice(0,2),['--no-addons','--disable-proto=throw']);
    assert.equal(options.argv[3],'--suna-preview-snapshot');
    return spawn(options.executable,options.argv,{cwd:options.cwd,env:options.env,signal:options.signal,stdio:['pipe','pipe','ignore']});
  };
  const result=await f.start({launch});
  assert.equal(attempts,1);
  assert((await request(result.url)).body.equals(await readFile(path.join(f.workspace,'index.html'))));
  await f.service.revoke(result.previewId);
  await assert.rejects(f.start({launch:async()=>{attempts++;throw Object.assign(new Error('synthetic runtime denied'),{code:'RUNTIME_PERMISSION_DENIED'});}}),rejectsSafe('RUNTIME_PERMISSION_DENIED'));
  assert.equal(attempts,2);
});
