import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createHookIntegrations} from '../src/server/hook-integrations.mjs';
import {createHookServer} from '../src/server/hook-server.mjs';
import {createBookServer} from '../src/server.mjs';

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'suna-hook-registry-'));
  t.after(() => rm(dataDir, {recursive: true, force: true}));
  const file = path.join(dataDir, 'permissions', 'hook-integrations.json');
  const config = {file};
  const payload = {name: 'Game bridge'};
  return {dataDir, file, config, payload, integrations: await createHookIntegrations(config)};
}

test('migrating legacy configuration preserves the named token and removes ineffective bindings', async t => {
  const {file, config, payload, integrations} = await fixture(t);
  const {integration, token} = await integrations.create(payload);
  const stored = await readFile(file, 'utf8');
  assert(!stored.includes(token));
  const old = JSON.parse(stored);
  old.version = 1;
  old.integrations[0].bindings = [{characterId: 'old-role', conversationId: 'old-conversation', toolIds: ['old-tool']}];
  await writeFile(file, JSON.stringify(old));
  const migrated = await createHookIntegrations(config);
  const current = migrated.resolvePrincipal({integrationId: integration.id, revision: 1});
  assert.equal(current.assertCurrent(), true);
  assert(Object.isFrozen(current));
  assert.equal(migrated.authenticate(token).integrationId, integration.id);
  assert.deepEqual(migrated.list(), {integrations: [{...integration, authority: 'owner'}]});
  assert(!JSON.stringify(migrated.list()).includes('tokenHash'));
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 2);
  assert(!JSON.stringify(JSON.parse(await readFile(file, 'utf8'))).includes('bindings'));

  const edit = {expectedRevision: 1, name: 'Renamed', bindings: old.integrations[0].bindings};
  const edits = await Promise.allSettled([migrated.update(integration.id, edit), migrated.update(integration.id, edit)]);
  assert.equal(edits.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(edits.find(item => item.status === 'rejected').reason.code, 'VERSION_CONFLICT');
  assert(!current.signal.aborted);
  assert(current.assertCurrent());
  assert.equal(migrated.resolvePrincipal({integrationId: integration.id, revision: 1}).revision, 1);
  const rotated = await migrated.rotate(integration.id, {expectedRevision: 2});
  assert(current.signal.aborted);
  assert(!current.assertCurrent());
  assert.equal(migrated.resolvePrincipal({integrationId: integration.id, revision: 1}), null);
  assert.equal(migrated.authenticate(token), null);
  const restored = await createHookIntegrations(config);
  assert.equal(restored.authenticate(rotated.token).revision, 2);
  await restored.remove(integration.id, {expectedRevision: 3});
  assert.equal((await createHookIntegrations(config)).authenticate(rotated.token), null);
});

test('shared credentials retain an opaque identity across restart and lose it on rotation', async t => {
  const {dataDir} = await fixture(t);
  const token = 'test-global-old-token-do-not-print';
  const sendHookMessage = async () => ({});
  let server = await createHookServer({dataDir, token, sendHookMessage});
  const readAuth = async () => JSON.parse(await readFile(server.authFile, 'utf8'));
  const binding = {integrationId: 'legacy-hook', revision: (await readAuth()).credentialRevision};
  const first = server.resolvePrincipal(binding);
  assert(first);
  await server.close();
  assert(first.signal.aborted);
  server = await createHookServer({dataDir, token, sendHookMessage});
  assert(server.resolvePrincipal(binding));
  await server.close();
  server = await createHookServer({dataDir, token: 'test-global-new-token-do-not-print', sendHookMessage});
  assert.equal(server.resolvePrincipal(binding), null);
  assert.notEqual((await readAuth()).credentialRevision, binding.revision);
  await server.close();
});

test('a standalone bind host requires a port and a URL-compatible IP literal', async () => {
  const sendHookMessage = async () => ({});
  await assert.rejects(createHookServer({sendHookMessage, standaloneHost: '192.0.2.10'}), /SAND_HOOK_HOST/u);
  await assert.rejects(createHookServer({sendHookMessage, standaloneHost: 'fe80::1%en0', standalonePort: 0}), /SAND_HOOK_HOST/u);
});

test('HTTP and WebSocket authenticate the same principal without a target allowlist', async t => {
  const {payload, integrations} = await fixture(t);
  const {integration, token} = await integrations.create(payload);
  const legacy = 'synthetic-global-token-not-a-live-credential';
  const submissions = [];
  const server = await createHookServer({standalonePort: 0, standaloneHost: '0.0.0.0', token: legacy, integrations,
    sendHookMessage: async (body, options) => {
      submissions.push({body, options});
      return {event_id: 'evt', message_id: 'test-id', applied_mode: 'queue'};
    },
  });
  t.after(() => server.close());
  const url = server.standaloneUrl + '/hooks/messages';
  await server.attachMainServer('http://127.0.0.1:1');
  assert.equal(new URL(server.info.httpUrl).hostname, '127.0.0.1');
  const origin = 'https://panel.example';
  const preflight = await fetch(url, {method: 'OPTIONS', headers: {
    origin, 'access-control-request-method': 'POST',
    'access-control-request-headers': 'Authorization, X-Suna-Hook-Token, Content-Type',
  }});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  assert.equal((await fetch(url, {method: 'OPTIONS', headers: {
    origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'X-Sandbook-Native',
  }})).status, 403);
  const healthPreflight = await fetch(server.info.healthUrl, {method: 'OPTIONS', headers: {
    origin, 'access-control-request-method': 'HEAD',
  }});
  assert.equal(healthPreflight.status, 204);
  assert.equal(healthPreflight.headers.get('access-control-allow-methods'), 'GET, HEAD');
  const health = await fetch(server.info.healthUrl, {headers: {origin}});
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), '*');
  const admin = await fetch(server.standaloneUrl + '/api/hooks/integrations', {headers: {origin}});
  assert.equal(admin.status, 404);
  assert.equal(admin.headers.get('access-control-allow-origin'), null);

  const body = {character_id: 'role-a', channel_id: 'desktop', visibility: 'hidden', body: {hint: 'untrusted'}};
  const send = (key, document) => new Promise((resolve, reject) => {
    const request = http.request(url, {method: 'POST', headers: {
      host: 'hooks.example', origin, 'content-type': 'application/json',
      ...(key ? {authorization: 'Bearer ' + key} : {}),
      cookie: 'token=' + token,
    }}, response => {
      response.resume();
      resolve({status: response.statusCode, headers: response.headers});
    });
    request.once('error', reject);
    request.end(JSON.stringify(document));
  });
  assert.equal((await send(undefined, body)).status, 401);
  assert.equal((await send('synthetic-wrong-token', body)).status, 401);
  assert.equal((await send(legacy, body)).status, 202);
  const shared = submissions.pop();
  assert.equal(shared.options.hookPrincipal.integrationId, 'legacy-hook');
  assert.equal(shared.options.userInstruction, undefined);
  assert.equal((await send(legacy, {...body, user_instruction: 'relay text', source: 'integration:' + integration.id})).status, 202);
  const relayed = submissions.pop();
  assert.equal(relayed.options.hookPrincipal.integrationId, 'legacy-hook');
  assert.equal(relayed.options.userInstruction, 'relay text');
  assert.equal(relayed.body.source, 'integration:' + integration.id);
  assert.equal((await send(token, {...body, user_instruction: 0})).status, 400);
  const scoped = {...body, character_id: 'role-b', source: 'source-label', user_instruction: 'relay text'};
  const crossOrigin = await send(token, scoped);
  assert.equal(crossOrigin.status, 202);
  assert.equal(crossOrigin.headers['access-control-allow-origin'], '*');
  const received = submissions.pop();
  const {user_instruction, ...protocolBody} = scoped;
  assert.deepEqual(received.body, {...protocolBody, source: 'integration:' + integration.id});
  assert.equal(received.options.userInstruction, user_instruction);
  assert.equal(received.options.hookPrincipal.integrationId, integration.id);
  assert.equal(server.resolvePrincipal(received.options.hookPrincipal).revision, 1);

  const socket = new WebSocket(server.info.wsUrl, {headers: {origin}});
  t.after(() => socket.close());
  const frames = [];
  socket.addEventListener('message', event => frames.push(JSON.parse(event.data)));
  const next = async () => {
    const deadline = Date.now() + 5000;
    while (!frames.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert(frames.length, 'expected WebSocket frame');
    return frames.shift();
  };
  assert.equal((await next()).type, 'hello');
  socket.send(JSON.stringify({type: 'auth', token}));
  assert.equal((await next()).type, 'auth.ok');
  socket.send(JSON.stringify({type: 'hook.send', payload: scoped}));
  assert.equal((await next()).type, 'ack');
  const wsReceived = submissions.pop();
  assert.deepEqual(wsReceived.body, received.body);
  assert.equal(wsReceived.options.userInstruction, received.options.userInstruction);
  assert.equal(wsReceived.options.hookPrincipal.integrationId, received.options.hookPrincipal.integrationId);
  await integrations.remove(integration.id, {expectedRevision: 1});
  socket.send(JSON.stringify({type: 'hook.send', payload: scoped}));
  assert.equal((await next()).code, 'HOOK_UNAUTHORIZED');
  assert.equal((await send(token, scoped)).status, 401);
  assert.equal(submissions.length, 0);
});

test('management routes require desktop authentication and CSRF and return tokens only on issue or rotation', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'suna-hook-management-'));
  const app = await createBookServer({projectRoot: dataDir, dataDir, port: 0, runtime: {
    health: async () => ({status: 'stopped'}), stop: async () => {},
    run: async ({tools}) => {await tools.no_reply?.({});},
  }});
  t.after(async () => {await app.close(); await rm(dataDir, {recursive: true, force: true});});
  const target = '/api/hooks/integrations';
  const cfg = {name: 'Desktop fixture'};
  async function request(suffix, method, input, headers = app.nativeHeaders) {
    const response = await fetch(app.url + target + suffix, {method,
      headers: {'content-type': 'application/json', ...headers},
      ...(input ? {body: JSON.stringify(input)} : {}),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return {status: response.status, value: await response.json()};
  }
  assert.equal((await request('', 'GET', undefined, {})).value.code, 'NATIVE_REQUIRED');
  assert.equal((await request('', 'GET', undefined, {...app.nativeHeaders, origin: 'https://panel.example'})).value.code, 'ORIGIN_REJECTED');
  assert.equal((await request('', 'POST', cfg, {'x-sandbook-native': app.nativeHeaders['x-sandbook-native']})).value.code, 'CSRF_REQUIRED');
  assert.equal((await request('', 'POST', cfg, {'x-sandbook-csrf': app.nativeHeaders['x-sandbook-csrf']})).value.code, 'NATIVE_REQUIRED');
  const created = await request('', 'POST', cfg);
  assert.equal(created.status, 201);
  assert.equal(typeof created.value.token, 'string');
  assert.equal(created.value.integration.authority, 'owner');
  assert.equal(created.value.integration.bindings, undefined);
  const id = '/' + created.value.integration.id;
  const hook = {message_id: 'relay-retry-fixture', character_id: 'aiko', channel_id: 'desktop',
    visibility: 'hidden', body: {technical: 'fixture'}, delivery_mode: 'steer', user_instruction: 'Receive event only'};
  async function submit(input, token = created.value.token) {
    const response = await fetch(app.url + '/hooks/messages', {
      method: 'POST', headers: {authorization: 'Bearer ' + token}, body: JSON.stringify(input),
    });
    return {status: response.status, value: await response.json()};
  }
  const other = app.book.createCharacter({name: 'Synthetic second role'});
  const direct = app.book.createConversation({participantIds: [other.id]});
  const bodyOnly = {message_id: 'relay-body-only-fixture', character_id: other.id, channel_id: direct.id,
    visibility: 'hidden', body: 'Please respond to the synthetic event.'};
  assert.equal((await submit(bodyOnly)).status, 202);
  assert.equal((await submit({...bodyOnly, message_id: 'mismatch', character_id: 'aiko'})).value.code, 'TARGET_DENIED');
  const first = await submit(hook);
  assert.equal(first.status, 202);
  assert.equal(first.value.requested_mode, 'steer');
  assert.equal(first.value.applied_mode, 'queue');
  assert.equal((await submit(hook)).value.duplicate, true);
  const different = await submit({...hook, user_instruction: 'Change the instruction'});
  assert.equal(different.status, 409);
  assert.equal(different.value.code, 'IDEMPOTENCY_CONFLICT');
  const padded = {...hook, message_id: 'relay-size-fixture', user_instruction: ' a' + 'b'.repeat(4500) + ' '};
  assert.equal((await submit(padded)).status, 202);
  assert.equal((await submit({...padded, user_instruction: padded.user_instruction.trim()})).status, 409);

  const listing = await request('', 'GET');
  assert.deepEqual(listing.value.integrations, [created.value.integration]);
  assert(!JSON.stringify(listing.value).includes(created.value.token));
  const updated = await request(id, 'PATCH', {name: 'Renamed', expectedRevision: 1});
  assert.equal(updated.value.integration.revision, 2);
  assert.equal(updated.value.token, undefined);
  const rotate = await request(id + '/rotate', 'POST', {expectedRevision: 2});
  assert.equal(rotate.value.integration.revision, 3);
  assert.notEqual(rotate.value.token, created.value.token);
  assert.equal((await submit(hook)).status, 401);
  assert.equal((await submit(hook, rotate.value.token)).value.duplicate, true);
  assert.equal((await request(id, 'DELETE', {expectedRevision: 2})).value.code, 'VERSION_CONFLICT');
  assert.deepEqual((await request(id, 'DELETE', {expectedRevision: 3})).value, {deleted: true});
  assert.deepEqual((await request('', 'GET')).value.integrations, []);
});

test('an HTTP principal authenticated before rotation cannot use the rotated credential after an awaited body', async t => {
  const {payload, integrations} = await fixture(t);
  const {token, integration} = await integrations.create(payload);
  const auth = Promise.withResolvers();
  const logged = [];
  const server = await createHookServer({standalonePort: 0, integrations: {
    ...integrations, authenticate(value) {
      const principal = integrations.authenticate(value);
      auth.resolve(principal?.revision);
      return principal;
    },
  },
  sendHookMessage: async () => assert.fail('stale grant reached Book'),
  log: (event, data) => logged.push({event, data}),
  });
  t.after(() => server.close());
  const response = Promise.withResolvers();
  const request = http.request(server.standaloneUrl + '/hooks/messages', {
    method: 'POST', headers: {authorization: 'Bearer ' + token},
  }, res => {res.resume(); response.resolve(res.statusCode);});
  request.on('error', response.reject);
  t.after(() => request.destroy());
  request.write('{');
  assert.equal(await auth.promise, 1);
  await integrations.rotate(integration.id, {expectedRevision: 1});
  request.end('"character_id":"role-b","channel_id":"other-direct","visibility":"hidden","body":"data"}');
  assert.equal(await response.promise, 401);
  assert(!JSON.stringify(logged).includes(token));
});
