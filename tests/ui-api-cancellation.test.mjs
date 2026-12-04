import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import ts from 'typescript';
import { readFile } from 'node:fs/promises';
const source = ts.transpileModule(await readFile(new URL('../src/ui/api.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
function api(fetch) { const module = { exports: {} }; vm.runInNewContext(source, { module, exports: module.exports, fetch, Uint8Array, Blob }); return module.exports; }
test('cancellation is preserved across CSRF bootstrap and retry without changing the existing request arguments', async () => {
  const calls = [], controller = new AbortController();
  const client = api(async (url, options) => { calls.push({ url, options }); return calls.length === 1 ? Response.json({ code: 'CSRF_REQUIRED' }, { status: 403 }) : url === '/api/bootstrap' ? Response.json({ csrfToken: 'fixture' }) : Response.json({ messages: [] }); });
  await client.request('/conversations/group/media', { messageIds: ['message'] }, undefined, false, controller.signal);
  assert.deepEqual(calls.map(c => c.url), ['/api/conversations/group/media', '/api/bootstrap', '/api/conversations/group/media']); assert.ok(calls.every(c => c.options.signal === controller.signal));
  assert.equal(calls[2].options.headers['x-sandbook-csrf'], 'fixture'); assert.equal(calls[2].options.method, 'POST');
});
test('an aborted recovery propagates cancellation instead of launching an uncancelled CSRF retry', async () => {
  let calls = 0; const controller = new AbortController();
  const client = api(async (_url, options) => { calls++; if (calls === 1) { controller.abort(); return Response.json({ code: 'CSRF_REQUIRED' }, { status: 403 }); } options.signal.throwIfAborted(); assert.fail('cancelled bootstrap must not continue'); });
  await assert.rejects(client.request('/conversations/group/media', { messageIds: ['message'] }, undefined, false, controller.signal), error => error.name === 'AbortError'); assert.equal(calls, 2);
});

test('HTTP gateway errors retain their status; empty success and invalid JSON are distinguishable', async () => {
  for(const [status,body] of [[502,'<html>bad gateway</html>'],[503,null],[403,'denied']]){
    await assert.rejects(api(()=>new Response(body,{status})).request('/status'),error=>error.status===status&&error.message.includes(String(status))&&!error.message.includes('<html>'));
  }
  assert.equal(await api(()=>new Response(null,{status:204})).request('/status'),undefined);
  await assert.rejects(api(()=>new Response('<html>')).request('/status'),error=>error.code==='INVALID_RESPONSE'&&error.status===200);
});
