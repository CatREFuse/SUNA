import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { packageChannels } from '../scripts/package-channels.mjs';
import { ChannelHost, normalizeOneBotEvent } from '../src/channels/core.mjs';
import { createZip, readZip, sha256 } from '../src/channels/archive.mjs';
import { signingKey } from '../plugins/channels/qq-official/index.mjs';

async function fixture(t, handler) {
  const calls = [], server = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8'), body = raw ? JSON.parse(raw) : null;
      calls.push({ url: req.url, method: req.method, headers: req.headers, body });
      const result = await handler({ url: req.url, method: req.method, headers: req.headers, body });
      res.writeHead(typeof result.status === 'number' ? result.status : 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result.body ?? result));
    } catch { res.writeHead(500); res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, server };
}
async function installed(t, overrides = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'suna-channels-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const archives = await packageChannels(path.join(directory, 'packages'));
  const host = new ChannelHost({ pluginRoot: path.join(directory, 'installed'), ...overrides });
  await host.init(); for (const archive of archives) await host.importPlugin(archive.path);
  t.after(() => host.close()); return { host, directory, archives };
}
const event = { post_type: 'message', self_id: 1001, message_type: 'private', sub_type: 'friend', message_id: 2, user_id: 3, message: [{ type: 'text', data: { text: '你好' } }], sender: { user_id: 3 } };
const signed = (payload, secret = 'fixture-qq-secret', timestamp = String(Math.floor(Date.now() / 1000))) => {
  const rawBody = Buffer.from(JSON.stringify(payload));
  return { rawBody, headers: { 'x-bot-appid': 'fixture-app', 'x-signature-timestamp': timestamp, 'x-signature-ed25519': sign(null, Buffer.concat([Buffer.from(timestamp), rawBody]), signingKey(secret)).toString('hex') } };
};

test('builds deterministic portable ZIPs and installs all three without executing code', async t => {
  const { host, directory, archives } = await installed(t);
  assert.deepEqual(host.listPlugins().map(p => p.id).sort(), ['suna-napcat', 'suna-qq-official', 'suna-weixin-official']);
  assert.deepEqual(Object.fromEntries(host.listPlugins().map(p => [p.id, p.platform])), { 'suna-napcat': 'qq', 'suna-qq-official': 'qq-openid', 'suna-weixin-official': 'weixin-ilink' });
  const second = await packageChannels(path.join(directory, 'again'));
  assert.deepEqual(archives.map(a => a.sha256), second.map(a => a.sha256));
  assert.equal(host.listConnections().length, 0);
  const restored = new ChannelHost({ pluginRoot: host.pluginRoot }); await restored.init();
  assert.equal(restored.listPlugins().length, 3);
});
test('packaging reuses identical versions and refuses to replace different published bytes', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'suna-package-version-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const first = await packageChannels(directory);
  const identical = await packageChannels(directory);
  assert.deepEqual(identical, first);
  const oldVersion = path.join(directory, 'suna-napcat-0.1.0.zip');
  await fs.writeFile(oldVersion, 'previous-release');
  const manifestBefore = await fs.readFile(path.join(directory, 'channels-manifest.json'));
  await fs.writeFile(first[0].path, 'different-published-bytes');
  await assert.rejects(packageChannels(directory), /PACKAGE_VERSION_CONFLICT.*bump/);
  assert.equal(await fs.readFile(first[0].path, 'utf8'), 'different-published-bytes');
  assert.equal(await fs.readFile(oldVersion, 'utf8'), 'previous-release');
  assert.deepEqual(await fs.readFile(path.join(directory, 'channels-manifest.json')), manifestBefore);
});
test('ZIP import rejects traversal, corruption, symlink, undeclared files and tampered entry', async t => {
  const { host, directory, archives } = await installed(t);
  assert.throws(() => createZip(new Map([['../escape.mjs', Buffer.from('')]])), /UNSAFE_PATH/);
  const original = await fs.readFile(archives[0].path), corrupt = Buffer.from(original); corrupt[40] ^= 0xff;
  assert.throws(() => readZip(corrupt));
  const linked = Buffer.from(original), central = linked.indexOf(Buffer.from('504b0102', 'hex')); linked.writeUInt32LE(0xa1a40000, central + 38);
  assert.throws(() => readZip(linked), /UNSUPPORTED_ENTRY/);
  const files = readZip(original); files.set('index.mjs', Buffer.from('throw Error("tampered")'));
  const bad = path.join(directory, 'tampered.zip'); await fs.writeFile(bad, createZip(files));
  await assert.rejects(host.importPlugin(bad), /INTEGRITY/);
  const extra = readZip(original); extra.set('surprise.mjs', Buffer.from(''));
  await fs.writeFile(bad, createZip(extra)); await assert.rejects(host.importPlugin(bad), /UNDECLARED/);
});
test('ZIP import rejects duplicate paths that collide on macOS and expansion bombs', () => {
  assert.throws(() => readZip(createZip(new Map([['a.mjs', Buffer.from('')], ['A.mjs', Buffer.from('')]]))), /UNSUPPORTED_ENTRY/);
  const bytes = createZip(new Map([['a.mjs', Buffer.from('x')]]));
  const dir = bytes.indexOf(Buffer.from('504b0102', 'hex')); bytes.writeUInt32LE(50 * 1024 * 1024, dir + 24);
  assert.throws(() => readZip(bytes), /SIZE/);
});
test('OneBot normalizer preserves string IDs and rejects lossy/malformed events', () => {
  assert.equal(normalizeOneBotEvent({ ...event, message_id: '18446744073709551615' }).message_id, '18446744073709551615');
  assert.throws(() => normalizeOneBotEvent({ ...event, message_id: 18446744073709551615 }), /INVALID/);
  assert.throws(() => normalizeOneBotEvent({ ...event, message_type: 'group' }), /INVALID/);
  assert.throws(() => normalizeOneBotEvent({ ...event, message: 'CQ:text' }), /SEGMENTS/);
});
test('NapCat package: authenticates QR in plugin, connects, receives signed event, sends real HTTP action', async t => {
  const fixtureSecret = 'fixture-webui-token'; let calls;
  const service = await fixture(t, ({ url, body, headers }) => {
    if (url === '/api/auth/login') { assert.equal(body.hash, createHash('sha256').update(`${fixtureSecret}.napcat`).digest('hex')); return { code: 0, data: { Credential: 'fixture-credential' } }; }
    if (url === '/api/QQLogin/CheckLoginStatus') { assert.equal(headers.authorization, 'Bearer fixture-credential'); return { code: 0, data: { isLogin: false, qrcodeurl: 'https://fixture.invalid/scan' } }; }
    if (url === '/get_status') { assert.equal(headers.authorization, 'Bearer fixture-action-token'); return { status: 'ok', retcode: 0, data: { online: true, good: true } }; }
    if (url === '/send_private_msg') { assert.equal(body.user_id, 3); assert.equal(body.message[0].data.text, '回复'); return { status: 'ok', retcode: 0, data: { message_id: 22 } }; }
    return { status: 404, body: {} };
  }); calls = service.calls;
  const { host } = await installed(t);
  await host.createConnection({ pluginId: 'suna-napcat', accountId: 'napcat-a', config: { httpUrl: service.url, accessToken: 'fixture-action-token', webhookToken: 'fixture-event-token', webuiUrl: service.url, webuiToken: fixtureSecret } });
  assert.deepEqual(await host.getLoginQr('napcat-a'), { status: 'wait', qrContent: 'https://fixture.invalid/scan', online: false, error: null });
  await host.getLoginQr('napcat-a'); assert.equal(calls.filter(c => c.url === '/api/auth/login').length, 1);
  assert.equal((await host.connect('napcat-a')).status, 'waiting-webhook');
  const received = []; host.on('event', value => received.push(value));
  const req = { headers: { authorization: 'Bearer fixture-event-token' }, rawBody: JSON.stringify(event) };
  assert.equal((await host.handleWebhook('napcat-a', { ...req, headers: {} })).status, 401);
  assert.equal((await host.handleWebhook('napcat-a', req)).status, 200);
  assert.equal((await host.handleWebhook('napcat-a', req)).status, 200); assert.equal(received.length, 1);
  assert.equal(received[0].accountId, 'napcat-a');
  assert.equal((await host.execute('napcat-a', 'send_private_msg', { user_id: 3, message: [{ type: 'text', data: { text: '回复' } }] })).data.message_id, 22);
  await host.disconnect('napcat-a'); await assert.rejects(host.execute('napcat-a', 'send_private_msg', {}), /NOT_CONNECTED/);
});
test('NapCat refuses non-loopback cleartext endpoints and missing inbound transport', async t => {
  const { host } = await installed(t);
  await assert.rejects(host.createConnection({ pluginId: 'suna-napcat', accountId: 'bad', config: { httpUrl: 'http://example.com:3000' } }), /HTTPS/);
  const service = await fixture(t, () => ({ status: 'ok', retcode: 0, data: { online: true } }));
  await host.createConnection({ pluginId: 'suna-napcat', accountId: 'missing', config: { httpUrl: service.url } });
  await assert.rejects(host.connect('missing'), /TRANSPORT_REQUIRED/);
});
test('QQ official package: signed challenge, webhook conversion, token caching and contextual reply', async t => {
  const service = await fixture(t, ({ url, body, headers }) => {
    if (url === '/token') { assert.equal(body.appId, 'fixture-app'); return { access_token: 'fixture-qq-token', expires_in: '7200' }; }
    if (url === '/v2/groups/group-open-id/messages') { assert.equal(headers.authorization, 'QQBot fixture-qq-token'); assert.equal(headers['x-union-appid'], 'fixture-app'); assert.equal(body.msg_id, 'incoming-1'); return { id: `sent-${body.msg_seq}` }; }
    return { status: 404, body: {} };
  });
  const { host } = await installed(t); await host.createConnection({ pluginId: 'suna-qq-official', accountId: 'qq-a', config: { appId: 'fixture-app', appSecret: 'fixture-qq-secret', apiUrl: service.url, tokenUrl: `${service.url}/token` } });
  await host.connect('qq-a');
  const challenge = { op: 13, d: { plain_token: 'challenge', event_ts: '1234567890' } };
  const response = await host.handleWebhook('qq-a', signed(challenge)); assert.equal(response.status, 200);
  assert.equal(verify(null, Buffer.from('1234567890challenge'), createPublicKey(signingKey('fixture-qq-secret')), Buffer.from(response.body.signature, 'hex')), true);
  const payload = { op: 0, t: 'GROUP_AT_MESSAGE_CREATE', d: { id: 'incoming-1', group_openid: 'group-open-id', author: { user_openid: 'user-open-id' }, content: ' 你好 ' } };
  const received = []; host.on('event', e => received.push(e)); await host.handleWebhook('qq-a', signed(payload));
  assert.equal(received[0].event.group_id, 'group-open-id'); assert.equal(received[0].event.raw_message, '你好');
  const params = { group_id: 'group-open-id', message: '答复' };
  assert.equal((await host.execute('qq-a', 'send_group_msg', params)).data.message_id, 'sent-1');
  assert.equal((await host.execute('qq-a', 'send_group_msg', params)).data.message_id, 'sent-2');
  assert.equal(service.calls.filter(c => c.url === '/token').length, 1);
  await assert.rejects(host.execute('qq-a', 'send_private_msg', { user_id: 'stranger', message: 'unsolicited' }), /CONTEXT_REQUIRED/);
});
test('QQ official rejects forged, stale and wrong-account callbacks before emitting', async t => {
  const service = await fixture(t, () => ({ access_token: 'token', expires_in: 7200 }));
  const { host } = await installed(t); await host.createConnection({ pluginId: 'suna-qq-official', accountId: 'qq-a', config: { appId: 'fixture-app', appSecret: 'fixture-qq-secret', tokenUrl: service.url } }); await host.connect('qq-a');
  let received = 0; host.on('event', () => received++);
  assert.equal((await host.handleWebhook('qq-a', signed({ op: 0 }, 'forged-secret'))).status, 401);
  assert.equal((await host.handleWebhook('qq-a', signed({ op: 0 }, 'fixture-qq-secret', '1'))).status, 401);
  const wrong = signed({ op: 0 }); wrong.headers['x-bot-appid'] = 'other-app'; assert.equal((await host.handleWebhook('qq-a', wrong)).status, 401); assert.equal(received, 0);
});
test('Weixin official: QR credential persistence, uint64 event, cursor and required context on real HTTP', async t => {
  let polls = 0, source;
  source = await fixture(t, ({ url, method, body, headers }) => {
    if (url === '/ilink/bot/get_bot_qrcode?bot_type=3') { assert.equal(method, 'POST'); assert.deepEqual(body.local_token_list, []); assert.equal(headers.authorization, undefined); assert.equal(body.base_info, undefined); return { qrcode: 'fixture-qr', qrcode_img_content: 'https://fixture.invalid/qr-content' }; }
    if (url === '/ilink/bot/get_qrcode_status?qrcode=fixture-qr') { assert.equal(method, 'GET'); assert.equal(headers.authorization, undefined); return { status: 'confirmed', bot_token: 'fixture-weixin-token', ilink_bot_id: 'fixture-bot', baseurl: source.url }; }
    if (url === '/ilink/bot/getupdates') { assert.equal(headers.authorization, 'Bearer fixture-weixin-token'); assert.equal(body.base_info.bot_agent, 'SUNA/0.1.0'); polls++; return { ret: 0, msgs: polls === 1 ? [{ message_id: '18446744073709551615', message_type: 1, from_user_id: 'user@im.wechat', context_token: 'fixture-context', item_list: [{ type: 1, text_item: { text: '你好助手' } }] }] : [], get_updates_buf: 'opaque-cursor' }; }
    if (url === '/ilink/bot/sendmessage') { assert.equal(body.msg.context_token, 'fixture-context'); assert.equal(body.msg.to_user_id, 'user@im.wechat'); assert.equal(body.msg.item_list[0].text_item.text, '你好'); return { ret: 0 }; }
    return { status: 404, body: {} };
  });
  const patches = [], { host } = await installed(t, { onConfigUpdate: (account, patch) => patches.push({ account, patch }) });
  await host.createConnection({ pluginId: 'suna-weixin-official', accountId: 'wx-a', config: { apiUrl: source.url } });
  assert.equal((await host.connect('wx-a')).status, 'waiting-login'); assert.equal((await host.getLoginQr('wx-a')).qrContent, 'https://fixture.invalid/qr-content');
  const login = await host.pollLogin('wx-a'); assert.equal(login.status, 'confirmed'); assert.equal(JSON.stringify(login).includes('fixture-weixin-token'), false);
  assert.equal(patches[0].patch.botToken, 'fixture-weixin-token');
  const received = []; host.on('event', e => received.push(e)); assert.equal((await host.connect('wx-a')).status, 'connected');
  assert.equal(received[0].event.message_id, '18446744073709551615'); assert.equal(received[0].event.raw_message, '你好助手');
  assert.equal(JSON.stringify(received).includes('fixture-context'), false);
  assert.equal(patches.some(p => p.patch.cursor === 'opaque-cursor'), true);
  const sent = await host.execute('wx-a', 'send_private_msg', { user_id: 'user@im.wechat', message: '你好' }); assert.equal(sent.data.accepted, true); assert.equal(sent.data.delivered, null);
  await assert.rejects(host.execute('wx-a', 'send_private_msg', { user_id: 'other-user', message: 'hello' }), /CONTEXT_REQUIRED/);
  await assert.rejects(host.execute('wx-a', 'send_group_msg', { group_id: 'group', message: 'hello' }), /UNSUPPORTED/);
  await host.disconnect('wx-a'); const before = source.calls.length; await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(source.calls.length, before);
});
test('Weixin rejects QR credential redirect outside the official domain', async t => {
  const service = await fixture(t, ({ method }) => method === 'POST' ? { qrcode: 'q', qrcode_img_content: 'qr' } : { status: 'confirmed', bot_token: 'token', ilink_bot_id: 'bot', baseurl: 'https://evil.example' });
  const { host } = await installed(t); await host.createConnection({ pluginId: 'suna-weixin-official', accountId: 'wx-a', config: { apiUrl: service.url } });
  await host.getLoginQr('wx-a'); await assert.rejects(host.pollLogin('wx-a'), /UNTRUSTED_REDIRECT/);
});
test('Weixin session expiry never becomes a connected or successful state', async t => {
  const service = await fixture(t, () => ({ ret: -14, errmsg: 'expired' }));
  const { host } = await installed(t); await host.createConnection({ pluginId: 'suna-weixin-official', accountId: 'wx-a', config: { apiUrl: service.url, botToken: 'fixture-token' } });
  await assert.rejects(host.connect('wx-a'), /WEIXIN_API_-14/); assert.notEqual(host.listConnections()[0].status, 'connected');
});
test('plugin updates cannot replace a running account, logs do not expose settings', async t => {
  const service = await fixture(t, () => ({ status: 'ok', retcode: 0, data: { online: true } }));
  const logs = [], { host, archives } = await installed(t, { log: (...args) => logs.push(args) });
  await host.createConnection({ pluginId: 'suna-napcat', accountId: 'nap-a', config: { httpUrl: service.url, accessToken: 'secret-access', webhookToken: 'secret-webhook' } }); await host.connect('nap-a');
  await assert.rejects(host.importPlugin(archives.find(p => p.id === 'suna-napcat').path), /IN_USE/);
  assert.equal(JSON.stringify(logs).includes('secret-access'), false); assert.equal(JSON.stringify(host.listConnections()).includes('secret-webhook'), false);
  await assert.rejects(host.execute('nap-a', 'arbitrary_admin_action'), /UNSUPPORTED/);
});

test('NapCat real WebSocket receives OneBot event and closes without reconnecting', async t => {
  const service = await fixture(t, () => ({ status: 'ok', retcode: 0, data: { online: true } }));
  let upgraded = 0, socket;
  service.server.on('upgrade', (req, connection) => {
    socket = connection; upgraded++;
    assert.equal(new URL(req.url, service.url).searchParams.get('access_token'), 'fixture-ws-token');
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const payload = Buffer.from(JSON.stringify(event)), frame = Buffer.alloc(4); frame[0] = 0x81; frame[1] = 126; frame.writeUInt16BE(payload.length, 2); socket.write(Buffer.concat([frame, payload]));
  });
  t.after(() => socket?.destroy());
  const { host } = await installed(t);
  await host.createConnection({ pluginId: 'suna-napcat', accountId: 'nap-ws', config: { httpUrl: service.url, eventUrl: service.url.replace('http:', 'ws:'), accessToken: 'fixture-ws-token' } });
  const received = new Promise(resolve => host.once('event', resolve)); await host.connect('nap-ws');
  const envelope = await Promise.race([received, new Promise((_, reject) => { const timer = setTimeout(() => reject(Error('NO_WS_EVENT')), 2000); timer.unref(); })]);
  assert.equal(envelope.event.raw_message, undefined); assert.equal(envelope.event.message[0].data.text, '你好'); assert.equal(host.listConnections()[0].status, 'connected');
  await host.disconnect('nap-ws'); socket.destroy(); assert.equal(host.listConnections()[0].status, 'disconnected'); assert.equal(upgraded, 1);
});

test('disconnect cancels an in-flight connect and prevents late NapCat activation', async t => {
  let release, arrived;
  const waiting = new Promise(resolve => { arrived = resolve; });
  const service = await fixture(t, async () => { arrived(); await new Promise(resolve => { release = resolve; }); return { status: 'ok', retcode: 0, data: { online: true } }; });
  const { host } = await installed(t);
  await host.createConnection({ pluginId: 'suna-napcat', accountId: 'cancel', config: { httpUrl: service.url, webhookToken: 'fixture' } });
  const connecting = host.connect('cancel'); await waiting; await host.disconnect('cancel'); release(); await connecting;
  assert.equal(host.listConnections()[0].status, 'disconnected');
  await assert.rejects(host.handleWebhook('cancel', { rawBody: JSON.stringify(event), headers: { authorization: 'Bearer fixture' } }), /NOT_CONNECTED/);
});

test('installed module tampering is rejected on restart before dynamic import', async t => {
  const { host } = await installed(t);
  const directory = (await fs.readdir(host.pluginRoot)).find(name => name.startsWith('suna-napcat-'));
  await fs.appendFile(path.join(host.pluginRoot, directory, 'index.mjs'), '\nthrow Error("tamper")');
  await assert.rejects(host.createConnection({ pluginId: 'suna-napcat', accountId: 'tampered-live' }), /INTEGRITY/);
  const restored = new ChannelHost({ pluginRoot: host.pluginRoot }); await restored.init();
  assert.equal(restored.listPlugins().length, 2); await assert.rejects(restored.createConnection({ pluginId: 'suna-napcat', accountId: 'tampered' }), /NOT_INSTALLED/);
});

async function customPlugin(t, source, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'suna-channel-lifecycle-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const entry = Buffer.from(source), manifest = { id: 'lifecycle-fixture', version: '0.1.0', apiVersion: 1, protocol: 'onebot-11', kind: 'channel', platform: 'fixture', name: 'Local lifecycle fixture', entry: 'index.mjs', capabilities: ['private'], configSchema: { pin: { type: 'secret', label: 'PIN' } }, files: { 'index.mjs': sha256(entry) } };
  const archive = path.join(directory, 'fixture.zip'); await fs.writeFile(archive, createZip(new Map([['index.mjs', entry], ['manifest.json', Buffer.from(JSON.stringify(manifest))]])));
  const host = new ChannelHost({ pluginRoot: path.join(directory, 'installed'), ...options }); await host.init(); await host.importPlugin(archive); t.after(() => host.close());
  const { pathToFileURL } = await import('node:url'), module = await import(pathToFileURL(path.join(host.plugins.get(manifest.id).directory, 'index.mjs')).href);
  return { host, module, id: manifest.id };
}

test('close prevents a late factory from publishing a connection, events or credentials', async t => {
  const events = [], updates = [];
  const { host, module, id } = await customPlugin(t, `
    let enter, release; export const entered = new Promise(r=>enter=r); export const stats={stopped:0};
    export const finish=()=>release();
    export async function createAdapter(ctx){enter();await new Promise(r=>release=r);ctx.emit(${JSON.stringify(event)});await ctx.saveConfig({pin:'late-secret'});return {start(){},execute(){},stop(){stats.stopped++}}}
  `, { onConfigUpdate: (...args) => updates.push(args) });
  host.on('event', e => events.push(e));
  const creating = host.createConnection({ pluginId: id, accountId: 'late' });
  const rejected = assert.rejects(creating, /HOST_CLOSED/);
  await module.entered;
  await assert.rejects(host.createConnection({ pluginId: id, accountId: 'late' }), /ACCOUNT_EXISTS/);
  const closing = host.close(); assert.equal(host.close(), closing); module.finish(); await rejected; await closing;
  assert.equal(module.stats.stopped, 1); assert.equal(host.listConnections().length, 0); assert.equal(events.length, 0); assert.equal(updates.length, 0);
  await assert.rejects(host.createConnection({ pluginId: id }), /HOST_CLOSED/);
});

test('close cancels connecting and QR polling without late status, event or saved login', async t => {
  const statuses = [], events = [], updates = [];
  const { host, module, id } = await customPlugin(t, `
    let started, polled, releaseStart, releasePoll;export const entered=new Promise(r=>started=r),pollEntered=new Promise(r=>polled=r);export const stats={stopped:0};
    export function createAdapter(ctx){return {async start(){started();await new Promise(r=>releaseStart=r);ctx.reportStatus('connected');ctx.emit(${JSON.stringify(event)})},execute(){},async pollLogin(){polled();await new Promise(r=>releasePoll=r);await ctx.saveConfig({pin:'late-login'});return {status:'confirmed'}},stop(){stats.stopped++;releaseStart?.();releasePoll?.();}}}
  `, { onConfigUpdate: (...args) => updates.push(args) });
  await host.createConnection({ pluginId: id, accountId: 'late' });host.on('status', s => statuses.push(s));host.on('event', e => events.push(e));
  const connecting = host.connect('late');await module.entered;const polling = host.pollLogin('late');const rejected = assert.rejects(polling, /HOST_CLOSED/);await module.pollEntered;
  await host.close();await connecting;await rejected;
  assert.equal(host.listConnections()[0].status, 'disconnected');assert.equal(statuses.length, 0);assert.equal(events.length, 0);assert.equal(updates.length, 0);assert.equal(module.stats.stopped, 1);
  await assert.rejects(host.connect('late'), /HOST_CLOSED/);
});

test('adapter throws, status and logs redact configured secret literals including schema-only secret names', async t => {
  const logs = [], statuses = [], secret = 'fixture-schema-pin-value';
  const { host, id } = await customPlugin(t, `
    export function createAdapter(ctx){const fail=()=>{throw Error('bad PIN '+ctx.config.pin)};return {start(){ctx.reportStatus('connected',ctx.config.pin);ctx.log(ctx.config.pin,{detail:ctx.config.pin})},stop(){},execute:fail,getLoginQr:fail,pollLogin:fail,handleWebhook:fail}}
  `, { log: (...args) => logs.push(args) });
  await host.createConnection({ pluginId: id, accountId: 'redact', config: { pin: secret } });host.on('status', s => statuses.push(s));await host.connect('redact');
  for (const request of [() => host.execute('redact', 'get_status'), () => host.getLoginQr('redact'), () => host.pollLogin('redact'), () => host.handleWebhook('redact', {})]) await assert.rejects(request(), error => !error.message.includes(secret) && error.message.includes('[redacted]'));
  assert.ok(!JSON.stringify({ logs, statuses, connections: host.listConnections() }).includes(secret));
});

test('factory credential errors are redacted before returning to the caller', async t => {
  const { host, id } = await customPlugin(t, `export function createAdapter(ctx){throw Error('factory '+ctx.config.pin)}`);
  await assert.rejects(host.createConnection({ pluginId: id, accountId: 'failed', config: { pin: 'factory-fixture-pin' } }), error => error.message === 'factory [redacted]');
});
