import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {packagePlugin} from '../scripts/package-plugin.mjs';
import {readZip, sha256, validateManifest} from '../src/channels/archive.mjs';
import {readTtufPackage} from '../src/plugins/ttuf-package.mjs';

async function fixture(t, kind = 'ttuf') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'suna-package-plugin-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const source = path.join(root, 'source'), output = path.join(root, 'output');
  await fs.mkdir(path.join(source, 'lib'), {recursive: true});
  const manifest = {id: 'suna-package-test', name: '打包测试', version: '1.0.0', apiVersion: 1, kind,
    ...(kind === 'ttuf' ? {runtime: 'node'} : {protocol: 'onebot-11'}), entry: 'index.mjs',
    capabilities: [], configSchema: {}, ui: {entry: 'ui.html'}, files: {'lib/data.json': ''}};
  const save = () => fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify(manifest));
  await save();
  await fs.writeFile(path.join(source, 'index.mjs'), 'throw new Error("must never execute while packaging");\n');
  await fs.writeFile(path.join(source, 'ui.html'), '<!doctype html><html><head></head><body>插件</body></html>');
  await fs.writeFile(path.join(source, 'lib/data.json'), '{"answer":42}');
  await fs.writeFile(path.join(source, '.env'), 'DO_NOT_PACKAGE=private');
  return {root, source, output, manifest, save};
}

for (const kind of ['channel', 'ttuf']) test(`generic ${kind} packaging includes declared entry, UI and nested files with valid hashes`, async t => {
  const {source, output} = await fixture(t, kind);
  const result = await packagePlugin(source, output), bytes = await fs.readFile(result.path);
  const files = readZip(bytes), manifest = JSON.parse(files.get('manifest.json'));
  assert.deepEqual([...files.keys()].sort(), ['index.mjs', 'lib/data.json', 'manifest.json', 'ui.html']);
  for (const [name, digest] of Object.entries(manifest.files)) assert.equal(digest, sha256(files.get(name)));
  if (kind === 'channel') validateManifest(manifest, files);
  else readTtufPackage(bytes);
  assert.equal(result.sha256, sha256(bytes));
  assert.equal(result.bytes, bytes.length);
  assert.equal(result.kind, kind);
  assert.equal(JSON.parse(await fs.readFile(path.join(source, 'manifest.json'))).files['lib/data.json'], '');
});

test('concurrent publication is deterministic; identical versions preserve mtime and changed versions cannot overwrite', async t => {
  const {source, output, manifest, save} = await fixture(t);
  const copies = await Promise.all(Array.from({length: 4}, () => packagePlugin(source, output)));
  for (const copy of copies) assert.deepEqual(copy, copies[0]);
  const first = copies[0], before = await fs.stat(first.path), bytes = await fs.readFile(first.path);
  await packagePlugin(source, output);
  assert.equal((await fs.stat(first.path)).mtimeMs, before.mtimeMs);
  await fs.writeFile(path.join(source, 'ui.html'), '<p>Changed UI</p>');
  await assert.rejects(packagePlugin(source, output), /PACKAGE_VERSION_CONFLICT.*bump the plugin version/);
  assert.deepEqual(await fs.readFile(first.path), bytes);
  manifest.version = '1.0.1'; await save();
  const next = await packagePlugin(source, output);
  assert.notEqual(next.path, first.path);
  assert.deepEqual(await fs.readFile(first.path), bytes);
  assert.deepEqual((await fs.readdir(output)).sort(), ['suna-package-test-1.0.0.zip', 'suna-package-test-1.0.1.zip']);
});

test('schema-only plugin and CLI need no custom UI or source hashes', async t => {
  const {source, output, manifest, save} = await fixture(t);
  delete manifest.ui; delete manifest.files; await save();
  const script = new URL('../scripts/package-plugin.mjs', import.meta.url);
  const {stdout} = await promisify(execFile)(process.execPath, [script.pathname, source, output]);
  const result = JSON.parse(stdout), {files} = readTtufPackage(await fs.readFile(result.path));
  assert.deepEqual([...files.keys()].sort(), ['index.mjs', 'manifest.json']);
});

test('unsafe paths, case collisions and self-declared manifest are rejected before output creation', async t => {
  const {source, output, manifest, save} = await fixture(t);
  for (const name of ['../escape.mjs', '/tmp/escape.mjs', 'lib//data.json', 'lib/./data.json', 'manifest.json', 'INDEX.mjs']) {
    manifest.files = {[name]: ''}; await save();
    await assert.rejects(packagePlugin(source, output), /PLUGIN_ARCHIVE_(UNSAFE_PATH|UNSUPPORTED_ENTRY)/);
  }
  await assert.rejects(fs.stat(output), {code: 'ENOENT'});
});

test('symlinked payloads and parent directories cannot read files outside the source', async t => {
  const {root, source, output} = await fixture(t);
  await fs.writeFile(path.join(root, 'external.html'), '<p>external</p>');
  await fs.unlink(path.join(source, 'ui.html'));
  await fs.symlink(path.join(root, 'external.html'), path.join(source, 'ui.html'));
  await assert.rejects(packagePlugin(source, output), /PLUGIN_SOURCE_NOT_REGULAR/);
  await fs.unlink(path.join(source, 'ui.html'));
  await fs.writeFile(path.join(source, 'ui.html'), '<p>local</p>');
  await fs.rename(path.join(source, 'lib'), path.join(root, 'external-lib'));
  await fs.symlink(path.join(root, 'external-lib'), path.join(source, 'lib'));
  await assert.rejects(packagePlugin(source, output), /PLUGIN_SOURCE_NOT_REGULAR/);
});

test('installation validators reject oversized UI, invalid capabilities and absent declared files', async t => {
  const {source, output, manifest, save} = await fixture(t);
  await fs.writeFile(path.join(source, 'ui.html'), Buffer.alloc(512 * 1024 + 1));
  await assert.rejects(packagePlugin(source, output), /PLUGIN_UI_INVALID/);
  await fs.writeFile(path.join(source, 'ui.html'), '<p>local</p>');
  manifest.capabilities = ['filesystem.write']; await save();
  await assert.rejects(packagePlugin(source, output), /PLUGIN_CAPABILITIES_INVALID/);
  manifest.capabilities = []; manifest.files = {'missing.mjs': ''}; await save();
  await assert.rejects(packagePlugin(source, output), {code: 'ENOENT'});
  await assert.rejects(fs.stat(output), {code: 'ENOENT'});
});

test('a symlink at the version destination is refused without modifying its target', async t => {
  const {root, source, output} = await fixture(t);
  await fs.mkdir(output);
  const target = path.join(root, 'published.zip'); await fs.writeFile(target, 'preserve');
  await fs.symlink(target, path.join(output, 'suna-package-test-1.0.0.zip'));
  await assert.rejects(packagePlugin(source, output), /PACKAGE_VERSION_CONFLICT/);
  assert.equal(await fs.readFile(target, 'utf8'), 'preserve');
});
