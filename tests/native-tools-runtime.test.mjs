import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookServer} from '../src/server.mjs';

const change = (state, enabled = true) => ({expectedVersion: state.version, targetId: state.targetId, generation: state.generation, catalogRevision: state.catalogRevision, changes: [{id: 'native:read', enabled}]});
const tool = () => ({name: 'read', description: 'Read workspace files', schemaDigest: 'schema-v1', declared: true, registered: true, configurable: true, available: true});
async function bridgeFixture(t, {supported = true} = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-native-tools-runtime-'));
  const token = 'fixture-private-bridge-token-1234567890';
  const holder = {pid: 12345, calls: [], available: true, supported, capability: true, tool: tool()};
  const server = http.createServer((req, res) => {
    holder.calls.push({method: req.method, path: req.url});
    if (req.headers.authorization !== `Bearer ${token}`) {res.writeHead(401);res.end('{}');return;}
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') {res.writeHead(holder.available ? 200 : 503);res.end(JSON.stringify({ok: true, apiVersion: 1, pluginVersion: '0.3.7', runtimeVersion: '0.2.1-rc.5', pid: holder.pid, capabilities: ['dsh-native-policy-v1',...(holder.capability ? ['runtime-native-permissions-v2'] : [])]}));return;}
    if (req.url === '/native-tools' && holder.supported) {res.end(JSON.stringify({protocolVersion: 1, tools: [holder.tool]}));return;}
    res.writeHead(404);res.end(JSON.stringify({error: 'fixture private-token must not surface'}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const discoveryFile = path.join(dataDir, 'fixture-connection.json');
  await writeFile(discoveryFile, JSON.stringify({apiVersion: 1, endpoint, token, pid: holder.pid, createdAt: 'fixture-generation'}));
  await writeFile(path.join(dataDir, 'runtime-external.json'), JSON.stringify({mode: 'external', discoveryFile, provider: 'fixture', model: 'fixture'}));
  const runtime = createDshRuntime({dataDir, runtimeDir: path.join(dataDir, 'missing-runtime')});
  t.after(async () => {await runtime.close();await new Promise(resolve => server.close(resolve));await rm(dataDir, {recursive: true, force: true});});
  return {dataDir, runtime, holder, token, endpoint};
}

test('stopped runtime native-tools GET does not start DSH or create profile/session data', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-native-tools-stopped-'));
  const runtime = createDshRuntime({dataDir, runtimeDir: path.join(dataDir, 'missing-runtime')});
  t.after(async () => {await runtime.close();await rm(dataDir, {recursive: true, force: true});});
  const state = await runtime.getNativeTools();
  assert.equal(state.status, 'disconnected');assert.equal(state.generation, null);assert.equal(state.catalogRevision, null);assert.deepEqual(state.tools, []);
  assert.equal((await runtime.health()).status, 'stopped');
  await assert.rejects(readFile(path.join(dataDir, 'dsh-home/profiles/suna/package.json')), {code: 'ENOENT'});
  await assert.rejects(runtime.setNativeTools(change(state)), {code: 'NATIVE_TOOLS_UNAVAILABLE'});
});

test('old live bridge honestly reports unsupported and uses only authenticated read endpoints', async t => {
  const {runtime, holder, dataDir, token} = await bridgeFixture(t, {supported: false});
  const state = await runtime.getNativeTools();
  assert.equal(state.status, 'unsupported');assert.deepEqual(state.tools, []);assert.equal(typeof state.generation, 'string');
  assert.equal(JSON.stringify(state).includes(token), false);assert.equal(JSON.stringify(state).includes(dataDir), false);
  assert.deepEqual(holder.calls.map(call => call.path), ['/health', '/native-tools']);
  assert.ok(holder.calls.every(call => call.method === 'GET'));
});

test('real runtime policy calls persist privately without touching external connection or model settings', async t => {
  const {runtime, holder, dataDir, token} = await bridgeFixture(t);
  const externalFile = path.join(dataDir, 'runtime-external.json'), original = await readFile(externalFile, 'utf8');
  holder.tool.parameters = {default: token, path: dataDir};holder.tool.config = {apiKey: token};holder.tool.description = `Read workspace files ${token}`;
  const initial = await runtime.getNativeTools(), saved = await runtime.setNativeTools(change(initial));
  assert.equal(saved.tools[0].configuredEnabled, true);assert.equal(saved.tools[0].effectiveEnabled, true);
  assert.equal(await readFile(externalFile, 'utf8'), original);
  assert.equal(JSON.stringify(saved).includes(token), false);assert.equal(JSON.stringify(saved).includes(dataDir), false);
  assert.ok(holder.calls.every(call => call.method === 'GET' && ['/health', '/native-tools'].includes(call.path)));
  assert.equal(JSON.stringify(JSON.parse(await readFile(path.join(dataDir, 'runtime-native-tools.json'), 'utf8'))).includes(token), false);
});

test('pid/schema changes reject stale edits; transport loss clears capability but preserves intent', async t => {
  const {runtime, holder} = await bridgeFixture(t);
  const saved = await runtime.setNativeTools(change(await runtime.getNativeTools()));
  holder.pid++;
  await assert.rejects(runtime.setNativeTools(change(saved, false)), {code: 'NATIVE_TOOLS_GENERATION_CHANGED'});
  const current = await runtime.getNativeTools();assert.equal(current.targetId, saved.targetId);assert.notEqual(current.generation, saved.generation);
  holder.tool.schemaDigest = 'schema-v2';
  await assert.rejects(runtime.setNativeTools(change(current, false)), {code: 'NATIVE_TOOLS_CATALOG_CHANGED'});
  holder.available = false;
  const offline = await runtime.getNativeTools();assert.equal(offline.status, 'unavailable');assert.equal(offline.tools[0].configuredEnabled, true);assert.equal(offline.tools[0].effectiveEnabled, false);
  await runtime.setNativeTools(change(offline, false));
  holder.available = true;assert.equal((await runtime.getNativeTools()).tools[0].configuredEnabled, false);
});

test('phase-one catalog configurable:false remains unavailable and cannot be enabled', async t => {
  const {runtime, holder} = await bridgeFixture(t);
  holder.tool.configurable = false;holder.tool.available = false;holder.tool.reason = 'EXECUTION_GATE_UNAVAILABLE';
  const state = await runtime.getNativeTools();
  assert.equal(state.status, 'connected');assert.equal(state.tools[0].registered, true);assert.equal(state.tools[0].available, false);
  await assert.rejects(runtime.setNativeTools(change(state)), {code: 'NATIVE_TOOL_UNAVAILABLE'});
});

test('catalog registration cannot bypass a missing native authorization capability', async t => {
  const {runtime,holder}=await bridgeFixture(t);holder.capability=false;
  const state=await runtime.getNativeTools();assert.equal(state.tools[0].registered,true);assert.equal(state.tools[0].available,false);assert.equal(state.tools[0].effectiveEnabled,false);
  await assert.rejects(runtime.setNativeTools(change(state)),{code:'NATIVE_TOOL_UNAVAILABLE'});
});

async function apiFixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-native-tools-api-'));
  const holder = {catalog: {targetId: 'api-owned', generation: 'api-generation', status: 'connected', runtimeVersion: 'fixture', bridgeVersion: 'fixture', tools: [tool()]}};
  const runtime = createDshRuntime({dataDir: path.join(dataDir, 'runtime'), runtimeDir: path.join(dataDir, 'missing-runtime'), nativeToolsCatalogProvider: async () => holder.catalog});
  const app = await createBookServer({projectRoot: dataDir, dataDir, runtime, port: 0, workerClient: {request: async () => {throw new Error('No model calls in management tests');}}});
  t.after(async () => {await app.close();await rm(dataDir, {recursive: true, force: true});});
  async function call(body, {native = true, csrf = true, method = body === undefined ? 'GET' : 'POST', origin} = {}) {
    const headers = {'content-type': 'application/json', ...(origin ? {origin} : {})};
    if (native) headers['x-sandbook-native'] = app.nativeHeaders['x-sandbook-native'];
    if (csrf) headers['x-sandbook-csrf'] = app.nativeHeaders['x-sandbook-csrf'];
    const response = await fetch(app.url + '/api/runtime/native-tools', {method, headers, ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    return {status: response.status, body: await response.json()};
  }
  return {app, runtime, holder, call};
}

test('native-tools HTTP read is public-safe; every mutation requires native plus CSRF and same origin', async t => {
  const {call, runtime} = await apiFixture(t);
  const initial = await call(undefined, {native: false, csrf: false});assert.equal(initial.status, 200);
  for (const [options, code] of [[{native: false}, 'NATIVE_REQUIRED'], [{csrf: false}, 'CSRF_REQUIRED'], [{origin: 'https://attacker.invalid'}, 'ORIGIN_REJECTED']]) {
    const response = await call(change(initial.body), options);assert.equal(response.status, 403);assert.equal(response.body.code, code);
  }
  assert.equal((await call(change(initial.body), {method: 'PATCH'})).status, 404);
  assert.equal((await runtime.getNativeTools()).version, 0);
  assert.equal((await runtime.health()).status, 'stopped');
});

test('native-tools HTTP success/conflict/offline withdrawal preserve the exact safe DTO', async t => {
  const {call, holder} = await apiFixture(t);
  const before = (await call()).body, saved = await call(change(before));assert.equal(saved.status, 200);
  assert.equal(saved.body.tools[0].effectiveEnabled, true);
  assert.deepEqual(Object.keys(saved.body).sort(), ['catalogRevision', 'generation', 'status', 'targetId', 'tools', 'version']);
  const stale = await call(change(before));assert.equal(stale.status, 409);assert.equal(stale.body.code, 'NATIVE_TOOLS_VERSION_CONFLICT');
  holder.catalog = {...holder.catalog, status: 'disconnected', generation: null, tools: []};
  const offline = (await call()).body;
  const denied = await call(change(offline));assert.equal(denied.status, 503);assert.equal(denied.body.code, 'NATIVE_TOOLS_UNAVAILABLE');
  const disabled = await call(change(offline, false));assert.equal(disabled.status, 200);assert.equal(disabled.body.tools[0].configuredEnabled, false);
});
