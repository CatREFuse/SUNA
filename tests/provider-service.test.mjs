import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {createModelProviderService} from '../src/models/provider-service.mjs';

async function fixture(t, runtime) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-provider-service-'));
  t.after(() => rm(dataDir, {force: true, recursive: true}));
  const registry = createProviderRegistry({dataDir});
  return {registry, service: createModelProviderService({registry, runtime})};
}
const api = {id: 'test', kind: 'api-key', name: 'Test', apiKey: 'private-fixture-key', models: [{id: 'm'}]};

test('state preserves built-in DSH while reporting installation availability without starting runtime', async t => {
  let health = {bundled: false}, calls = 0;
  const {service} = await fixture(t, {health: async () => {calls++; return health;}});
  assert.equal((await service.state()).providers.find(p => p.id === 'dsh').available, false);
  health = {bundled: true, status: 'stopped'};
  assert.equal((await service.state()).providers.find(p => p.id === 'dsh').available, true);
  health = {mode: 'external', version: '0.2.1'};
  assert.equal((await service.state()).providers.find(p => p.id === 'dsh').available, true);
  assert.equal(calls, 3);
  const missing = await fixture(t);
  assert.equal((await missing.service.state()).providers.find(p => p.id === 'dsh').available, false);
  const failed = await fixture(t, {health: async () => {throw Error('private status error');}});
  assert.equal((await failed.service.state()).providers.find(p => p.id === 'dsh').available, false);
});

test('mutations execute under runtime lock; API keys stay private and expected versions pass through', async t => {
  let locks = 0;
  const {service, registry} = await fixture(t, {configureModelProviders: async operation => {locks++; return operation();}});
  const initial = await service.state();
  const saved = await service.saveProvider({...api, expectedVersion: initial.version});
  assert.equal(JSON.stringify(saved).includes('private-fixture'), false);
  await assert.rejects(service.saveAssignments({worker: null, expectedVersion: initial.version}), {code: 'PROVIDER_VERSION_CONFLICT'});
  await service.saveAssignments({worker: {providerId: api.id, modelId: 'm'}});
  assert.equal((await registry.resolve('worker')).provider.apiKey, api.apiKey);
  await assert.rejects(service.deleteProvider({id: api.id}), /不存在/);
  await service.saveAssignments({worker: null});
  await service.deleteProvider({id: api.id});
  assert.equal(locks, 6);
});

test('runtime busy rejects before persistence; failures do not expose runtime secrets', async t => {
  const runtime = {configureModelProviders: async () => {throw Object.assign(Error('apiKey=private-fixture'), {code: 'MODEL_PROVIDERS_BUSY'});}};
  const {service, registry} = await fixture(t, runtime);
  await assert.rejects(service.saveProvider(api), error => error.code === 'MODEL_PROVIDERS_BUSY' && error.status === 409 && !error.message.includes('private-fixture'));
  assert.equal((await registry.publicState()).providers.length, 2);
  runtime.configureModelProviders = async action => {await action(); throw Error('Bearer private-token');};
  await assert.rejects(service.saveProvider(api), error => /已提交/.test(error.message) && !error.message.includes('private-token'));
  assert.equal((await registry.publicState()).providers.length, 3);
});

test('DSH catalog isolates Client routes, disambiguates upstream IDs and preserves model capabilities without restart', async t => {
  const catalog = {providers: [
    {id: 'vendor/a', models: [{id: 'same', name: 'A', reasoningEfforts: ['', 'low', 'high'], input: ['text', 'image']}]},
    {id: 'vendor-b', models: [{id: 'same', name: 'B', imageInput: false, reasoning: {efforts: [{id: 'off'}, {id: 'adaptive-v2'}]}, contextWindow: 64000, maxTokens: 4000}]},
    {id: 'suna-model', models: [{id: 'private'}]}, {id: 'suna-api-test', models: [{id: 'private'}]}, {id: 'suna-openai', models: [{id: 'private'}]},
  ]};
  const {service, registry} = await fixture(t, {health: async () => ({bundled: true}), modelCatalog: async source => {assert.equal(source, 'dsh'); return catalog;}, getClientModelConfig: async route => {if (route.provider === 'vendor/a') return {apiKey: 'fixture-private-native-key'}; throw Error('private auth failure');}, configureModelProviders: () => {throw Error('must not restart');}});
  await registry.saveProvider({id: 'dsh', models: [{id: 'retained', upstreamProvider: 'old', upstreamModel: 'm'}]});
  const state = await service.catalog({id: 'dsh'}), dsh = state.providers.find(p => p.id === 'dsh');
  assert.deepEqual(dsh.models.map(m => m.id), ['retained']);
  assert.deepEqual(dsh.catalogModels.map(m => m.id), ['vendor%2Fa::same', 'vendor-b::same']);
  assert.equal(dsh.catalogModels[0].upstreamModel, 'same');
  assert.equal(dsh.catalogModels[0].imageInput, true);
  assert.deepEqual(dsh.catalogModels[0].reasoningEfforts, ['', 'low', 'high']);
  assert.equal(dsh.catalogModels[0].workerSupported, true);
  assert.equal(dsh.catalogModels[1].workerSupported, false);
  assert.deepEqual(dsh.catalogModels[1].reasoningEfforts, ['off', 'adaptive-v2']);
  assert.equal(dsh.catalogModels[1].contextWindow, 64000);
  assert.equal(dsh.catalogModels[1].maxTokens, 4000);
  assert.equal(JSON.stringify(state).includes('private'), false);
});

test('OAuth live catalog keeps server order and API catalog refresh fails without making a request', async t => {
  let calls = 0;
  const {service} = await fixture(t, {modelCatalog: async source => {calls++; assert.equal(source, 'openai-auth'); return {providers: [{id: 'openai', models: [{id: 'latest'}, {id: 'other'}, {id: 'latest'}]}, {id: 'unrelated', models: [{id: 'not-openai'}]}]};}});
  const state = await service.catalog({id: 'openai-auth'});
  assert.deepEqual(state.providers.find(p => p.id === 'openai-auth').catalogModels.map(m => m.id), ['latest', 'other']);
  await service.saveProvider(api);
  await assert.rejects(service.catalog({id: api.id}), {code: 'MODEL_CATALOG_UNSUPPORTED'});
  assert.equal(calls, 1);
});

test('catalog faults preserve old enabled list and directory without exposing upstream content', async t => {
  const runtime = {health: async () => ({bundled: true}), modelCatalog: async () => {throw Error('Bearer private-upstream-token');}};
  const {service, registry} = await fixture(t, runtime);
  const before = await registry.publicState();
  await assert.rejects(service.catalog({id: 'dsh'}), error => !error.message.includes('private-upstream-token'));
  runtime.modelCatalog = async () => ({providers: 'private-upstream-body'});
  await assert.rejects(service.catalog({id: 'dsh'}), {code: 'MODEL_CATALOG_INVALID'});
  assert.deepEqual(await registry.publicState(), before);
});

test('auth passes input to runtime and exposes only safe flow fields including structured prompt', async t => {
  const input = {action: 'start'}, seen = [];
  const {service} = await fixture(t, {openaiAuth: async body => {seen.push(body); return {authorized: false, status: 'pending', id: 'attempt', url: 'https://auth.example.invalid/device?code=public', userCode: 'ABCD', prompt: {message: '输入验证码', placeholder: '验证码', type: 'text', privateGrant: 'secret'}, apiKey: 'secret', refreshToken: 'secret'};}});
  const result = await service.openaiAuth(input); await service.openaiAuth();
  assert.equal(seen[0], input); assert.equal(seen[1], undefined);
  assert.deepEqual(result.prompt, {message: '输入验证码', placeholder: '验证码', type: 'text'});
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal(result.userCode, 'ABCD');
});

test('auth failure and unavailable runtime produce safe actionable errors', async t => {
  const {service} = await fixture(t, {openaiAuth: async () => {throw Error('Bearer fixture-secret');}});
  await assert.rejects(service.openaiAuth({action: 'start'}), error => error.code === 'MODEL_PROVIDER_UNAVAILABLE' && !error.message.includes('fixture-secret'));
  const missing = await fixture(t);
  await assert.rejects(missing.service.openaiAuth(), /不可用/);
  await assert.rejects(missing.service.catalog({id: 'dsh'}), /不可用/);
});
