import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createCharacterLibrary } from '../src/core/character-library.mjs';
import { createCharacterResourceRoutes } from '../src/server/character-resources.mjs';

// A complete one-pixel GIF; these tests exercise a temporary HTTP host, never the running app.
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
async function fixture(t, { isClosing = () => false } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-resource-router-'));
  const valid = id => ['alice', 'bob'].includes(id);
  const library = await createCharacterLibrary({ dataDir, validateCharacter: valid });
  const calls = [];
  const bookList = kind => options => {
    if (!valid(options.characterId)) throw Object.assign(new Error('角色不存在'), { status: 404, code: 'CHARACTER_NOT_FOUND' });
    calls.push({ kind, options });
    return { items: [{ id: `${options.characterId}:${kind}`, characterId: options.characterId }], total: 1, offset: options.offset ?? 0, limit: options.limit ?? 30 };
  };
  const book = { getCharacterMemories: bookList('memories'), getCharacterDreams: bookList('dreams') };
  const writeJson = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
  const route = createCharacterResourceRoutes({ book, library, writeJson, isClosing });
  let fallbackCount = 0;
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url, 'http://localhost');
      // Mirrors the host ordering: CSRF check, resource router, then generic routes.
      if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-csrf-token'] !== 'test-token') return writeJson(res, 403, { code: 'CSRF_REJECTED' });
      if (await route(req, res, url, url.pathname)) return;
      fallbackCount++;
      writeJson(res, 404, { code: 'FALLBACK' });
    })().catch(error => writeJson(res, error.status ?? 500, { code: error.code ?? 'REQUEST_FAILED', error: error.message }));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (url, options = {}) => fetch(base + url, options);
  const post = (url, body, headers = {}) => request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': 'test-token', ...headers }, body: JSON.stringify(body) });
  return { base, book, library, calls, request, post, fallbackCount: () => fallbackCount };
}

test('memory and dream lists pass scoped numeric paging and omit absent query', async t => {
  const { request, calls } = await fixture(t);
  const memory = await request('/characters/alice/memories?source=long&offset=2&limit=7');
  assert.equal(memory.status, 200);
  assert.equal((await memory.json()).items[0].characterId, 'alice');
  assert.deepEqual(calls[0], { kind: 'memories', options: { characterId: 'alice', offset: 2, limit: 7, source: 'long' } });
  const dreams = await request('/characters/bob/dreams?query=hello%20world');
  assert.equal(dreams.status, 200);
  assert.deepEqual(calls[1], { kind: 'dreams', options: { characterId: 'bob', query: 'hello world' } });
  assert.equal((await request('/characters/missing/dreams')).status, 404);
});

test('strict pagination and query errors do not reach services or fallback routes', async t => {
  const { request, calls, fallbackCount } = await fixture(t);
  for (const query of ['offset=', 'offset=-1', 'offset=1.5', 'offset=NaN', 'offset=01', 'offset=%200', 'offset=1e2', 'offset=9007199254740992', 'offset=1000001', 'limit=0', 'limit=101', 'limit=2&limit=3', 'query=', 'query=++', 'source=invalid']) {
    const response = await request(`/characters/alice/memories?${query}`);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).code, 'INVALID_ARGUMENT');
  }
  assert.equal(calls.length, 0); assert.equal(fallbackCount(), 0);
});

test('knowledge import, full-text search, body retrieval and scope all use the real store', async t => {
  const { request, post } = await fixture(t);
  assert.equal((await (await request('/characters/alice/knowledge')).json()).total, 0);
  const response = await post('/characters/alice/knowledge', { title: 'real.txt', content: '# Title\nsearch-only-body', characterId: 'bob' });
  assert.equal(response.status, 200);
  const row = await response.json(); assert.equal(row.characterId, 'alice');
  assert.equal((await (await request('/characters/alice/knowledge?query=search-only-body')).json()).total, 1);
  assert.equal((await (await request(`/characters/alice/knowledge/${row.id}`)).json()).content, '# Title\nsearch-only-body');
  assert.equal((await request(`/characters/bob/knowledge/${row.id}`)).status, 404);
  assert.equal((await (await request('/characters/bob/knowledge')).json()).total, 0);
});

test('image routes send validated bytes, MIME and safe headers without reopening filenames', async t => {
  const { request, post, library } = await fixture(t);
  const response = await post('/characters/alice/emojis', { name: 'wave', description: 'friendly', mime: 'image/gif', data: gif.toString('base64') });
  assert.equal(response.status, 200);
  const row = await response.json(); assert.ok(!('filename' in row)); assert.ok(!('bytes' in row));
  assert.equal((await (await request('/characters/alice/emojis?query=FRIENDLY')).json()).total, 1);
  assert.equal((await request(`/characters/bob/emojis/${row.id}/image`)).status, 404);
  const resolve = library.resolveEmoji.bind(library);
  library.resolveEmoji = async input => {
    const result = await resolve(input);
    assert.deepEqual(await readFile(result.filename), result.bytes);
    await rm(result.filename); // A second read would fail: the router must use the validated bytes.
    return result;
  };
  const image = await request(`/characters/alice/emojis/${row.id}/image`);
  assert.equal(image.status, 200); assert.equal(image.headers.get('content-type'), 'image/gif');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff'); assert.equal(image.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), gif);
});

test('recognized resource routes reject unsupported methods before generic write routing', async t => {
  const { request, fallbackCount } = await fixture(t);
  for (const [url, method, allow] of [
    ['/characters/alice/memories', 'POST', 'GET'], ['/characters/alice/dreams', 'DELETE', 'GET'],
    ['/characters/alice/knowledge', 'PUT', 'GET, POST'], ['/characters/alice/emojis', 'PATCH', 'GET, POST'],
    ['/characters/alice/emojis/id','GET','PATCH, DELETE'], ['/characters/alice/knowledge/some-id', 'POST', 'GET'], ['/characters/alice/emojis/some-id/image', 'POST', 'GET'],
  ]) {
    const response = await request(url, { method, headers: { 'x-csrf-token': 'test-token' } });
    assert.equal(response.status, 405); assert.equal(response.headers.get('allow'), allow);
  }
  for (const url of ['/characters/alice/memories/bad', '/characters/alice/knowledge/id/image']) assert.equal((await request(url)).status, 404);
  assert.equal(fallbackCount(), 0);
  assert.equal((await request('/unrelated')).status, 404); assert.equal(fallbackCount(), 1);
});

test('host CSRF ordering, JSON validation and traversal errors remain explicit', async t => {
  const { request, post, library } = await fixture(t);
  const denied = await post('/characters/alice/knowledge', { title: 'denied', content: 'denied' }, { 'x-csrf-token': 'bad' });
  assert.equal(denied.status, 403); assert.equal((await library.listDocuments({ characterId: 'alice' })).total, 0);
  for (const [body, contentType, status] of [['{invalid', 'application/json', 400], ['[]', 'application/json', 400], ['{}', 'text/plain', 415]]) {
    const response = await request('/characters/alice/knowledge', { method: 'POST', headers: { 'x-csrf-token': 'test-token', 'content-type': contentType }, body });
    assert.equal(response.status, status);
  }
  assert.equal((await post('/characters/alice%2Fbob/knowledge', { title: 'no', content: 'no' })).status, 404);
  assert.equal((await request('/characters/%ZZ/memories')).status, 400);
  assert.equal((await request('/characters/alice/knowledge/..%2Fsecret')).status, 404);
});

test('upload JSON parser accepts base64 beyond 4MiB and rejects bodies above 12MiB', async t => {
  const { post } = await fixture(t);
  // GIF comment sub-blocks preserve a valid image while exercising the upload body budget.
  const blocks = [];
  for (let index = 0; index < 17000; index++) blocks.push(Buffer.concat([Buffer.from([255]), Buffer.alloc(255, 65)]));
  const large = Buffer.concat([gif.subarray(0, -1), Buffer.from([33, 254]), ...blocks, Buffer.from([0, 59])]);
  assert.ok(large.length * 4 / 3 > 4 * 1024 * 1024);
  const upload = await post('/characters/alice/emojis', { name: 'large', data: large.toString('base64'), mime: 'image/gif' });
  assert.equal(upload.status, 200);
  assert.equal((await upload.json()).size, large.length);
  const oversized = await post('/characters/alice/knowledge', { title: 'large', content: 'x'.repeat(12 * 1024 * 1024) });
  assert.equal(oversized.status, 413); assert.equal((await oversized.json()).code, 'BODY_TOO_LARGE');
});


test('closing state rejects every matched read and write before reading input or touching sources', async t => {
  let closing = false;
  const { request, post, calls, library, fallbackCount } = await fixture(t, { isClosing: () => closing });
  const doc = await library.addDocument({ characterId: 'alice', title: 'existing', content: 'existing' });
  const image = await library.addEmoji({ characterId: 'alice', name: 'existing', data: gif.toString('base64'), mime: 'image/gif' });
  closing = true;
  for (const url of ['/characters/alice/memories', '/characters/alice/dreams', '/characters/alice/knowledge', '/characters/alice/emojis', `/characters/alice/knowledge/${doc.id}`, `/characters/alice/emojis/${image.id}/image`]) {
    const response = await request(url);
    assert.equal(response.status, 503, url); assert.equal((await response.json()).code, 'SERVICE_CLOSING');
  }
  for (const kind of ['knowledge', 'emojis']) {
    const response = await request(`/characters/alice/${kind}`, { method: 'POST', headers: { 'x-csrf-token': 'test-token', 'content-type': 'text/plain' }, body: 'invalid body must never be parsed' });
    assert.equal(response.status, 503); assert.equal((await response.json()).code, 'SERVICE_CLOSING');
  }
  assert.equal(calls.length, 0); assert.equal(fallbackCount(), 0);
  assert.equal((await library.listDocuments({ characterId: 'alice' })).total, 1);
  assert.equal((await library.listEmojis({ characterId: 'alice' })).total, 1);
  closing = false;
  assert.equal((await request('/characters/alice/memories')).status, 200);
  assert.equal((await post('/characters/alice/knowledge', { title: 'open', content: 'open' })).status, 200);
});

test('source conflict status is preserved alongside real validation and missing-resource errors', async t => {
  const { request, post, book, fallbackCount } = await fixture(t);
  const bad = await post('/characters/alice/knowledge', { title: '', content: 'invalid title' });
  assert.equal(bad.status, 400); assert.equal((await bad.json()).code, 'LIBRARY_INVALID_INPUT');
  const missing = await request('/characters/alice/knowledge/00000000-0000-4000-8000-000000000000');
  assert.equal(missing.status, 404); assert.equal((await missing.json()).code, 'LIBRARY_NOT_FOUND');
  // Library imports have no update/conflict API. A source stub checks transparent error propagation.
  book.getCharacterMemories = () => { throw Object.assign(new Error('资料版本冲突'), { status: 409, code: 'VERSION_CONFLICT' }); };
  const conflict = await request('/characters/alice/memories');
  assert.equal(conflict.status, 409); assert.equal((await conflict.json()).code, 'VERSION_CONFLICT');
  assert.equal(fallbackCount(), 0);
});

test('responses expose resource projections only while preserving user-authored token text', async t => {
  const { request, post, book, library } = await fixture(t);
  const serviceSecret = 'sk-internal-service-config-do-not-expose';
  book.settings = { apiKey: serviceSecret }; library.configuration = { token: serviceSecret };
  const content = 'User documentation: token=example-token, api_key=sample-key; preserve this original text.';
  const imported = await post('/characters/alice/knowledge', { title: 'credentials example', content, settings: { apiKey: serviceSecret }, configuration: { token: serviceSecret } });
  const row = await imported.json();
  const sourceResponses = [await request('/characters/alice/memories'), await request('/characters/alice/dreams'), await request('/characters/alice/emojis'), await request('/characters/alice/knowledge'), await request(`/characters/alice/knowledge/${row.id}`)];
  for (const response of sourceResponses) {
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.ok(!raw.includes(serviceSecret)); assert.ok(!raw.includes('configuration')); assert.ok(!raw.includes('settings'));
  }
  const document = await (await request(`/characters/alice/knowledge/${row.id}`)).json();
  assert.equal(document.content, content);
});


test('closing during a slow POST body rejects the completed request without persisting data', async t => {
  let closing = false, firstCheck;
  const checked = new Promise(resolve => { firstCheck = resolve; });
  let checks = 0;
  const { base, library } = await fixture(t, { isClosing: () => { checks++; firstCheck(); return closing; } });
  const response = new Promise((resolve, reject) => {
    const req = http.request(`${base}/characters/alice/knowledge`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': 'test-token' } }, res => {
      const parts = []; res.on('data', chunk => parts.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts).toString('utf8')) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.write('{"title":"slow upload","content":"');
    void checked.then(() => {
      closing = true;
      req.end('must not persist"}');
    }).catch(reject);
  });
  const result = await response;
  assert.equal(result.status, 503); assert.equal(result.body.code, 'SERVICE_CLOSING');
  assert.equal(checks, 2, 'closing was checked both before and after the body');
  assert.equal((await library.listDocuments({ characterId: 'alice' })).total, 0);
});

test('emoji management changes role metadata, leaves bytes intact and removes just the selected entry',async t=>{
  const {request,post}=await fixture(t);
  const row=await (await post('/characters/alice/emojis',{name:'wave',description:'',mime:'image/gif',data:gif.toString('base64')})).json();
  const url='/characters/alice/emojis/'+row.id;
  const headers={'x-csrf-token':'test-token','content-type':'application/json'};
  const change={method:'PATCH',headers,body:JSON.stringify({name:'greeting',description:'hello'})};
  assert.equal((await request(url.replace('alice','bob'),change)).status,404);
  assert.equal((await (await request(url,change)).json()).name,'greeting');
  assert.deepEqual(Buffer.from(await (await request(url+'/image')).arrayBuffer()),gif);
  assert.equal((await request(url,{method:'DELETE',headers})).status,200);
  assert.equal((await request(url+'/image')).status,404);
});
