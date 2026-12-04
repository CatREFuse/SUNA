import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {createModelProviderService} from '../src/models/provider-service.mjs';
import {normalizePricing} from '../src/models/model-pricing.mjs';
import {OPENAI_PRICE_ROWS} from '../src/models/official-model-prices.mjs';

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-provider-pricing-'));
  t.after(() => rm(dataDir, {recursive: true, force: true}));
  return {dataDir, file: path.join(dataDir, 'model-providers.json'), registry: createProviderRegistry({dataDir})};
}
const auth = state => state.providers.find(p => p.id === 'openai-auth');
const custom = value => normalizePricing({currency: 'CNY', unitTokens: 1000000, inputPer1M: value, outputPer1M: 0, cacheReadPer1M: null, cacheWritePer1M: {'30m': null, '12h': null}, serviceTier: 'standard', source: 'https://vendor.invalid/pricing', verifiedAt: '2026-10-31', origin: 'custom', userOverride: true});

test('normal registry load migrates existing eight OAuth models once, bumps version, never enables models or changes assignments', async t => {
  const {dataDir, registry, file} = await fixture(t);
  const initial = await registry.internalState(); delete initial.pricingSchemaVersion;
  auth(initial).models = OPENAI_PRICE_ROWS.map(([id]) => ({id}));
  initial.assignments.conversation = {providerId: 'openai-auth', modelId: 'gpt-6.1-sol', reasoningEffort: ''};
  await writeFile(file, JSON.stringify(initial));
  const loaded = await registry.publicState();
  assert.equal(loaded.version, initial.version + 1); assert.equal(loaded.pricingSchemaVersion, 1);
  assert.deepEqual(loaded.assignments, initial.assignments);
  assert.deepEqual(auth(loaded).models.map(m => m.id), auth(initial).models.map(m => m.id));
  assert.equal(auth(loaded).models.every(m => m.pricing.currency === 'USD' && m.pricing.verifiedAt === '2026-10-31'), true);
  assert.equal(auth(loaded).models[0].pricing.inputPer1M, 2);
  const persisted = await readFile(file, 'utf8');
  await registry.publicState(); await createProviderRegistry({dataDir}).publicState();
  assert.equal(await readFile(file, 'utf8'), persisted);
  await assert.rejects(registry.saveProvider({id: 'openai-auth', expectedVersion: initial.version}), {code: 'PROVIDER_VERSION_CONFLICT'});
});

test('migration preserves explicit null, zero custom rates and partial user objects', async t => {
  const {registry, file} = await fixture(t), initial = await registry.internalState(); delete initial.pricingSchemaVersion;
  auth(initial).models = [{id: 'gpt-6.1-sol', pricing: null}, {id: 'gpt-6-sol', pricing: {currency: 'CNY', inputPer1M: 0}}, {id: 'gpt-6-luna'}];
  await writeFile(file, JSON.stringify(initial));
  const models = auth(await registry.publicState()).models;
  assert.equal(models[0].pricing, null); assert.equal(models[1].pricing.inputPer1M, 0);
  assert.equal(models[1].pricing.outputPer1M, null); assert.equal(models[1].pricing.currency, 'CNY');
  assert.equal(models[2].pricing.inputPer1M, .1);
});

test('new exact official models get defaults, proxy labels and unknown names get no invented price', async t => {
  const {registry} = await fixture(t);
  const a = await registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol'}, {id: 'gpt-6.1-sol-custom'}]});
  assert.equal(auth(a).models[0].pricing.inputPer1M, 2); assert.equal(auth(a).models[1].pricing, undefined);
  const b = await registry.saveProvider({id: 'proxy', kind: 'api-key', name: 'OpenAI', upstreamProvider: 'openai', baseURL: 'https://proxy.invalid/v1', apiKey: 'fixture-secret', models: [{id: 'gpt-6.1-sol'}]});
  assert.equal(b.providers.find(p => p.id === 'proxy').models[0].pricing, undefined);
  assert.equal(JSON.stringify(b).includes('fixture-secret'), false);
  const c = await registry.saveProvider({id: 'direct', kind: 'api-key', name: 'Direct', api: 'openai-responses', baseURL: 'https://api.openai.com/v1', models: [{id: 'gpt-6.1-terra'}]});
  assert.equal(c.providers.find(p => p.id === 'direct').models[0].pricing.inputPer1M, 1);
});

test('editing price survives old drafts without price fields, catalog refresh, deselect/reselect and restart', async t => {
  const {registry, dataDir} = await fixture(t);
  await registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol'}]});
  await registry.updateCatalog('openai-auth', [{id: 'gpt-6.1-sol'}]);
  await registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol', pricing: custom(0)}]});
  await registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol', name: 'renamed'}]});
  const refreshed = await registry.updateCatalog('openai-auth', [{id: 'gpt-6.1-sol', contextWindow: 9999, pricing: {inputPer1M: 900}}]);
  assert.deepEqual(auth(refreshed).models[0].pricing, custom(0)); assert.equal(auth(refreshed).models[0].contextWindow, 9999);
  assert.deepEqual(auth(refreshed).catalogModels[0].pricing, custom(0));
  await registry.saveProvider({id: 'openai-auth', models: []});
  const selected = await registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol'}]});
  assert.deepEqual(auth(selected).models[0].pricing, custom(0));
  assert.deepEqual(auth(await createProviderRegistry({dataDir}).publicState()).models[0].pricing, custom(0));
});

test('explicit null stays unconfigured and edited official rate is marked a user override', async t => {
  const {registry} = await fixture(t);
  const seeded = await registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol'}]});
  const edited = auth(seeded).models[0]; edited.pricing.inputPer1M = 0;
  const saved = await registry.saveProvider({id: 'openai-auth', models: [edited]});
  assert.equal(auth(saved).models[0].pricing.origin, 'custom'); assert.equal(auth(saved).models[0].pricing.userOverride, true);
  await registry.saveProvider({id: 'openai-auth', models: [{id: edited.id, pricing: null}]});
  await registry.updateCatalog('openai-auth', [{id: edited.id}]);
  assert.equal(auth(await registry.publicState()).models[0].pricing, null);
});

test('bad pricing is atomic, never persists extra secrets and binds exact model snapshot', async t => {
  const {registry, file} = await fixture(t);
  await registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol'}]});
  const before = await readFile(file, 'utf8');
  for (const pricing of [{currency: 'USD', inputPer1M: -1}, {source: 'https://vendor.invalid/?apiKey=fixture-secret'}, {apiKey: 'fixture-secret'}, {currency: 'USD', modelId: 'wrong', inputPer1M: 1}]) {
    await assert.rejects(registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol', pricing}]}), error => error.code === 'MODEL_PRICING_INVALID' && !error.message.includes('fixture-secret'));
    assert.equal(await readFile(file, 'utf8'), before);
  }
});

test('in-flight catalog rejects a concurrent price update instead of silently replacing it', async t => {
  const {registry} = await fixture(t);
  await registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol'}]});
  let start, release;
  const started = new Promise(resolve => { start = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const service = createModelProviderService({registry, runtime: {modelCatalog: async () => { start(); await gate; return {providers: [{id: 'openai', models: [{id: 'gpt-6.1-sol', contextWindow: 9999}]}]}; }}});
  const refresh = service.catalog({id: 'openai-auth'}); await started;
  await registry.saveProvider({id: 'openai-auth', models: [{id: 'gpt-6.1-sol', pricing: custom(8)}]});
  release(); await assert.rejects(refresh, {code: 'PROVIDER_VERSION_CONFLICT'});
  const state = await service.state(); assert.deepEqual(auth(state).models[0].pricing, custom(8)); assert.deepEqual(auth(state).catalogModels, []);
  await assert.rejects(service.catalog({id: 'openai-auth', expectedVersion: state.version - 1}), {code: 'PROVIDER_VERSION_CONFLICT'});
});
