import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWebsearchService, TAVILY_SEARCH_ENDPOINT } from '../src/core/websearch.mjs';
import { createWebAccessService } from '../src/core/web-access.mjs';
import { createBookServer } from '../src/server.mjs';

const KEY = 'tvly-local-fixture-secret-never-send-outside-loopback';
async function temp(t, beforeRemove) { const root = await mkdtemp(path.join(tmpdir(), 'suna-search-')); t.after(async () => { await beforeRemove?.(); await rm(root, { recursive: true, force: true }); }); return root; }
async function provider(t, handler) {
  const calls = [], sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const call = { url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }; calls.push(call);
    await handler(req, res, call);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { calls, url, fetchImpl: (endpoint, options) => { assert.equal(endpoint, TAVILY_SEARCH_ENDPOINT); assert.equal(options.redirect, 'manual'); return fetch(url + '/search', options); } };
}
const json = (res, value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
async function enabled(t, options = {}) { const service = await createWebsearchService({ dataDir: await temp(t), ...options }); t.after(() => service.close()); await service.updateSettings({ operation: 'search', action: 'add', provider: 'tavily', apiKey: KEY, enabled: true, expectedVersion: 0 }); return service; }
async function until(check) { for (let n = 0; n < 150; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.fail('state did not settle'); }

test('search settings are versioned, atomic, write-only and privately persistent', async t => {
  const dataDir = await temp(t), service = await createWebsearchService({ dataDir }); t.after(() => service.close());
  assert.equal(createWebsearchService, createWebAccessService, 'legacy imports must use the same service implementation');
  const initial = service.status(); assert.equal(initial.schemaVersion, 4); assert.equal(initial.version, 0);
  for (const operation of ['search', 'fetch']) { assert.deepEqual(initial.operations[operation].order, []); assert.deepEqual(initial.operations[operation].providers, []); assert.equal(initial.operations[operation].enabled, true); assert.equal(initial[operation].status, 'unconfigured'); assert.deepEqual(initial[operation].attempts, []); }
  assert.equal(initial.available, false); assert.equal(initial.fetchAvailable, false); assert.equal(initial.provider, undefined); assert.equal(initial.order, undefined);
  await assert.rejects(service.updateSettings({ operation: 'search', action: 'add', provider: 'tavily', enabled: true, expectedVersion: 0 }), { code: 'SEARCH_API_KEY_REQUIRED' }); assert.equal(service.status().version, 0);
  for (const value of [{ apiKey: '\r\nunsafe\r\nx-header:yes' }, { enabled: 'true' }, { endpoint: 'https://other.invalid' }, { provider: 'other' }, { clearApiKey: true, apiKey: KEY }, { expectedVersion: 0.5 }]) await assert.rejects(service.updateSettings({ operation: 'search', action: 'add', provider: 'tavily', expectedVersion: 0, ...value }), { code: 'INVALID_SEARCH_SETTINGS' });
  const saved = await service.updateSettings({ operation: 'search', action: 'add', provider: 'tavily', apiKey: KEY, enabled: true, expectedVersion: 0 }); assert.equal(saved.available, true); assert.doesNotMatch(JSON.stringify(saved), new RegExp(KEY));
  const filename = path.join(dataDir, 'search/settings.json'); assert.equal((await stat(filename)).mode & 0o777, 0o600); assert.equal((await stat(path.dirname(filename))).mode & 0o777, 0o700); const persisted = JSON.parse(await readFile(filename, 'utf8'));
  assert.equal(persisted.schemaVersion, 4); assert.deepEqual(persisted.operations.search.order, ['tavily']); assert.equal(persisted.operations.search.providers.tavily.apiKey, KEY); assert.equal(persisted.operations.search.providers.tavily.enabled, true); assert.deepEqual(persisted.operations.fetch.order, []); assert.equal(persisted.apiKey, undefined); assert.equal(persisted.provider, undefined);
  const concurrent = await Promise.allSettled([service.updateSettings({ operation: 'search', action: 'set-enabled', enabled: false, expectedVersion: 1 }), service.updateSettings({ operation: 'search', action: 'set-enabled', enabled: true, expectedVersion: 1 })]); assert.equal(concurrent[0].status, 'fulfilled'); assert.equal(concurrent[1].reason.code, 'VERSION_CONFLICT');
  await service.updateSettings({ operation: 'search', action: 'set-enabled', enabled: true, expectedVersion: 2 }); await service.close();
  const restored = await createWebsearchService({ dataDir }); t.after(() => restored.close()); assert.equal(restored.available, true); assert.equal(restored.status().version, 3);
  await assert.rejects(restored.updateSettings({ operation: 'search', action: 'update', provider: 'tavily', clearApiKey: true, expectedVersion: 3 }), { code: 'SEARCH_API_KEY_REQUIRED' }); assert.equal(restored.available, true);
  await restored.updateSettings({ operation: 'search', action: 'update', provider: 'tavily', clearApiKey: true, enabled: false, expectedVersion: 3 }); assert.equal(restored.status().operations.search.providers[0].hasApiKey, false); assert.doesNotMatch(await readFile(filename, 'utf8'), new RegExp(KEY));
});

test('real HTTP provider request uses Bearer POST and bounded r601 result contract', async t => {
  const published = 'Tue, 11 Mar 2025 17:00:00 GMT';
  const upstream = await provider(t, (_req, res) => json(res, { results: [
    { title: 'bad protocol', url: 'javascript:alert(1)', content: 'bad' }, { title: 'credential', url: `https://user:${KEY}@example.test`, content: 'bad' },
    { title: 'query secret', url: `https://example.test/?q=${encodeURIComponent(KEY)}`, content: 'bad' }, { title: 'token', url: 'https://example.test/?access_token=secret', content: 'bad' },
    ...Array.from({ length: 8 }, (_, n) => ({ title: `title ${n} ${KEY}`, url: `https://example.test/${n}`, content: `summary ${KEY}`, ...(n ? {} : { published_date: published }), raw_content: 'never returned' }))
  ] }));
  const service = await enabled(t, upstream); const result = await service.search({ query: ' 最新资料 ' });
  assert.equal(upstream.calls.length, 1); const call = upstream.calls[0], body = JSON.parse(call.body);
  assert.equal(call.headers.authorization, `Bearer ${KEY}`); assert.equal(call.headers['content-type'], 'application/json');
  assert.deepEqual(body, { query: '最新资料', topic: 'general', search_depth: 'basic', max_results: 5, include_published_date: true, include_answer: false, include_raw_content: false, include_images: false, auto_parameters: false });
  assert.equal(body.api_key, undefined); assert.equal(result.source, 'tavily'); assert.equal(result.query, '最新资料'); assert.equal(result.results.length, 5);
  assert.deepEqual(result.attempts, [{ provider: 'tavily', ok: true }]);
  assert.equal(service.status().search.provider, 'tavily'); assert.equal(service.status().search.status, 'connected');
  assert.equal(result.results[0].published_date, published); assert.equal(result.results[1].published_date, null); assert.equal(result.results[0].title, 'title 0 [已隐藏]');
  assert.deepEqual(Object.keys(result.results[0]).sort(), ['title', 'url', 'content', 'published_date'].sort()); assert.doesNotMatch(JSON.stringify(result), new RegExp(KEY));
  for (const query of ['', '   ', null, '中'.repeat(1400)]) await assert.rejects(service.search({ query }), { code: 'INVALID_SEARCH_QUERY' }); assert.equal(upstream.calls.length, 1);
});

test('provider redirects never forward credentials and failures never expose response bodies', async t => {
  let destinationCalls = 0; const destination = await provider(t, (_req, res) => { destinationCalls++; json(res, { results: [] }); });
  let mode = 'redirect'; const upstream = await provider(t, (_req, res) => { if (mode === 'redirect') { res.writeHead(307, { location: destination.url + '/leak' }); res.end(KEY); } else json(res, { detail: `provider echoed ${KEY}` }, Number(mode)); });
  const service = await enabled(t, upstream);
  await assert.rejects(service.search({ query: 'redirect' }), { code: 'SEARCH_REDIRECT_REJECTED' }); assert.equal(destinationCalls, 0);
  for (const [status, code] of [[401, 'SEARCH_AUTH_FAILED'], [429, 'SEARCH_LIMIT_REACHED'], [500, 'SEARCH_PROVIDER_FAILED']]) { mode = String(status); await assert.rejects(service.search({ query: 'failure' }), failure => { assert.equal(failure.code, code); assert.doesNotMatch(failure.message, new RegExp(KEY)); return true; }); }
});

test('malformed and over-limit provider responses fail with safe bounded errors', async t => {
  let mode = 'json'; const upstream = await provider(t, (_req, res) => {
    if (mode === 'size-header') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': 2 * 1024 * 1024 }); res.end(); }
    else if (mode === 'size-stream') { res.writeHead(200, { 'content-type': 'application/json' }); res.write(' '.repeat(1024 * 1024)); res.end('more'); }
    else if (mode === 'mime') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(KEY); }
    else if (mode === 'shape') json(res, { results: 'invalid' });
    else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(`invalid ${KEY}`); }
  }); const service = await enabled(t, upstream);
  for (const value of ['json', 'mime', 'shape', 'size-header', 'size-stream']) { mode = value; await assert.rejects(service.search({ query: value }), { code: value.startsWith('size') ? 'SEARCH_RESPONSE_TOO_LARGE' : 'SEARCH_RESPONSE_INVALID' }); }
});

test('provider timeout, caller cancellation, disabling and close abort in-flight work', async t => {
  const upstream = await provider(t, (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders(); res.write('{"results":'); });
  const service = await enabled(t, { ...upstream, timeoutMs: 80 });
  await assert.rejects(service.search({ query: 'timeout' }), { code: 'SEARCH_TIMEOUT' });
  const abort = new AbortController(), cancelled = service.search({ query: 'cancelled' }, { signal: abort.signal }); await until(() => upstream.calls.length >= 2); abort.abort('must not echo'); await assert.rejects(cancelled, { code: 'SEARCH_CANCELLED' });
  const disabled = service.search({ query: 'disabled' }); await until(() => upstream.calls.length >= 3); await service.updateSettings({ operation: 'search', action: 'set-enabled', enabled: false, expectedVersion: service.status().version }); await assert.rejects(disabled, { code: 'SEARCH_DISABLED' });
  const captured = service.search; await assert.rejects(captured({ query: 'stale handler' }), { code: 'SEARCH_DISABLED' });
  await service.updateSettings({ operation: 'search', action: 'set-enabled', enabled: true, expectedVersion: service.status().version }); const closed = service.search({ query: 'close' }); await until(() => upstream.calls.length >= 4); const closing = service.close(); assert.equal(service.close(), closing); await assert.rejects(closed, { code: 'SEARCH_CLOSED' }); await closing;
  await assert.rejects(service.updateSettings({ operation: 'search', action: 'set-enabled', enabled: true, expectedVersion: service.status().version }), { code: 'SEARCH_CLOSED' });
});

test('HTTP settings dynamically mount the real Core handler and keep credentials out of diagnostics', async t => {
  let app; const dataDir = await temp(t, () => app?.close()), requests = [], receipts = []; let paused, resume;
  const upstream = await provider(t, (_req, res) => json(res, { results: [{ title: `echo ${KEY}`, url: 'https://example.test/source', content: `summary ${KEY}` }] }));
  const runtime = { health: async () => ({ mode: 'bundled', status: 'running' }), getModelConfig: async () => ({ model: 'isolated-fixture' }), close: async () => {}, run: async request => {
    requests.push(request);
    if (paused) { paused(); await new Promise(resolve => { resume = resolve; }); }
    if (request.tools.suna_webserach) receipts.push(await request.tools.suna_webserach({ query: '真实本地协议测试' }));
    await request.tools.send_message({ content: '通过真实服务执行边界的本地 fixture' }); return {};
  } };
  app = await createBookServer({ dataDir, port: 0, runtime, searchTransport: upstream.fetchImpl });
  let csrf = (await (await fetch(app.url + '/api/bootstrap')).json()).csrfToken;
  const request = async (url, body, method = body === undefined ? 'GET' : 'PATCH') => { const response = await fetch(app.url + '/api' + url, { method, headers: { 'content-type': 'application/json', 'x-sandbook-csrf': csrf }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: response.status, body: await response.json() }; };
  assert.equal((await request('/search/status')).body.available, false); assert.equal((await request('/snapshot')).body.capabilities.tools.includes('suna_webserach'), false);
  assert.equal((await request('/search/settings', { operation:'search',action:'add',provider:'tavily',enabled:true,expectedVersion:0 })).body.code, 'SEARCH_API_KEY_REQUIRED');
  await request('/settings', { toneEnabled: false, developerMode: true, background: { enabled: false } });
  const original = (await request('/prompts/export')).body;
  assert.equal((await request('/search/settings', { operation:'search',action:'add',provider:'tavily',apiKey: KEY, enabled: true, expectedVersion: 0 })).body.available, true);
  assert.equal((await request('/snapshot')).body.capabilities.tools.includes('suna_webserach'), true);
  assert.deepEqual((await request('/prompts/export')).body.prompts, original.prompts);
  assert.equal((await request('/conversations/welcome/messages', { text: '搜索', requestId: 'configured' }, 'POST')).status, 200); assert.equal(upstream.calls.length, 1);
  const scoped = { characterId: 'aiko', scope: 'tool', name: 'websearch' };
  const draft = (await request('/prompts/draft', { ...scoped, metadata: { enabled: false } }, 'POST')).body;
  await request('/prompts/publish', { ...scoped, expectedVersion: draft.version }, 'POST');
  await request('/conversations/welcome/messages', { text: '角色停用', requestId: 'per-character-disabled' }, 'POST'); assert.equal(requests.at(-1).tools.suna_webserach, undefined); assert.equal(upstream.calls.length, 1);
  const reenable = (await request('/prompts/draft', { ...scoped, metadata: { enabled: true } }, 'POST')).body; await request('/prompts/publish', { ...scoped, expectedVersion: reenable.version }, 'POST');
  const waiting = new Promise(resolve => { paused = resolve; });
  const pending = request('/conversations/welcome/messages', { text: '等待期间停用', requestId: 'disabled-during-run' }, 'POST'); await waiting;
  assert.equal((await request('/search/settings', { operation:'search',action:'set-enabled',enabled:false,expectedVersion:(await request('/search/status')).body.version })).body.available, false); resume(); const outcome = await pending; paused = undefined;
  assert.equal(outcome.body.runs[0].status, 'completed'); assert.deepEqual(receipts.at(-1), {ok:false,error:{code:'SEARCH_DISABLED',message:'网页服务尚未启用或配置已改变，请重新调用'},attempts:[]}); assert.equal(upstream.calls.length, 1);
  for (const endpoint of ['/search/status', '/snapshot', '/developer/diagnostics', '/developer/logs']) assert.doesNotMatch(JSON.stringify((await request(endpoint)).body), new RegExp(KEY));
  assert.equal((await request('/search/settings', { operation:'search',action:'set-enabled',enabled:true,expectedVersion:1 })).status, 409);
  await request('/search/settings', { operation:'search',action:'set-enabled',enabled:true,expectedVersion:(await request('/search/status')).body.version }); await app.close();
  app = await createBookServer({ dataDir, port: 0, runtime, searchTransport: upstream.fetchImpl }); csrf = (await (await fetch(app.url + '/api/bootstrap')).json()).csrfToken;
  assert.equal((await request('/search/status')).body.available, true); assert.equal((await request('/snapshot')).body.capabilities.tools.includes('suna_webserach'), true);
  await request('/search/settings', { operation:'search',action:'update',provider:'tavily',clearApiKey:true,enabled:false,expectedVersion:(await request('/search/status')).body.version }); assert.equal((await request('/search/status')).body.operations.search.providers[0].hasApiKey, false);
  assert.doesNotMatch(await readFile(path.join(dataDir, 'logs/server.json'), 'utf8'), new RegExp(KEY));
});

test('stored Client fetch settings remain private and cannot mount a role fetch tool',async t=>{
 let app,csrf,dispatches=0;const dataDir=await temp(t,()=>app?.close()),seen=[];
 const runtime={health:async()=>({mode:'bundled',status:'running'}),close:async()=>{},async run(req){
   seen.push(req);assert(!req.tools.suna_webfetch&&!req.tools.webfetch);await req.tools.send_message({content:'隔离验收',terminate:true});
 }};
 async function start(){app=await createBookServer({dataDir,port:0,runtime,searchTransport:async()=>{dispatches++;throw Error('old fetch transport invoked');}});
   csrf=(await(await fetch(app.url+'/api/bootstrap')).json()).csrfToken;}
 async function call(route,body,method=body===undefined?'GET':'POST'){const r=await fetch(app.url+'/api'+route,{method,headers:{'content-type':'application/json','x-sandbook-csrf':csrf},...(body===undefined?{}:{body:JSON.stringify(body)})});assert.equal(r.status,200);return r.json();}
 await start();await call('/settings',{toneEnabled:false,developerMode:true,background:{enabled:false}});
 const saved=await call('/search/settings',{operation:'fetch',action:'add',provider:'deepseek',apiKey:KEY,enabled:true,expectedVersion:0},'PATCH');
 assert(saved.fetchAvailable);assert(!JSON.stringify(saved).includes(KEY));
 await app.close();await start();assert.deepEqual(await call('/search/status'),saved);
 const result=await call('/conversations/welcome/messages',{text:'隔离验证',requestId:'retired-fetch'});
 assert.equal(result.runs[0].status,'completed');assert.equal(seen.length,1);assert.equal(dispatches,0);
 assert(!(await call('/snapshot')).capabilities.tools.includes('suna_webfetch'));
 for(const endpoint of ['/search/status','/snapshot','/developer/diagnostics','/developer/logs'])assert(!JSON.stringify(await call(endpoint)).includes(KEY));
});
