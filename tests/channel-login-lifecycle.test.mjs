import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { ChannelHost } from '../src/channels/core.mjs';
import { createZip, sha256 } from '../src/channels/archive.mjs';

// Exercise the actual factory callback boundary, without network or real accounts.
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'suna-login-lifecycle-'));
  const source = Buffer.from(`
    let ctx, releasePoll, enterPoll, releaseQr, enterQr;
    export const pollEntered = new Promise(resolve => enterPoll = resolve);
    export const finishPoll = () => releasePoll();
    export const qrEntered = new Promise(resolve => enterQr = resolve);
    export const finishQr = () => releaseQr();
    export const stats = { starts: 0, stops: 0, qr: 0, polls: 0 };
    let sequence = 0;
    export async function callbacks(label) {
      ctx.reportStatus('connected', label);
      const accepted = ctx.emit({ post_type: 'message', self_id: 'fixture-self', message_type: 'private', message_id: String(++sequence), user_id: 'fixture-peer', message: [{ type: 'text', data: { text: label } }] });
      await ctx.saveConfig({ marker: label });
      return accepted;
    }
    export function createAdapter(context) {
      ctx = context;
      return {
        start() { stats.starts++; ctx.reportStatus('connected'); },
        stop() { stats.stops++; },
        execute() {},
        async getLoginQr({ delayed = false } = {}) {
          stats.qr++;
          if (delayed) { enterQr(); await new Promise(resolve => releaseQr = resolve); await callbacks('late-qr'); }
          return { status: 'wait', qrContent: 'fixture-code' };
        },
        async pollLogin({ delayed = false } = {}) {
          stats.polls++;
          if (delayed) { enterPoll(); await new Promise(resolve => releasePoll = resolve); }
          await callbacks('login-confirmed');
          return { status: 'confirmed' };
        }
      };
    }
  `);
  const manifest = { id: 'login-fixture', version: '0.1.0', apiVersion: 1, protocol: 'onebot-11', kind: 'channel', platform: 'fixture', name: 'Login lifecycle fixture', entry: 'index.mjs', capabilities: ['private'], configSchema: {}, files: { 'index.mjs': sha256(source) } };
  const archive = path.join(directory, 'fixture.zip');
  await fs.writeFile(archive, createZip(new Map([['index.mjs', source], ['manifest.json', Buffer.from(JSON.stringify(manifest))]])));
  const updates = [], events = [], statuses = [];
  const host = new ChannelHost({ pluginRoot: path.join(directory, 'installed'), onConfigUpdate: (accountId, patch) => updates.push({ accountId, patch }) });
  t.after(async () => { await host.close(); await fs.rm(directory, { recursive: true, force: true }); });
  await host.init(); await host.importPlugin(archive);
  await host.createConnection({ pluginId: manifest.id, accountId: 'fixture' });
  const module = await import(pathToFileURL(path.join(host.plugins.get(manifest.id).directory, 'index.mjs')).href);
  host.on('event', value => events.push(value)); host.on('status', value => statuses.push(value));
  return { host, module, updates, events, statuses };
}

for (const [label, read] of [
  ['default QR query', host => host.getLoginQr('fixture')],
  ['explicit non-refresh QR query', host => host.getLoginQr('fixture', { refresh: false })],
  ['login poll', host => host.pollLogin('fixture')],
  ['poll with refresh option', host => host.pollLogin('fixture', { refresh: true })],
  ['QR truthy non-boolean refresh', host => host.getLoginQr('fixture', { refresh: 'true' })]
]) test(`${label} cannot revive disconnected callback delivery`, async t => {
  const { host, module, updates, events, statuses } = await fixture(t);
  await host.connect('fixture'); await host.disconnect('fixture'); statuses.length = 0;
  const result = await read(host);
  assert.ok(['wait', 'confirmed'].includes(result.status), 'login result remains readable');
  assert.equal(await module.callbacks('late-after-disconnect'), false);
  assert.deepEqual(events, []); assert.deepEqual(updates, []); assert.deepEqual(statuses, []);
  assert.equal(host.listConnections()[0].status, 'disconnected');
  assert.equal(module.stats.starts, 1, 'reads never start the adapter');
  await assert.rejects(host.execute('fixture', 'send_private_msg', {}), /CHANNEL_NOT_CONNECTED/);
});

test('new connection can query QR and persist first login without implicit start', async t => {
  const { host, module, updates, events, statuses } = await fixture(t);
  assert.equal((await host.getLoginQr('fixture')).status, 'wait');
  assert.equal((await host.pollLogin('fixture')).status, 'confirmed');
  assert.equal(module.stats.starts, 0); assert.equal(events.length, 1); assert.equal(statuses.length, 1);
  assert.deepEqual(updates, [{ accountId: 'fixture', patch: { marker: 'login-confirmed' } }]);
});

test('explicit connect re-enables adapter callbacks after read-only login checks', async t => {
  const { host, module, updates, events, statuses } = await fixture(t);
  await host.disconnect('fixture'); await host.getLoginQr('fixture'); await host.pollLogin('fixture');
  assert.equal(updates.length, 0); assert.equal(events.length, 0);
  await host.connect('fixture'); statuses.length = 0;
  assert.equal(await module.callbacks('after-explicit-connect'), true);
  assert.equal(events.length, 1); assert.equal(updates.length, 1); assert.equal(statuses.length, 1);
  assert.equal(host.listConnections()[0].status, 'connected');
});

test('explicit QR refresh permits a new login and subsequent credential persistence', async t => {
  const { host, module, updates, events } = await fixture(t);
  await host.disconnect('fixture');
  assert.equal((await host.getLoginQr('fixture', { refresh: true })).status, 'wait');
  assert.equal(host.listConnections()[0].status, 'disconnected', 'refresh does not claim an event connection');
  assert.equal((await host.pollLogin('fixture')).status, 'confirmed');
  assert.equal(module.stats.starts, 0, 'refresh is not an implicit connection start');
  assert.equal(events.length, 1);
  assert.deepEqual(updates, [{ accountId: 'fixture', patch: { marker: 'login-confirmed' } }]);
});

test('disconnect during an accepted login poll rejects its late side effects', async t => {
  const { host, module, updates, events, statuses } = await fixture(t);
  const polling = host.pollLogin('fixture', { delayed: true });
  await module.pollEntered; await host.disconnect('fixture'); statuses.length = 0;
  module.finishPoll();
  assert.equal((await polling).status, 'confirmed', 'query result does not imply reconnection');
  assert.deepEqual(events, []); assert.deepEqual(updates, []); assert.deepEqual(statuses, []);
  assert.equal(host.listConnections()[0].status, 'disconnected');
});

for (const refresh of [false, true]) test(`disconnect during QR lookup (refresh=${refresh}) rejects late side effects`, async t => {
  const { host, module, updates, events, statuses } = await fixture(t);
  const querying = host.getLoginQr('fixture', { delayed: true, refresh });
  await module.qrEntered; await host.disconnect('fixture'); statuses.length = 0;
  module.finishQr();
  assert.equal((await querying).status, 'wait');
  assert.deepEqual(events, []); assert.deepEqual(updates, []); assert.deepEqual(statuses, []);
  assert.equal(host.listConnections()[0].status, 'disconnected');
});
