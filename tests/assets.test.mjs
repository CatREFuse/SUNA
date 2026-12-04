import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { createAssetStore } from '../src/assets/asset-store.mjs';
import { crc32, createZip } from '../src/channels/archive.mjs';

function png(width = 8, height = 8) {
  const chunk = (type, content) => { const name = Buffer.from(type), size = Buffer.alloc(4), checksum = Buffer.alloc(4); size.writeUInt32BE(content.length); checksum.writeUInt32BE(crc32(Buffer.concat([name, content]))); return Buffer.concat([size, name, content, checksum]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height); for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const p = y * (width * 4 + 1) + 1 + x * 4; rows[p] = x < width / 2 ? 232 : 40; rows[p + 1] = 80; rows[p + 2] = x < width / 2 ? 40 : 232; rows[p + 3] = 255; }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
function vrm(extra = {}) {
  const document = { asset: { version: '2.0' }, extensions: { VRMC_vrm: { specVersion: '1.0', meta: { name: 'structural-test' } } }, ...extra };
  const source = Buffer.from(JSON.stringify(document)), json = Buffer.concat([source, Buffer.alloc((4 - source.length % 4) % 4, 32)]), header = Buffer.alloc(20);
  header.write('glTF'); header.writeUInt32LE(2, 4); header.writeUInt32LE(20 + json.length, 8); header.writeUInt32LE(json.length, 12); header.writeUInt32LE(0x4e4f534a, 16); return Buffer.concat([header, json]);
}
function live2d(overrides = {}) {
  const model = { Version: 3, FileReferences: { Moc: 'test.moc3', Textures: ['textures/00.png'], Motions: { Idle: [{ File: 'idle.motion3.json' }] }, ...overrides } };
  return new Map([['model/test.model3.json', Buffer.from(JSON.stringify(model))], ['model/test.moc3', Buffer.from('MOC3structural-test')], ['model/textures/00.png', png()], ['model/idle.motion3.json', Buffer.from('{}')]]);
}
async function store(t) { const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'suna-assets-')); t.after(() => fs.rm(directory, { recursive: true, force: true })); return { directory, store: createAssetStore({ dataDir: directory }) }; }

test('imports a real PNG sprite and resolves only the copied asset bytes', async t => {
  const { store: assets } = await store(t), bytes = png();
  const result = await assets.importAsset({ name: '助手-sprite.png', data: bytes.toString('base64'), columns: 2, rows: 2, fps: 12 });
  assert.deepEqual({ type: result.type, columns: result.columns, rows: result.rows, fps: result.fps }, { type: 'frames', columns: 2, rows: 2, fps: 12 });
  assert.equal(result.name, '助手-sprite.png'); assert.deepEqual(await fs.readFile(await assets.resolveUrlPath(result.url)), bytes);
  assert.equal(await assets.resolveUrlPath(result.url.slice('/assets-local/'.length)), await assets.resolveUrlPath(result.url));
});
test('rejects unsupported files, invalid image signatures and impossible sprite dimensions', async t => {
  const { store: assets } = await store(t);
  await assert.rejects(assets.importAsset({ name: 'script.svg', data: Buffer.from('<svg/>').toString('base64') }), /支持/);
  await assert.rejects(assets.importAsset({ name: 'fake.png', data: Buffer.from('not png').toString('base64') }), /图片格式/);
  await assert.rejects(assets.importAsset({ name: 'sprite.png', data: png().toString('base64'), columns: 3 }), /均分/);
  await assert.rejects(assets.importAsset({ name: 'sprite.png', data: png().toString('base64'), fps: 100 }), /帧率/);
  await assert.rejects(assets.importAsset({ name: 'sprite.png', data: 'not base64!' }), /Base64/);
});
test('imports GIF and lossless WebP by signature', async t => {
  const { store: assets } = await store(t);
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  assert.equal((await assets.importAsset({ name: 'one.gif', data: gif.toString('base64') })).type, 'frames');
  const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==', 'base64');
  assert.equal((await assets.importAsset({ name: 'one.webp', data: webp.toString('base64') })).type, 'frames');
});
test('VRM validates container and prevents external-resource requests', async t => {
  const { store: assets } = await store(t);
  const result = await assets.importAsset({ name: 'avatar.vrm', data: vrm().toString('base64') }); assert.equal(result.type, 'vrm');
  await assert.rejects(assets.importAsset({ name: 'avatar.vrm', data: vrm({ extensions: {} }).toString('base64') }), /VRM 角色扩展/);
  await assert.rejects(assets.importAsset({ name: 'avatar.vrm', data: vrm({ images: [{ uri: 'https://tracker.invalid/image.png' }] }).toString('base64') }), /外部地址/);
  const truncated = vrm().subarray(0, 25); await assert.rejects(assets.importAsset({ name: 'avatar.vrm', data: truncated.toString('base64') }), /GLB/);
});
test('Live2D imports model, textures and declared motions without executing archive scripts', async t => {
  const { store: assets } = await store(t), files = live2d(); files.set('evil.js', Buffer.from('throw Error("must not run")'));
  const result = await assets.importAsset({ name: 'model.zip', data: createZip(files).toString('base64') }); assert.equal(result.type, 'live2d');
  const modelPath = await assets.resolveUrlPath(result.url); assert.match(modelPath, /test\.model3\.json$/);
  const directory = path.dirname(modelPath); assert.deepEqual(await fs.readFile(path.join(directory, 'textures/00.png')), png());
  await assert.rejects(assets.resolveUrlPath(result.url.replace('model/test.model3.json', 'evil.js')));
});
test('Live2D rejects missing resources, external references, duplicate models and archive corruption', async t => {
  const { store: assets } = await store(t);
  const missing = live2d(); missing.delete('model/test.moc3');
  await assert.rejects(assets.importAsset({ name: 'model.zip', data: createZip(missing).toString('base64') }), /缺少资源/);
  await assert.rejects(assets.importAsset({ name: 'model.zip', data: createZip(live2d({ Textures: ['https://evil.invalid/image.png'] })).toString('base64') }), /引用不安全/);
  const duplicate = live2d(); duplicate.set('another.model3.json', Buffer.from('{}')); await assert.rejects(assets.importAsset({ name: 'model.zip', data: createZip(duplicate).toString('base64') }), /只能包含一个/);
  const bad = createZip(live2d()); bad[30 + bad.readUInt16LE(26) + bad.readUInt16LE(28)] ^= 0xff; await assert.rejects(assets.importAsset({ name: 'model.zip', data: bad.toString('base64') }));
});
test('asset serving rejects traversal, encoded traversal, dotfiles and symlink escapes', async t => {
  const { store: assets, directory } = await store(t), result = await assets.importAsset({ name: 'image.png', data: png().toString('base64') });
  for (const bad of ['../secrets', '/etc/passwd', '%2e%2e/secret', result.url.replace('image.png', '../image.png'), result.url.replace('image.png', '.asset.json')]) await assert.rejects(assets.resolveUrlPath(bad));
  const filename = await assets.resolveUrlPath(result.url), outside = path.join(directory, 'outside.txt'); await fs.writeFile(outside, 'private');
  await fs.symlink(outside, path.join(path.dirname(filename), 'link.png')); await assert.rejects(assets.resolveUrlPath(result.url.replace('image.png', 'link.png')), /越界/);
});
test('Live2D symlink entries and oversized uncompressed declarations are rejected without residue', async t => {
  const { store: assets, directory } = await store(t), original = createZip(live2d()), position = original.indexOf(Buffer.from('504b0102', 'hex'));
  const symlink = Buffer.from(original); symlink.writeUInt32LE(0xa1a40000, position + 38);
  await assert.rejects(assets.importAsset({ name: 'model.zip', data: symlink.toString('base64') }), /链接/);
  const huge = Buffer.from(original); huge.writeUInt32LE(200 * 1024 * 1024, position + 24);
  await assert.rejects(assets.importAsset({ name: 'model.zip', data: huge.toString('base64') }), /大小超限/);
  await assert.rejects(fs.access(path.join(directory, 'assets')));
});
