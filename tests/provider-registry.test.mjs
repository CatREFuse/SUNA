import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, readFile, rm, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';

async function fixture(t, legacy) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-registry-'));
  t.after(() => rm(dataDir, {recursive: true, force: true}));
  if (legacy) await writeFile(path.join(dataDir, 'runtime-model.json'), JSON.stringify(legacy));
  return {dataDir, registry: createProviderRegistry({dataDir}), file: path.join(dataDir, 'model-providers.json')};
}
const provider = (id = 'a', extra = {}) => ({id, kind: 'api-key', name: `Provider ${id}`, baseURL: 'https://example.invalid/v1', apiKey: 'fixture-private-key', models: [{id: 'model', reasoningEfforts: ['', 'low', 'high']}], ...extra});
const selection = (providerId = 'a', reasoningEffort = 'low') => ({providerId, modelId: 'model', reasoningEffort});

test('multiple providers retain independent secrets; public responses never expose keys; durable restrictive file', async t => {
  const {registry, dataDir, file} = await fixture(t);
  await registry.saveProvider(provider());
  const publicState = await registry.saveProvider(provider('b', {apiKey: 'second-fixture-secret'}));
  assert.equal(publicState.providers.length, 4);
  assert.equal(JSON.stringify(publicState).includes('fixture'), false);
  assert.equal(publicState.providers.find(p => p.id === 'a').hasApiKey, true);
  await registry.saveAssignments({conversation: selection(), worker: selection('b'), tone: selection()});
  assert.equal((await registry.resolve('worker')).provider.apiKey, 'second-fixture-secret');
  await registry.saveProvider({id: 'a', name: 'Renamed'});
  assert.equal((await registry.resolve('tone')).provider.apiKey, 'fixture-private-key');
  await registry.saveProvider({id: 'b', apiKey: ''});
  assert.equal((await registry.publicState()).providers.find(p => p.id === 'b').hasApiKey, false);
  assert.deepEqual(await createProviderRegistry({dataDir}).internalState(), await registry.internalState());
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('migration preserves independent API OAuth DSH configuration and never edits legacy bytes', async t => {
  const legacy = {source: 'dsh', provider: 'deepseek-official', model: 'dsh-model', apiKey: 'dsh-secret-not-client', clientSource: 'openai-auth', clientOpenAI: {model: 'auth-model'}, clientConfig: {model: 'api-model', models: ['image'], imageModels: ['image'], baseURL: 'https://example.invalid/v1', apiKey: 'api-fixture-key', reasoningEffort: 'high'}};
  const {registry, dataDir} = await fixture(t, legacy);
  const before = await readFile(path.join(dataDir, 'runtime-model.json'), 'utf8');
  assert.equal((await registry.resolve('conversation')).provider.kind, 'dsh');
  assert.equal((await registry.resolve('conversation')).selection.modelId, 'deepseek-official::dsh-model');
  assert.equal((await registry.resolve('conversation')).model.upstreamModel, 'dsh-model');
  assert.equal((await registry.resolve('worker')).selection.modelId, 'auth-model');
  assert.equal((await registry.resolve('tone')).provider.kind, 'openai-auth');
  const state = await registry.internalState();
  assert.equal(state.providers.find(p => p.id === 'client-api').apiKey, 'api-fixture-key');
  assert.deepEqual(state.providers.find(p => p.id === 'client-api').models[1].input, ['text', 'image']);
  assert.equal(state.providers.find(p => p.id === 'client-api').models[1].imageInput, true);
  assert.equal(JSON.stringify(state).includes('dsh-secret-not-client'), false);
  assert.equal(await readFile(path.join(dataDir, 'runtime-model.json'), 'utf8'), before);
});

test('legacy API and OAuth defaults migrate without fabricated model catalogs', async t => {
  for (const source of ['client', 'openai-auth']) {
    const config = source === 'client' ? {model: 'model', apiKey: 'fixture'} : {source, model: 'model'};
    const {registry} = await fixture(t, config);
    const resolved = await registry.resolve('conversation');
    assert.equal(resolved.selection.modelId, 'model');
    assert.equal(resolved.provider.kind, source === 'client' ? 'api-key' : source);
    assert.deepEqual(resolved.provider.catalogModels, []);
    assert.equal((await registry.resolve('worker')).selection.modelId, 'model');
  }
  const {registry} = await fixture(t);
  await assert.rejects(registry.resolve('conversation'), {code: 'MODEL_NOT_CONFIGURED'});
});

test('referenced provider deletion and model removal are atomic; overrides clear back to inherited route', async t => {
  const {registry, file} = await fixture(t);
  await registry.saveProvider(provider()); await registry.saveProvider(provider('b'));
  await registry.saveAssignments({worker: selection(), workerOverrides: {diary: selection('b', 'high')}});
  assert.equal((await registry.resolve('worker', 'diary')).selection.providerId, 'b');
  const before = await readFile(file, 'utf8');
  await assert.rejects(registry.deleteProvider('b'), /不存在/);
  await assert.rejects(registry.saveProvider({id: 'b', models: []}), /可用列表/);
  assert.equal(await readFile(file, 'utf8'), before);
  await registry.saveAssignments({workerOverrides: {diary: null}});
  assert.equal((await registry.resolve('worker', 'diary')).selection.providerId, 'a');
  await registry.deleteProvider('b');
  await assert.rejects(registry.deleteProvider('openai-auth'), /内置/);
  await assert.rejects(registry.saveAssignments({workerOverrides: {constructor: selection()}}), /名称/);
});

test('version conflicts serialize simultaneous instances and preserve updates after a rejected mutation', async t => {
  const {registry, dataDir} = await fixture(t);
  const version = (await registry.publicState()).version;
  const other = createProviderRegistry({dataDir});
  const results = await Promise.allSettled([registry.saveProvider({...provider(), expectedVersion: version}), other.saveProvider({...provider('b'), expectedVersion: version})]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'PROVIDER_VERSION_CONFLICT');
  await other.saveProvider(provider('b'));
  assert.equal((await registry.publicState()).providers.filter(p => p.kind === 'api-key').length, 2);
});

test('catalog refresh preserves user-enabled models and assignments even if upstream temporarily removes model', async t => {
  const {registry} = await fixture(t);
  await registry.saveProvider({id: 'openai-auth', models: [{id: 'model'}]});
  await registry.saveAssignments({conversation: selection('openai-auth', '')});
  const state = await registry.updateCatalog('openai-auth', [{id: 'new-model', name: 'Latest'}]);
  assert.deepEqual(state.providers.find(p => p.id === 'openai-auth').models, [{id: 'model'}]);
  assert.equal((await registry.resolve('conversation')).selection.modelId, 'model');
  assert.deepEqual(state.providers.find(p => p.id === 'openai-auth').catalogModels, [{id: 'new-model', name: 'Latest'}]);
});

test('catalog safely refreshes enabled capabilities while preserving unsupported saved effort until explicit correction', async t => {
  const {registry, dataDir} = await fixture(t);
  await registry.saveProvider({id: 'dsh', models: [{id: 'm', upstreamProvider: 'native', upstreamModel: 'm'}, {id: 'retained'}]});
  const selected = {providerId: 'dsh', modelId: 'm', reasoningEffort: 'high'};
  await registry.saveAssignments({conversation: selected, tone: selected});
  const before = (await registry.publicState()).assignments;
  const state = await registry.updateCatalog('dsh', [{id: 'm', reasoningEfforts: ['off', 'low'], imageInput: true, input: ['text', 'image'], workerSupported: false, contextWindow: 128000, maxTokens: 8192}, {id: 'new'}]);
  assert.deepEqual(state.assignments, before);
  const models = state.providers.find(p => p.id === 'dsh').models;
  assert.deepEqual(models.map(m => m.id), ['m', 'retained']);
  assert.deepEqual(models[0].reasoningEfforts, ['off', 'low']);
  assert.equal(models[0].contextWindow, 128000);
  assert.equal(models[0].upstreamProvider, 'native');
  assert.deepEqual((await createProviderRegistry({dataDir}).publicState()).assignments, before);
  await assert.rejects(registry.resolve('conversation'), /不支持/);
  await assert.rejects(registry.resolve('tone'), {code: 'WORKER_MODEL_UNSUPPORTED'});
  await assert.rejects(registry.saveAssignments({conversation: selected}), /不支持/);
  await registry.saveAssignments({conversation: {...selected, reasoningEffort: 'off'}});
  assert.equal((await registry.resolve('conversation')).selection.reasoningEffort, 'off');
  // An unrelated update does not prevent users from fixing stale routes later.
  await registry.saveProvider(provider());
  assert.deepEqual((await registry.publicState()).assignments.tone, selected);
});

test('DSH supports Tone and Worker routes; unsupported reasoning remains atomic', async t => {
  const {registry, file} = await fixture(t);
  await registry.saveProvider(provider());
  await registry.saveProvider({id: 'dsh', models: [{id: 'model', upstreamProvider: 'native'}]});
  await registry.saveAssignments({conversation: selection('dsh'), worker: selection()});
  await registry.saveAssignments({tone: selection('dsh'), worker: selection('dsh'), workerOverrides: {dream: selection('dsh')}});
  for (const [use, name] of [['tone', undefined], ['worker', undefined], ['worker', 'dream']]) {
    const resolved = await registry.resolve(use, name);
    assert.equal(resolved.provider.kind, 'dsh');
    assert.equal(resolved.model.upstreamProvider, 'native');
    assert.equal(resolved.provider.apiKey, undefined);
  }
  const before = await readFile(file, 'utf8');
  await assert.rejects(registry.saveAssignments({worker: selection('a', 'ultra')}), /不支持/);
  assert.equal(await readFile(file, 'utf8'), before);
});

test('invalid duplicate IDs names endpoints size and model metadata do not alter registry', async t => {
  const {registry, file} = await fixture(t);
  await registry.saveProvider(provider());
  const before = await readFile(file, 'utf8');
  for (const input of [provider('b', {name: 'Provider a'}), provider('b', {models: ['same', 'same']}), provider('b', {baseURL: 'https://user:pass@example.invalid'}), provider('b', {baseURL: 'https://example.invalid?api_key=fixture'}), provider('b', {models: [{id: 'x', reasoningEfforts: ['invalid effort']}]}), provider('b', {apiKey: 'x'.repeat(17000)}), provider('../escape'), {id: 'a', kind: 'dsh'}, {id: 'openai-auth', apiKey: 'fixture'}]) await assert.rejects(registry.saveProvider(input));
  await assert.rejects(registry.saveProvider(provider('b', {models: Array.from({length: 501}, (_, i) => `m${i}`)})));
  assert.equal(await readFile(file, 'utf8'), before);
});

test('native opaque reasoning IDs and off are preserved; unsupported workers fail closed', async t => {
  const {registry} = await fixture(t);
  await registry.saveProvider({id: 'dsh', models: [{id: 'native', reasoningEfforts: ['off', 'adaptive-v2'], workerSupported: true, contextWindow: 128000, maxTokens: 8192}, {id: 'oauth', workerSupported: false}]});
  for (const reasoningEffort of ['off', 'adaptive-v2']) {
    await registry.saveAssignments({tone: {providerId: 'dsh', modelId: 'native', reasoningEffort}});
    const route = await registry.resolve('tone');
    assert.equal(route.selection.reasoningEffort, reasoningEffort);
    assert.equal(route.model.contextWindow, 128000);
    assert.equal(route.model.maxTokens, 8192);
  }
  await assert.rejects(registry.saveAssignments({tone: {providerId: 'dsh', modelId: 'native', reasoningEffort: 'undeclared'}}), /无效|不支持/);
  await assert.rejects(registry.saveAssignments({worker: {providerId: 'dsh', modelId: 'oauth'}}), {code: 'WORKER_MODEL_UNSUPPORTED'});
  await registry.saveAssignments({conversation: {providerId: 'dsh', modelId: 'oauth'}});
});

test('public and internal snapshots are independent copies; corrupt persistence fails closed', async t => {
  const {registry, file} = await fixture(t);
  await registry.saveProvider(provider());
  const state = await registry.internalState(); state.providers.length = 0;
  assert.equal((await registry.publicState()).providers.length, 3);
  await writeFile(file, '{broken');
  await assert.rejects(registry.publicState());
  assert.equal(await readFile(file, 'utf8'), '{broken');
});

test('profile compression inherits the worker model and supports its own reasoning override', async t => {
  const {registry} = await fixture(t);
  await registry.saveProvider(provider());
  await registry.saveAssignments({worker:selection('a','low')});
  const worker = 'person_profile_compression';
  assert.equal((await registry.resolve('worker',worker)).selection.reasoningEffort,'low');
  await registry.saveAssignments({workerOverrides:{[worker]:selection('a','high')}});
  assert.equal((await registry.resolve('worker',worker)).selection.reasoningEffort,'high');
  assert.equal((await registry.resolve('worker')).selection.reasoningEffort,'low');
});
