import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { parseMessageContent, validateWorkbenchRelativePath } from '../src/core/message-content.mjs';
import { createWorkbenchMedia } from '../src/core/workbench-media.mjs';
import { crc32 } from '../src/channels/archive.mjs';

function png(width = 8, height = 8) {
  const chunk = (type, content) => { const name = Buffer.from(type), size = Buffer.alloc(4), checksum = Buffer.alloc(4); size.writeUInt32BE(content.length); checksum.writeUInt32BE(crc32(Buffer.concat([name, content]))); return Buffer.concat([size, name, content, checksum]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc((width * 4 + 1) * height))), chunk('IEND', Buffer.alloc(0))]);
}
async function setup(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'suna-media-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'workspaces', 'aiko'), mediaDir = path.join(dir, 'attachments'), assetRoot = path.join(dir, 'assets');
  await fs.mkdir(path.join(workspace, 'output'), { recursive: true }); await fs.mkdir(assetRoot);
  const media = createWorkbenchMedia({ workspace, mediaDir, assetRoot, resolveAsset: url => fs.realpath(path.join(assetRoot, url.slice('/assets-local/'.length))), ...options });
  return { dir, workspace, mediaDir, assetRoot, media };
}
const code = expected => error => error.code === expected;

test('message XML preserves ordered dialogs and images, decodes entities once, and accepts legacy text', () => {
  const parsed = parseMessageContent(' <dialog>你好 &amp; **世界** &lt;3 &#x1F642;</dialog>\n<img alt="甲 &amp; 乙" src="output/a.png"/><dialog>结束 &amp;lt;</dialog> ');
  assert.deepEqual(parsed.segments, [{ type: 'dialog', text: '你好 & **世界** <3 🙂' }, { type: 'image', src: 'output/a.png', alt: '甲 & 乙' }, { type: 'dialog', text: '结束 &lt;' }]);
  assert.equal(parsed.hasImages, true); assert.equal(parsed.format, 'xml'); assert.match(parsed.plainText, /甲 & 乙/);
  assert.deepEqual(parseMessageContent('1 < 2 & 3 > 2').segments, [{ type: 'dialog', text: '1 < 2 & 3 > 2' }]);
  assert.deepEqual(parseMessageContent('<dialog  > x </dialog >').segments, [{ type: 'dialog', text: ' x ' }]);
});
test('message XML rejects nesting, unsupported attributes/tags, declarations, entities and malformed delimiters', () => {
  for (const value of ['<dialog x="1">x</dialog>', '<dialog><dialog>x</dialog></dialog>', '<dialog>x<br/>y</dialog>', '<dialog>&unknown;</dialog>', '<dialog>& bare</dialog>', '<dialog>&#0;</dialog>', '<dialog>&#xD800;</dialog>', '<dialog>&#99999999;</dialog>', '<dialog>x > y</dialog>', '<dialog>x</dialog>tail', '<dialog>x', '<dialog/>', '<img src="a.png"/>', '<img alt="a" src="a.png" src="b.png"/>', '<img src="a.png" alt="a" exp="joy"/>', '<img src="a.png"alt="a"/>', '<img src="a.png" alt="a"></img>', '<?xml version="1.0"?><dialog>x</dialog>', '<!DOCTYPE d SYSTEM "file:///etc/passwd"><dialog>x</dialog>', '<!-- hi --><dialog>x</dialog>']) assert.throws(() => parseMessageContent(value), code('INVALID_MESSAGE_XML'), value);
  assert.throws(() => parseMessageContent('<dialog>```js\nx\n```</dialog>'), code('MESSAGE_FORMAT_UNSUPPORTED'));
  assert.throws(() => parseMessageContent('<dialog>| a | b |\n| --- | --- |</dialog>'), code('MESSAGE_FORMAT_UNSUPPORTED'));
});
test('message size is measured in UTF-8 bytes and fragment count has an exact boundary', () => {
  assert.equal(parseMessageContent('a'.repeat(65536)).byteLength, 65536);
  assert.throws(() => parseMessageContent('你'.repeat(21846)), code('MESSAGE_TOO_LARGE'));
  assert.equal(parseMessageContent('<dialog>x</dialog>'.repeat(32)).segments.length, 32);
  assert.throws(() => parseMessageContent('<dialog>x</dialog>'.repeat(33)), code('MESSAGE_SEGMENT_LIMIT'));
  for (const empty of ['', '  ', null, '<dialog> </dialog>']) assert.throws(() => parseMessageContent(empty));
});
test('relative source paths reject URL, absolute, traversal, encoded and platform-specific escapes', () => {
  for (const value of ['https://example.com/a.png', 'data:image/png;base64,x', '/tmp/a.png', '//host/a.png', 'C:/a.png', '..\\a.png', '../a.png', 'a/../b.png', './a.png', 'a//b.png', '%2e%2e/a.png', 'a.png?x', 'a.png#x', 'a/CON.png', 'a./b.png', 'a\0.png']) assert.throws(() => validateWorkbenchRelativePath(value), code('MEDIA_PATH_INVALID'), value);
  assert.equal(validateWorkbenchRelativePath('output/角色 图片.png'), 'output/角色 图片.png');
  assert.throws(() => parseMessageContent('<img src="&#47;etc/passwd" alt="x"/>'), code('MEDIA_PATH_INVALID'));
});
test('images are inspected by bytes and copied to durable content-addressed storage preserving order', async t => {
  const { workspace, media, mediaDir } = await setup(t), bytes = png();
  await fs.writeFile(path.join(workspace, 'output', 'not-extension.txt'), bytes);
  const result = await media.persistSegments(parseMessageContent('<dialog>看这里</dialog><img src="output/not-extension.txt" alt="测试"/><dialog>结束</dialog>').segments);
  const image = result[1], digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(image.sha256, digest); assert.equal(image.bytes, bytes.length); assert.equal(image.mime, 'image/png'); assert.equal(image.width, 8); assert.equal(image.url, `/media-local/${digest}.png`);
  assert.equal(result[2].text, '结束'); assert.equal(JSON.stringify(result).includes(workspace), false);
  await fs.unlink(path.join(workspace, 'output', 'not-extension.txt'));
  assert.deepEqual(await fs.readFile(await media.resolveStored(image.relativePath)), bytes);
  assert.deepEqual(await fs.readdir(mediaDir), [image.relativePath]);
});
test('simultaneous identical copies deduplicate atomically without temporary residue', async t => {
  const { workspace, media, mediaDir } = await setup(t); await fs.writeFile(path.join(workspace, 'output/a.png'), png());
  const results = await Promise.all(Array.from({ length: 8 }, () => media.persist('output/a.png')));
  assert.equal(new Set(results.map(r => r.relativePath)).size, 1);
  assert.deepEqual(await fs.readdir(mediaDir), [results[0].relativePath]);
});
test('source directories, missing files, symlinks and symlink directory escapes fail closed', async t => {
  const { dir, workspace, media } = await setup(t); await fs.writeFile(path.join(dir, 'outside.png'), png()); await fs.writeFile(path.join(workspace, 'output/a.png'), png());
  await fs.symlink(path.join(dir, 'outside.png'), path.join(workspace, 'output/link.png'));
  await fs.symlink(path.join(workspace, 'output/a.png'), path.join(workspace, 'output/internal.png'));
  await fs.symlink(dir, path.join(workspace, 'linked'));
  for (const source of ['output/link.png', 'output/internal.png', 'linked/outside.png', 'output']) await assert.rejects(media.persist(source), code('MEDIA_PATH_INVALID'));
  await assert.rejects(media.persist('output/missing.png'), code('MEDIA_NOT_FOUND'));
});
test('media rejects oversized, corrupt, truncated and active-content files', async t => {
  const { workspace, media } = await setup(t, { maxBytes: 256 });
  for (const [name, data] of [['large.png', Buffer.alloc(257)], ['active.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')], ['truncated.png', png().subarray(0, 30)], ['fake.png', Buffer.from('not an image')]]) {
    await fs.writeFile(path.join(workspace, 'output', name), data); await assert.rejects(media.persist('output/' + name), code(name === 'large.png' ? 'MEDIA_FILE_TOO_LARGE' : 'MEDIA_INVALID_IMAGE'));
  }
  const bad = png(); bad[bad.length - 5] ^= 1; await fs.writeFile(path.join(workspace, 'output/bad.png'), bad); await assert.rejects(media.inspect('output/bad.png'), code('MEDIA_INVALID_IMAGE'));
});
test('real GIF and WebP file bytes are detected without trusting the suffix', async t => {
  const { workspace, media } = await setup(t);
  for (const [name, base64, mime] of [['gif', 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'image/gif'], ['webp', 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89', 'image/webp']]) {
    await fs.writeFile(path.join(workspace, 'output', name), Buffer.from(base64, 'base64')); const result = await media.persist('output/' + name); assert.equal(result.mime, mime); assert.equal(result.width, 1); assert.equal(result.height, 1);
  }
});
test('stored attachment serving validates exact name, original hash and symlink boundaries', async t => {
  const { workspace, media, mediaDir } = await setup(t); await fs.writeFile(path.join(workspace, 'output/a.png'), png());
  const result = await media.persist('output/a.png');
  for (const bad of ['../a.png', '/tmp/a.png', result.url, result.relativePath + '?x', result.relativePath.replace('.png', '.jpg')]) await assert.rejects(media.resolveStored(bad));
  await fs.writeFile(path.join(mediaDir, result.relativePath), png(9)); await assert.rejects(media.resolveStored(result.relativePath), code('MEDIA_STORE_CORRUPT'));
  await assert.rejects(media.persist('output/a.png'), code('MEDIA_STORE_CORRUPT'));
  await fs.unlink(path.join(mediaDir, result.relativePath)); await fs.symlink(path.join(workspace, 'output/a.png'), path.join(mediaDir, result.relativePath));
  await assert.rejects(media.resolveStored(result.relativePath), code('MEDIA_PATH_INVALID'));
});
test('selfie uses only the current imported single-frame character image and produces a sendable workbench copy', async t => {
  const { assetRoot, workspace, media } = await setup(t); await fs.writeFile(path.join(assetRoot, 'current.png'), png());
  const result = await media.getSelfie({ name: '助手', pet: { type: 'frames', url: '/assets-local/current.png', columns: 1, rows: 1 } });
  assert.match(result.src, /^selfie\/[a-f0-9]{64}\.png$/); assert.equal(result.alt, '助手的当前形象');
  assert.deepEqual(await fs.readFile(path.join(workspace, result.src)), png()); assert.equal((await media.persist(result.src)).sha256, result.sha256);
});
test('selfie reports missing and unrendered resources instead of inventing a screenshot', async t => {
  const { media, workspace, dir, assetRoot } = await setup(t);
  await assert.rejects(media.getSelfie({ name: '助手' }), code('SELFIE_UNAVAILABLE'));
  for (const pet of [{ type: 'live2d', url: '/assets-local/model.json' }, { type: 'vrm', url: '/assets-local/avatar.vrm' }, { type: 'frames', url: '/assets-local/sprite.png', columns: 2 }]) await assert.rejects(media.getSelfie({ pet }), code('SELFIE_RENDER_REQUIRED'));
  await assert.rejects(media.getSelfie({ type: 'frames', url: 'https://example.com/a.png' }), code('SELFIE_UNAVAILABLE'));
  await fs.writeFile(path.join(dir, 'outside.png'), png()); await fs.symlink(path.join(dir, 'outside.png'), path.join(assetRoot, 'link.png'));
  await assert.rejects(media.getSelfie({ type: 'frames', url: '/assets-local/link.png' }), code('MEDIA_PATH_INVALID'));
  await fs.writeFile(path.join(assetRoot, 'a.png'), png()); await fs.symlink(dir, path.join(workspace, 'selfie'));
  await assert.rejects(media.getSelfie({ type: 'frames', url: '/assets-local/a.png' }), code('MEDIA_PATH_INVALID'));
});
