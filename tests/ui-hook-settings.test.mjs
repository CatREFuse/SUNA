import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
import {settingsDestination} from '../src/shared/management-destination.mjs';

const globals={AbortController,URL};
test('Hook settings supports a desktop management deep link',()=>{
  assert.deepEqual(settingsDestination({tab:'hooks'}),{tab:'hooks'});
});

test('Hook status reads only on activation and removes invalid or stale endpoint data',async t=>{
  const {ui,props,calls}=await componentFixture(t,'components/HookSettings.vue',{active:false},{globals});
  assert.equal(calls.length,0);
  props.active=true;await nextTick();
  assert.deepEqual(calls.map(({url,method})=>[url,method]),[['/hooks/status','GET']]);
  assert.equal(ui.status.value,'loading');
  await settle(calls[0],{status:'listening',httpUrl:'http://127.0.0.1:9011/hooks/messages',websocketUrl:'ws://127.0.0.1:9011/hooks/ws?token=mock-must-not-render'});
  assert.equal(ui.statusLabel.value,'监听中');
  assert.equal(ui.httpUrl.value,'http://127.0.0.1:9011/hooks/messages');
  assert.equal(ui.websocketUrl.value,'');
  props.active=false;await nextTick();
  props.active=true;await nextTick();
  assert.equal(ui.httpUrl.value,'');
  props.active=false;await nextTick();
  await settle(calls[1],{status:'listening',httpUrl:'http://127.0.0.1:9011/hooks/messages'});
  assert.equal(ui.httpUrl.value,'');
});

test('Hook status shows concrete IPv4 and IPv6 addresses and rejects URL credentials',async t=>{
  const {ui,props,calls}=await componentFixture(t,'components/HookSettings.vue',{active:true},{globals});
  await settle(calls[0],{status:'listening',httpUrl:'http://192.0.2.10:9011/hooks/messages',websocketUrl:'ws://[2001:db8::1]:9011/hooks/ws'});
  assert.equal(ui.httpUrl.value,'http://192.0.2.10:9011/hooks/messages');
  assert.equal(ui.websocketUrl.value,'ws://[2001:db8::1]:9011/hooks/ws');
  props.active=false;await nextTick();
  props.active=true;await nextTick();
  await settle(calls[1],{status:'listening',httpUrl:'http://user:secret@192.0.2.10:9011/hooks/messages',websocketUrl:'ws://192.0.2.10:9011/hooks/ws?token=secret'});
  assert.equal(ui.httpUrl.value,'');
  assert.equal(ui.websocketUrl.value,'');
});

test('desktop uses the same read-only request and omits raw failure details',async t=>{
  const {ui,calls}=await componentFixture(t,'components/HookSettings.vue',{active:true},{globals,window:{sandbook:{}}});
  assert.deepEqual(calls.map(({url,method})=>[url,method]),[['/hooks/status','GET']]);
  calls[0].reject(new Error('private hook diagnostic'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.statusLabel.value,'无法获取状态');
  assert.equal(ui.httpUrl.value,'');
  assert.equal(ui.websocketUrl.value,'');
});

test('trusted desktop creates an owner credential by name and clears its one-time receipt on exit', async t => {
  const requests = [];
  const token = 'synthetic-copy-only-hook-token';
  const integration = {id: 'hi_fixture', revision: 1, name: 'Status panel', authority: 'owner'};
  const {ui,props} = await componentFixture(t, 'components/HookIntegrations.vue', {active: true}, {
    window: {sandbook: {async hookIntegrations(input) {
      requests.push(JSON.parse(JSON.stringify(input)));
      if (input.method === 'GET') return {ok: true, value: {integrations: []}};
      return {ok: true, value: {integration, token}};
    }}},
  });
  await new Promise(resolve => setImmediate(resolve));
  ui.edit();
  ui.draft.value.name = 'Status panel';
  await ui.save();
  assert.deepEqual(requests, [
    {method: 'GET', path: '/hooks/integrations'},
    {method: 'POST', path: '/hooks/integrations', body: {name: 'Status panel'}},
  ]);
  assert.equal(ui.receipt.value.token, token);
  assert(!JSON.stringify(ui.catalog.value).includes(token));
  props.active = false;
  await nextTick();
  assert.equal(ui.receipt.value, undefined);
});
