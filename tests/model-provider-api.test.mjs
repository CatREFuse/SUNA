import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createBookServer} from '../src/server.mjs';

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'suna-model-provider-api-'));
  const runtime = {health: async () => ({status: 'stopped', bundled: false}), stop: async () => {}, configureModelProviders: async action => action(), ...overrides};
  const app = await createBookServer({projectRoot: root, dataDir: root, port: 0, runtime, workerClient: {request: async () => {throw Error('test must not infer');}}});
  t.after(async () => {await app.close(); await rm(root, {recursive: true, force: true});});
  const {csrfToken} = await fetch(app.url + '/api/bootstrap').then(response => response.json());
  async function call(route, body, {method = body === undefined ? 'GET' : 'POST', csrf = true, origin} = {}) {
    const response = await fetch(app.url + '/api/model-providers' + route, {method, headers: {'content-type': 'application/json', ...(csrf ? {'x-sandbook-csrf': csrfToken} : {}), ...(origin ? {origin} : {})}, ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    return {status: response.status, body: await response.json()};
  }
  return {root, app, runtime, call};
}
const api = {id: 'local-test', kind: 'api-key', name: 'Local test', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-api-private-123', models: [{id: 'm', reasoningEfforts: ['off', 'low', 'high']}]};
const route = {providerId: 'local-test', modelId: 'm', reasoningEffort: 'high'};

test('real HTTP provider CRUD and routing persist private credentials but never return them', async t => {
  let locks = 0;
  const {call, root} = await fixture(t, {configureModelProviders: async action => {locks++; return action();}});
  let response = await call(''); assert.equal(response.status, 200);
  assert.equal(response.body.providers.find(p => p.id === 'dsh').available, false);
  response = await call('/save', {...api, expectedVersion: response.body.version});
  assert.equal(response.status, 200); assert.equal(JSON.stringify(response.body).includes(api.apiKey), false);
  assert.equal(response.body.providers.find(p => p.id === api.id).hasApiKey, true);
  response = await call('/assignments', {expectedVersion: response.body.version, conversation: route, tone: {...route, reasoningEffort: 'off'}, worker: route, workerOverrides: {diary: {...route, reasoningEffort: 'low'}}});
  assert.equal(response.status, 200); assert.equal(response.body.assignments.tone.reasoningEffort, 'off');
  assert.equal(response.body.assignments.workerOverrides.diary.reasoningEffort, 'low');
  const saved = JSON.parse(await readFile(path.join(root, 'runtime/model-providers.json'), 'utf8'));
  assert.equal(saved.providers.find(p => p.id === api.id).apiKey, api.apiKey);
  response = await call('/save', {id: api.id, name: 'Renamed'}); assert.equal(response.status, 200);
  response = await call('/delete', {id: api.id}); assert.equal(response.status, 400);
  response = await call('/save', {id: api.id, models: []}); assert.equal(response.status, 400);
  response = await call('/assignments', {conversation: null, tone: null, worker: null, workerOverrides: {diary: null}}); assert.equal(response.status, 200);
  response = await call('/delete', {id: api.id}); assert.equal(response.status, 200);
  assert.equal(response.body.providers.some(p => p.id === api.id), false);
  assert.equal(locks, 7);
});

test('every provider mutation requires CSRF; invalid origins and unsupported methods do not write', async t => {
  let mutations = 0, catalogs = 0, auths = 0;
  const {call} = await fixture(t, {configureModelProviders: async action => {mutations++; return action();}, modelCatalog: async () => {catalogs++; return {providers: []};}, openaiAuth: async () => {auths++; return {authorized: false};}});
  const before = await call('');
  for (const endpoint of ['/save', '/delete', '/assignments', '/catalog', '/openai-auth']) {
    const response = await call(endpoint, api, {csrf: false});
    assert.equal(response.status, 403); assert.equal(response.body.code, 'CSRF_REQUIRED');
  }
  assert.equal((await call('/save', api, {origin: 'https://attacker.invalid'})).status, 403);
  assert.equal((await call('/save', api, {method: 'PATCH'})).status, 404);
  assert.equal((await call('/delete', api, {method: 'DELETE'})).status, 404);
  assert.deepEqual((await call('')).body, before.body);
  assert.equal(mutations, 0); assert.equal(catalogs, 0); assert.equal(auths, 0);
});

test('HTTP stale version conflicts and runtime busy use 409; missing provider uses 404', async t => {
  const {call, runtime} = await fixture(t);
  const initial = await call(''); await call('/save', api);
  let response = await call('/assignments', {expectedVersion: initial.body.version, worker: route});
  assert.equal(response.status, 409); assert.equal(response.body.code, 'PROVIDER_VERSION_CONFLICT');
  response = await call('/delete', {id: 'missing'}); assert.equal(response.status, 404);
  runtime.configureModelProviders = async () => {throw Object.assign(Error('Bearer secret-in-runtime-error'), {code: 'MODEL_PROVIDERS_BUSY'});};
  response = await call('/save', {id: api.id, name: 'Blocked'});
  assert.equal(response.status, 409); assert.equal(response.body.code, 'MODEL_PROVIDERS_BUSY');
  assert.equal(JSON.stringify(response.body).includes('secret-in-runtime-error'), false);
  assert.equal((await call('')).body.providers.find(p => p.id === api.id).name, api.name);
});

test('HTTP catalog refresh exposes safe DSH capabilities and does not restart or enable new models', async t => {
  const {call} = await fixture(t, {
    health: async () => ({status: 'stopped', bundled: true}),
    configureModelProviders: async () => {throw Error('catalog must not restart');},
    modelCatalog: async source => {assert.equal(source, 'dsh'); return {providers: [{id: 'native', models: [{id: 'shared', reasoning: {efforts: [{id: 'off'}, {id: 'high'}]}, input: ['text', 'image']}]}, {id: 'suna-api-test', models: [{id: 'hidden'}]}]};},
    getClientModelConfig: async () => ({apiKey: 'native-fixture-secret'}),
  });
  const response = await call('/catalog', {id: 'dsh'});
  assert.equal(response.status, 200);
  const dsh = response.body.providers.find(p => p.id === 'dsh');
  assert.deepEqual(dsh.models, []); assert.equal(dsh.catalogModels.length, 1);
  assert.equal(dsh.catalogModels[0].id, 'native::shared');
  assert.equal(dsh.catalogModels[0].workerSupported, true);
  assert.deepEqual(dsh.catalogModels[0].reasoningEfforts, ['off', 'high']);
  assert.equal(JSON.stringify(response.body).includes('native-fixture-secret'), false);
});

test('HTTP OpenAI authorization supports read and write flow with only public state fields', async t => {
  const seen = [];
  const {call, runtime} = await fixture(t, {openaiAuth: async body => {seen.push(body); return {authorized: true, status: 'pending', id: 'request', url: 'https://auth.example.invalid/device', userCode: 'ABCD', prompt: {message: 'Code', placeholder: 'Code', type: 'text'}, refreshToken: 'private-grant', apiKey: api.apiKey};}});
  let response = await call('/openai-auth'); assert.equal(response.status, 200); assert.equal(seen[0], undefined);
  response = await call('/openai-auth', {action: 'start'}); assert.equal(response.status, 200);
  assert.deepEqual(seen[1], {action: 'start'}); assert.equal(response.body.userCode, 'ABCD');
  assert.equal(response.body.prompt.message, 'Code'); assert.equal(JSON.stringify(response.body).includes('private-grant'), false);
  assert.equal(JSON.stringify(response.body).includes(api.apiKey), false);
  runtime.openaiAuth = async () => {throw Error('Bearer upstream-private-grant');};
  response = await call('/openai-auth'); assert.equal(response.status, 503);
  assert.equal(JSON.stringify(response.body).includes('upstream-private-grant'), false);
});
