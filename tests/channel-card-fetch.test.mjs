import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { validateCardURL, extractCardPage, fetchCardPage, resolveCardDNS } from '../src/server/channel-card-fetch.mjs';
const lookup = async () => [{ address: '1.2.3.4', family: 4 }];
function transport(responses, seen = []) { return (url, options, callback) => {
  seen.push({ url: String(url), options }); const req = new EventEmitter();
  req.end = () => queueMicrotask(() => { const value = responses.shift(); if (value instanceof Error) { req.emit('error', value); return; }
    const res = Readable.from(value.chunks ?? [Buffer.from(value.text ?? '<html><title>标题</title><main>正文</main></html>')]);
    res.statusCode = value.status ?? 200; res.headers = value.headers ?? { 'content-type': 'text/html; charset=utf-8' }; callback(res);
  }); return req;
}; }

test('public URL policy blocks local, credentialed, alternate-port and non-web schemes before networking', () => {
  for (const url of ['file:///tmp/a', 'data:text/html,secret', 'javascript:alert(1)', 'http://localhost/a', 'http://127.1/', 'http://0x7f000001/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'https://user:password@example.com/', 'https://example.com:444/a', 'https://example.local/a', 'https://example.com./', 'https://example.com/a\n']) assert.throws(() => validateCardURL(url), url);
  assert.equal(validateCardURL('https://example.com/a#hash').href, 'https://example.com/a');
});

test('page extraction keeps title and main text, removes executable/navigation content, never executes HTML', () => {
  const out = extractCardPage('<title>A &amp; B</title><body><nav>menu</nav><script>steal()</script><main><h1>标题</h1><p>重要 &#x5185;&#23481;</p><img src="file:///secret"></main><footer>footer</footer></body>');
  assert.deepEqual(out, { title: 'A & B', text: '标题 重要 内容' });
  assert.equal(extractCardPage('x'.repeat(10000), 'text/plain').text.length, 6000);
});

test('DNS address pinning keeps TLS hostname and each redirect is revalidated without cookies/credentials', async () => {
  const seen = [], domains = [];
  const page = await fetchCardPage('https://short.example/a', { lookup: async host => { domains.push(host); return lookup(); }, request: transport([{ status: 302, headers: { location: 'https://final.example/b' } }, {}], seen) });
  assert.deepEqual(domains, ['short.example', 'final.example']); assert.equal(page.url, 'https://final.example/b'); assert.equal(page.text, '正文');
  assert.equal(seen[0].options.agent, false); assert.equal(new URL(seen[0].url).hostname, 'short.example');
  seen[0].options.lookup('short.example', {}, (error, address, family) => { assert.equal(error, null); assert.equal(address, '1.2.3.4'); assert.equal(family, 4); });
  assert.equal(Object.keys(seen[0].options.headers).some(key => /cookie|authorization/i.test(key)), false);
  for (const location of ['http://127.0.0.1/a', 'file:///tmp/a', 'https://user:pass@example.com/a', 'http://example.com/a']) await assert.rejects(fetchCardPage('https://example.com/a', { lookup, request: transport([{ status: 302, headers: { location } }]) }));
  let calls = 0; await assert.rejects(fetchCardPage('https://example.com/a', { lookup: async () => [{ address: '10.0.0.1', family: 4 }], request: () => { calls++; } })); assert.equal(calls, 0);
});

test('rebind, mixed DNS answers, oversized/compressed/nontext bodies and redirect loops fail closed', async () => {
  for (const address of ['127.0.0.1', '169.254.169.254', '192.168.1.1', '100.64.0.1', '::1']) await assert.rejects(fetchCardPage('https://example.com', { lookup: async () => [{ address, family: 4 }], request: () => assert.fail('must not connect') }));
  for (const response of [{ status: 403 }, { headers: { 'content-type': 'application/json' } }, { headers: { 'content-type': 'text/html', 'content-length': '999' } }, { headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' } }, { chunks: [Buffer.alloc(6), Buffer.alloc(6)] }]) await assert.rejects(fetchCardPage('https://example.com', { lookup, request: transport([response]), maxBytes: 10 }));
  await assert.rejects(fetchCardPage('https://example.com', { lookup, request: transport(Array.from({ length: 4 }, () => ({ status: 302, headers: { location: '/again' } }))) }));
  let count = 0; await assert.rejects(fetchCardPage('https://example.com', { lookup: async () => ++count === 1 ? lookup() : [{ address: '127.0.0.1', family: 4 }], request: transport([{ status: 302, headers: { location: 'https://other.example/' } }]) }));
});

test('only fake-IP-only DNS answers may use a fixed public resolver and its result must still be public', async () => {
  let resolved = 0;
  const fake = async () => [{ address: '198.18.0.92', family: 4 }];
  await fetchCardPage('https://example.com/a?private=value', { lookup: fake, resolvePublic: async host => { resolved++; assert.equal(host, 'example.com'); return lookup(); }, request: transport([{}]) }); assert.equal(resolved, 1);
  for (const records of [[{ address: '10.0.0.1', family: 4 }], [{ address: '198.18.0.92', family: 4 }, { address: '127.0.0.1', family: 4 }]]) {
    await assert.rejects(fetchCardPage('https://example.com', { lookup: async () => records, resolvePublic: async () => assert.fail('must not use fallback'), request: () => assert.fail('must not connect') }));
  }
  await assert.rejects(fetchCardPage('https://example.com', { lookup: fake, resolvePublic: async () => [{ address: '127.0.0.1', family: 4 }], request: () => assert.fail('must not connect') }));
  const seen = [], answer = { Status: 0, Answer: [{ name: 'example.com.', type: 5, data: 'cdn.example.' }, { name: 'cdn.example.', type: 1, data: '1.2.3.4' }] };
  assert.deepEqual(await resolveCardDNS('example.com', { request: transport([{ text: JSON.stringify(answer) }], seen) }), await lookup());
  assert.equal(new URL(seen[0].url).searchParams.get('name'), 'example.com'); assert.equal(new URL(seen[0].url).hostname, 'dns.alidns.com');
  seen[0].options.lookup('dns.alidns.com', {}, (error, address) => { assert.equal(error, null); assert.equal(address, '223.5.5.5'); });
  for (const Answer of [[{ name: 'other.example', type: 1, data: '1.2.3.4' }], [{ name: 'example.com', type: 1, data: '127.0.0.1' }]]) await assert.rejects(resolveCardDNS('example.com', { request: transport([{ text: JSON.stringify({ Status: 0, Answer }) }]) }));
});

test('abort and a stalled DNS operation have a bounded lifetime', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(fetchCardPage('https://example.com', { signal: controller.signal, request: () => assert.fail('must not connect') }));
  const hold = setTimeout(() => {}, 1000);
  try { await assert.rejects(fetchCardPage('https://example.com', { timeoutMs: 10, lookup: () => new Promise(() => {}), request: () => assert.fail('must not connect') })); } finally { clearTimeout(hold); }
});

test('the first public image hop uses image limits while HTML keeps the page limit',async()=>{
  const {fetchPublicImageFromPage}=await import('../src/server/channel-card-fetch.mjs');
  const body=Buffer.alloc(6194631);
  const options=type=>({lookup,request:transport([{headers:{'content-type':type},chunks:[body]}])});
  const url='https://example.com/content';
  assert.equal((await fetchPublicImageFromPage(url,options('image/png'))).bytes.length,body.length);
  await assert.rejects(fetchPublicImageFromPage(url,options('text/html')));
  const large=Buffer.alloc(9*1024*1024);
  assert.equal((await fetchPublicImageFromPage(url,{lookup,request:transport([{headers:{'content-type':'image/png','content-length':large.length},chunks:[large]}])})).bytes.length,large.length);
});

test('image collector streams the image response while extracting HTML on the first hop',async()=>{
  const {fetchPublicImageFromPage}=await import('../src/server/channel-card-fetch.mjs');
  let calls=0;
  const fetched=await fetchPublicImageFromPage('https://example.com/post',{lookup,
    request:transport([{text:'<meta property="og:image" content="/image">'},{headers:{'content-type':'image/png'},chunks:[Buffer.from('image')]}]),
    async consumeImage(res){calls++;let bytes=0;for await(const chunk of res)bytes+=chunk.length;return {bytes};}});
  assert.equal(calls,1);
  assert.deepEqual(fetched,{image:{bytes:5},sourceUrl:'https://example.com/post',imageUrl:'https://example.com/image'});
});
