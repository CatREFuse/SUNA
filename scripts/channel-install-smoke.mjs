import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ChannelHost } from '../src/channels/core.mjs';
import { sha256 } from '../src/channels/archive.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const expected = new Map([
  ['suna-napcat', 'qq'],
  ['suna-qq-official', 'qq-openid'],
  ['suna-weixin-official', 'weixin-ilink'],
]);

// Reads the delivered archives; all installation writes are confined to a fresh
// temporary data directory. No login, connection, polling or send action is run.
export async function verifyChannelInstallation(folder) {
  const sourceDirectory = await fs.realpath(path.resolve(folder));
  const manifestBytes = await fs.readFile(path.join(sourceDirectory, 'channels-manifest.json'));
  const manifest = JSON.parse(manifestBytes);
  assert.ok(Array.isArray(manifest), 'Expected a channel package manifest array');
  assert.deepEqual(manifest.map(item => item.id).sort(), [...expected.keys()].sort());
  const app = JSON.parse(await fs.readFile(path.join(projectRoot, 'package.json'), 'utf8'));
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbook-channel-delivery-'));
  const pluginRoot = path.join(dataDir, 'channels', 'plugins');
  let networkAttempts = 0;
  const denyNetwork = () => { networkAttempts++; throw new Error('INSTALL_SMOKE_NETWORK_DISABLED'); };
  class NoWebSocket { constructor() { denyNetwork(); } }
  const hostOptions = { pluginRoot, fetch: denyNetwork, WebSocket: NoWebSocket };
  const host = new ChannelHost(hostOptions);
  let restored;
  const report = {
    checkedAt: new Date().toISOString(),
    appVersion: app.version,
    node: process.version,
    sourceDirectory,
    manifestSha256: sha256(manifestBytes),
    portableManifestPaths: true,
    packages: [],
    connected: false,
    liveAccountsTested: false,
    externalMessagesSent: false,
    networkAttempts: 0,
    temporaryDataDirRemoved: false,
  };
  try {
    await host.init();
    assert.equal(host.listPlugins().length, 0, 'Installation must start empty');
    for (const entry of manifest) {
      assert.match(entry.version, /^\d+\.\d+\.\d+$/, 'Channel versions remain independent of the app');
      assert.equal(entry.path, `${entry.id}-${entry.version}.zip`, 'Manifest paths must be portable filenames');
      const archivePath = path.join(sourceDirectory, entry.path);
      assert.equal(await fs.realpath(archivePath), archivePath, 'Delivered archives must not be symlinks');
      const bytes = await fs.readFile(archivePath);
      assert.equal(bytes.length, entry.bytes, `${entry.id}: declared size`);
      assert.equal(sha256(bytes), entry.sha256, `${entry.id}: declared SHA-256`);
      const installed = await host.importPlugin(archivePath);
      assert.equal(installed.id, entry.id);
      assert.equal(installed.version, entry.version);
      assert.equal(installed.platform, expected.get(entry.id));
      assert.equal(installed.protocol, 'onebot-11');
      const accountId = `install-${entry.id}`;
      const connection = await host.createConnection({
        pluginId: entry.id,
        accountId,
        config: { appId: 'local-install-fixture', appSecret: 'local-install-fixture' },
      });
      assert.equal(connection.status, 'disconnected');
      for (const method of ['start', 'stop', 'execute']) assert.equal(typeof host.connection(accountId).adapter[method], 'function');
      report.packages.push({
        id: installed.id, version: installed.version, platform: installed.platform,
        path: archivePath, bytes: bytes.length, sha256: sha256(bytes),
        manifestMatched: true, installed: true, factoryLoaded: true,
        status: connection.status, connected: false, reloaded: false,
      });
    }
    assert.equal(host.listConnections().length, expected.size);
    assert.ok(host.listConnections().every(connection => connection.status === 'disconnected'));
    await host.close();
    restored = new ChannelHost(hostOptions);
    await restored.init();
    assert.deepEqual(restored.listPlugins().map(item => item.id).sort(), [...expected.keys()].sort());
    for (const item of report.packages) {
      const plugin = restored.listPlugins().find(candidate => candidate.id === item.id);
      assert.equal(plugin.version, item.version);
      assert.equal(plugin.platform, item.platform);
      item.reloaded = true;
    }
    assert.equal(restored.listConnections().length, 0, 'A new host must not recreate account connections');
  } finally {
    await host.close();
    await restored?.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
  assert.equal(networkAttempts, 0, 'No network request may be attempted');
  report.networkAttempts = networkAttempts;
  report.temporaryDataDirRemoved = true;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [folder, output] = process.argv.slice(2);
  if (!folder || !output) throw new Error('Usage: node scripts/channel-install-smoke.mjs <delivered-plugin-directory> <report.json>');
  const report = await verifyChannelInstallation(folder);
  await fs.writeFile(path.resolve(output), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}
