import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdapter } from '../plugins/channels/napcat/index.mjs';

function fixture(t) {
  const calls = [], state = { online: true, uin: '1001', retcode: 0 };
  const adapter = createAdapter({ config: { transport: 'webui-action', webuiUrl: 'http://127.0.0.1:6099', webuiToken: 'fixture', expectedSelfId: '1001' }, emit() { assert.fail('no events expected'); }, fetch: async (url, options) => {
    const route = new URL(url).pathname, body = JSON.parse(options.body); calls.push({ route, body }); let data;
    if (route === '/api/auth/login') data = { Credential: 'fixture-credential' };
    else if (route === '/api/QQLogin/CheckLoginStatus') data = { isLogin: true };
    else if (route === '/api/QQLogin/GetQQLoginInfo') { await state.beforeIdentity?.(); data = { online: state.online, uin: state.uin }; }
    else if (route === '/api/Debug/call') { await state.beforeAction?.(); data = { status: state.retcode ? 'failed' : 'ok', retcode: state.retcode, data: { messages: [{ sender: { nickname: 'sender' }, content: [{ type: 'text', data: { text: '转发内容' } }] }] } }; }
    else assert.fail('unexpected route');
    return Response.json({ code: 0, data });
  } }); t.after(() => adapter.stop()); return { adapter, calls, state };
}

test('get_forward_msg is read-only, keeps opaque ID and rechecks authenticated identity', async t => {
  const { adapter, calls } = fixture(t); await adapter.start();
  const result = await adapter.execute('get_forward_msg', { message_id: '90071992547409931234' });
  assert.equal(result.data.messages[0].content[0].data.text, '转发内容');
  assert.deepEqual(calls.filter(c => c.route === '/api/Debug/call').map(c => c.body), [{ action: 'get_forward_msg', params: { message_id: '90071992547409931234' } }]);
  assert.equal(calls.filter(c => c.route === '/api/QQLogin/GetQQLoginInfo').length, 2);
  assert.equal(calls.some(c => c.body.action?.startsWith('send_')), false);
});

test('forward malformed parameters, offline and identity switches never reach the action', async t => {
  const { adapter, calls, state } = fixture(t);
  for (const value of [{}, null, [], { id: 'id' }, { message_id: '' }, { message_id: 'a\nb' }, { message_id: 'a'.repeat(256) }, { message_id: Number.MAX_SAFE_INTEGER + 1 }, { message_id: 'id', user_id: 'other' }, Object.create({ message_id: 'inherited' })]) await assert.rejects(adapter.execute('get_forward_msg', value), /FORWARD_PARAMS_INVALID/);
  assert.equal(calls.length, 0); await assert.rejects(adapter.execute('get_forward_msg', { message_id: 'id' }), /NOT_CONNECTED/);
  await adapter.start(); state.online = false; await assert.rejects(adapter.execute('get_forward_msg', { message_id: 'id' }), /NOT_LOGGED_IN/);
  state.online = true; state.uin = '2002'; await assert.rejects(adapter.execute('get_forward_msg', { message_id: 'id' }), /ACCOUNT_MISMATCH/);
  assert.equal(calls.filter(c => c.route === '/api/Debug/call').length, 0);
});

test('stop during identity check or action discards late forward results', async t => {
  for (const phase of ['beforeIdentity', 'beforeAction']) {
    const { adapter, state } = fixture(t); await adapter.start(); let release, arrive;
    const arrived = new Promise(resolve => { arrive = resolve; }); state[phase] = () => new Promise(resolve => { release = resolve; arrive(); });
    const result = adapter.execute('get_forward_msg', { message_id: 'id' }); await arrived; await adapter.stop(); release(); await assert.rejects(result, /NOT_CONNECTED/);
  }
});

test('HTTP forward lookup checks configured identity and preserves read-only params', async t => {
  const calls = [], adapter = createAdapter({ config: { httpUrl: 'http://127.0.0.1:3000', webhookToken: 'fixture', expectedSelfId: '1001' }, emit() {}, fetch: async (url, options) => {
    const route = new URL(url).pathname; calls.push({ route, params: JSON.parse(options.body) }); return Response.json({ status: 'ok', retcode: 0, data: route === '/get_status' ? { online: true } : route === '/get_login_info' ? { user_id: '1001' } : { messages: [] } });
  } }); t.after(() => adapter.stop()); await adapter.start(); await adapter.execute('get_forward_msg', { message_id: 123 });
  assert.deepEqual(calls.slice(-2), [{ route: '/get_login_info', params: {} }, { route: '/get_forward_msg', params: { message_id: '123' } }]);
});
