import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, stat, symlink, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createNativeToolsPolicy} from '../src/runtime/native-tools-policy.mjs';

const fixtureCatalog = () => ({targetId: 'owned-home', generation: 'generation-1', status: 'connected', runtimeVersion: '0.2.1-rc.5', bridgeVersion: '0.3.7', tools: [
  {name: 'read', description: 'Read a workspace file', available: true, enableAllowed: true, schemaDigest: 'read-schema-1'},
  {name: 'bash', description: 'Run a command', available: false, enableAllowed: false, reason: 'BACKEND_UNSUPPORTED', schemaDigest: 'bash-schema-1'},
]});
const change = (state, id = 'native:read', enabled = true) => ({expectedVersion: state.version, targetId: state.targetId, generation: state.generation, catalogRevision: state.catalogRevision, changes: [{id, enabled}]});
async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-native-tools-policy-'));
  const holder = {catalog: fixtureCatalog(), calls: 0};
  const catalogProvider = async () => {holder.calls++; return structuredClone(holder.catalog);};
  const policy = createNativeToolsPolicy({dataDir, catalogProvider});
  t.after(async () => {await policy.close(); await rm(dataDir, {recursive: true, force: true});});
  return {dataDir, holder, policy, catalogProvider, file: path.join(dataDir, 'runtime-native-tools.json')};
}

test('native tools default disabled; reads do not create policy or expose schemas/configuration', async t => {
  const {policy, holder, file} = await fixture(t);
  holder.catalog.tools[0].parameters = {apiKey: 'private-schema-secret', cwd: '/private/fixture/path'};
  holder.catalog.tools[0].config = {token: 'private-config-secret'};
  const state = await policy.state();
  assert.equal(state.version, 0); assert.equal(state.status, 'connected');
  assert.ok(state.tools.every(tool => !tool.configuredEnabled && !tool.effectiveEnabled));
  assert.equal(state.tools.find(tool => tool.name === 'read').registered, true);
  assert.equal(JSON.stringify(state).includes('private-'), false);
  await assert.rejects(readFile(file), {code: 'ENOENT'});
});

test('atomic allowlist persists privately, survives reopen and leaves model configuration unchanged', async t => {
  const {policy, dataDir, file, catalogProvider} = await fixture(t);
  const providerFile = path.join(dataDir, 'model-providers.json'), providerBytes = '{"secret":"untouched-model-key","version":22}';
  await writeFile(providerFile, providerBytes);
  const saved = await policy.update(change(await policy.state()));
  assert.equal(saved.version, 1); assert.equal(saved.tools.find(tool => tool.name === 'read').effectiveEnabled, true);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {schemaVersion: 1, version: 1, targets: [{targetId: 'owned-home', enabled: ['native:read']}]});
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await readFile(providerFile, 'utf8'), providerBytes);
  const reopened = createNativeToolsPolicy({dataDir, catalogProvider});
  try {assert.deepEqual(await reopened.state(), saved);} finally {await reopened.close();}
});

test('CAS is mandatory, precedes idempotence, and serializes separate instances', async t => {
  const {policy, dataDir, catalogProvider} = await fixture(t), initial = await policy.state();
  const second = createNativeToolsPolicy({dataDir, catalogProvider});
  try {
    const results = await Promise.allSettled([policy.update(change(initial)), second.update(change(initial))]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'NATIVE_TOOLS_VERSION_CONFLICT');
    await assert.rejects(policy.update(change(initial)), {code: 'NATIVE_TOOLS_VERSION_CONFLICT'});
    const invalid = change(await policy.state()); delete invalid.expectedVersion;
    assert.throws(() => policy.update(invalid), {code: 'NATIVE_TOOLS_INVALID'});
  } finally {await second.close();}
});

test('disconnection clears effective capability, rejects enable, permits explicit offline revocation', async t => {
  const {policy, holder} = await fixture(t);
  await policy.update(change(await policy.state()));
  holder.catalog.status = 'disconnected'; holder.catalog.generation = null; holder.catalog.tools = [];
  const offline = await policy.state();
  const tool = offline.tools.find(tool => tool.name === 'read');
  assert.equal(tool.configuredEnabled, true); assert.equal(tool.effectiveEnabled, false); assert.equal(tool.available, false); assert.equal(tool.registered, false);
  assert.equal(offline.catalogRevision, null);
  await assert.rejects(policy.update(change(offline)), {code: 'NATIVE_TOOLS_UNAVAILABLE'});
  const revoked = await policy.update(change(offline, 'native:read', false));
  assert.equal(revoked.tools.find(tool => tool.name === 'read').configuredEnabled, false);
  holder.catalog = fixtureCatalog();
  assert.equal((await policy.state()).tools.find(tool => tool.name === 'read').configuredEnabled, false);
});

test('target changes isolate settings and reject the old target without overwriting either scope', async t => {
  const {policy, holder} = await fixture(t), original = await policy.update(change(await policy.state()));
  holder.catalog.targetId = 'external-home';
  await assert.rejects(policy.update(change(original, 'native:read', false)), {code: 'NATIVE_TOOLS_TARGET_CHANGED'});
  assert.equal((await policy.state()).tools.find(tool => tool.name === 'read').configuredEnabled, false);
  holder.catalog.targetId = 'owned-home';
  assert.equal((await policy.state()).tools.find(tool => tool.name === 'read').configuredEnabled, true);
});

test('connection generation, schema, bridge version and runtime version reject stale drafts', async t => {
  const {policy, holder} = await fixture(t);
  let before = await policy.state(); holder.catalog.generation = 'generation-2';
  await assert.rejects(policy.update(change(before)), {code: 'NATIVE_TOOLS_GENERATION_CHANGED'});
  for (const mutate of [() => holder.catalog.tools[0].schemaDigest = 'read-schema-2', () => holder.catalog.bridgeVersion = '0.3.8', () => holder.catalog.runtimeVersion = '0.2.1-rc.6']) {
    before = await policy.state(); mutate();
    await assert.rejects(policy.update(change(before)), {code: 'NATIVE_TOOLS_CATALOG_CHANGED'});
  }
});

test('unregistered reviewed declaration can save intent; unknown and unsupported backends cannot', async t => {
  const {policy, holder} = await fixture(t);
  holder.catalog.tools.push({name: 'glob', description: 'Glob', declared: true, registered: false, available: false, enableAllowed: true, reason: 'NOT_MOUNTED', schemaDigest: 'glob-schema'});
  const state = await policy.state();
  await assert.rejects(policy.update(change(state, 'native:invented')), {code: 'NATIVE_TOOL_UNKNOWN'});
  await assert.rejects(policy.update(change(state, 'native:bash')), {code: 'NATIVE_TOOL_UNAVAILABLE'});
  const pending = await policy.update(change(state, 'native:glob'));
  assert.equal(pending.tools.find(tool => tool.name === 'glob').configuredEnabled, true);
  assert.equal(pending.tools.find(tool => tool.name === 'glob').effectiveEnabled, false);
  holder.catalog.tools.find(tool => tool.name === 'glob').registered = true;
  holder.catalog.tools.find(tool => tool.name === 'glob').available = true;
  assert.equal((await policy.state()).tools.find(tool => tool.name === 'glob').effectiveEnabled, true);
});

test('missing explicit backend approval cannot enable a seemingly available registered tool', async t => {
  const {policy, holder} = await fixture(t);delete holder.catalog.tools[0].enableAllowed;
  const state = await policy.state();assert.equal(state.tools.find(tool => tool.name === 'read').available, false);
  await assert.rejects(policy.update(change(state)), {code: 'NATIVE_TOOL_UNAVAILABLE'});
});

test('one invalid item rejects the whole batch; removed tools can still be disabled', async t => {
  const {policy, holder, file} = await fixture(t), before = await policy.state();
  const batch = change(before); batch.changes.push({id: 'native:bash', enabled: true});
  await assert.rejects(policy.update(batch), {code: 'NATIVE_TOOL_UNAVAILABLE'});
  await assert.rejects(readFile(file), {code: 'ENOENT'});
  await policy.update(change(before)); holder.catalog.tools = [];
  const removed = await policy.state();
  assert.equal(removed.tools[0].reason, 'TOOL_NOT_REGISTERED');
  assert.equal(removed.tools[0].effectiveEnabled, false);
  assert.equal((await policy.update(change(removed, 'native:read', false))).tools.length, 0);
});

test('catalog changes at commit boundary cannot save a stale enable', async t => {
  const {dataDir} = await fixture(t); let calls = 0;
  const policy = createNativeToolsPolicy({dataDir, catalogProvider: async () => ({...fixtureCatalog(), generation: ++calls >= 3 ? 'generation-new' : 'generation-1'})});
  try {await assert.rejects(policy.update(change(await policy.state())), {code: 'NATIVE_TOOLS_GENERATION_CHANGED'}); await assert.rejects(readFile(path.join(dataDir, 'runtime-native-tools.json')), {code: 'ENOENT'});}
  finally {await policy.close();}
});

test('malformed/duplicate/oversized inputs fail without writes and secrets are projected out', async t => {
  const {policy, holder} = await fixture(t), before = await policy.state();
  for (const input of [null, {...change(before), token: 'untrusted'}, {...change(before), changes: [{id: 'read', enabled: true}]}, {...change(before), changes: [{id: 'native:read', enabled: 'true'}]}, {...change(before), changes: [change(before).changes[0], change(before).changes[0]]}, {...change(before), targetId: '../other'}]) assert.throws(() => policy.update(input), {code: 'NATIVE_TOOLS_INVALID'});
  holder.catalog.tools[0].description = 'token=private-secret';
  assert.equal(JSON.stringify(await policy.state()).includes('private-secret'), false);
  holder.catalog.tools.push({...holder.catalog.tools[0]});
  await assert.rejects(policy.state(), {code: 'NATIVE_TOOLS_CATALOG_INVALID'});
});

test('corrupt files and symlinks fail closed without reading external file contents', async t => {
  const {policy, file, dataDir} = await fixture(t);
  await writeFile(file, '{invalid private-file-key');
  await assert.rejects(policy.state(), error => error.code === 'NATIVE_TOOLS_FILE_INVALID' && !error.message.includes('private-file-key'));
  await rm(file); const external = path.join(dataDir, 'private-secret.json'); await writeFile(external, 'do-not-read'); await symlink(external, file);
  await assert.rejects(policy.state(), {code: 'NATIVE_TOOLS_FILE_INVALID'});
  assert.equal(await readFile(external, 'utf8'), 'do-not-read');
});

test('close is idempotent, drains pending work and rejects late mutations', async t => {
  const {dataDir} = await fixture(t); let release;
  const policy = createNativeToolsPolicy({dataDir, catalogProvider: async () => {await new Promise(resolve => release = resolve); return fixtureCatalog();}});
  const pending = policy.state();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  const first = policy.close(), second = policy.close(); assert.equal(first, second);
  release(); await assert.rejects(pending, {code: 'NATIVE_TOOLS_CLOSED'}); await first;
  await assert.rejects(policy.state(), {code: 'NATIVE_TOOLS_CLOSED'});
});
