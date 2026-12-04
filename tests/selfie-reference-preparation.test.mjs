import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import {clearModelImageCache} from '../src/core/model-image-preparation.mjs';
const clearNativeCache=()=>clearModelImageCache(JSON.stringify(['native-image-reference',undefined,undefined]));
import { prepareSelfieReference } from '../src/client/selfie-reference-preparation.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const reference = (data, mime, width, height) => ({ data, descriptor: { mime, width, height } });
const fixedError = code => error => {
  assert.equal(error.code, code);
  assert.equal(error.message, code);
  assert.equal(error.cause, undefined);
  return true;
};
const create = (width, height, channels = 3) => sharp({ create: { width, height, channels, background: { r: 70, g: 120, b: 180, alpha: 0.4 } } });

for (const [width, height, format, channels] of [[4200, 2500, 'jpeg', 3], [4632, 2740, 'png', 4]]) {
  test(`normalizes real ${width}x${height} ${format} locally and preserves original`, async () => {
    const data = await create(width, height, channels)[format]().toBuffer();
    const originalHash = hash(data);
    const result = await prepareSelfieReference(reference(data, `image/${format}`, width, height));
    assert.equal(result.descriptor.mime, channels===4?'image/webp':'image/jpeg');
    const output = await sharp(result.data).metadata();
    assert.deepEqual([result.descriptor.width, result.descriptor.height], [output.width, output.height]);
    assert.ok(Math.max(output.width, output.height) <= 3840);
    assert.ok(output.width * output.height <= 8294400);
    assert.ok(result.data.length <= 16 * 1024 * 1024);
    assert.ok(output.width < width && output.height < height);
    assert.ok(Math.abs(output.width / output.height - width / height) < 0.002);
    assert.equal(output.hasAlpha, channels === 4);
    if (channels === 4) {
      const pixel = await sharp(result.data).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
      assert.ok(Math.abs(pixel[3] - 102) <= 1);
    }
    assert.equal(output.exif, undefined);
    assert.equal(hash(data), originalHash);
    result.dispose();
    assert.ok(result.data.every(byte => byte === 0));
    assert.equal(hash(data), originalHash);
  });
}

test('valid references under the limits retain identity, including bytes alias', async () => {
  const data = await create(3840, 2160).png().toBuffer();
  const value = { bytes: data, descriptor: { mime: 'image/png', width: 3840, height: 2160 }, extra: true };
  assert.equal(await prepareSelfieReference(value), value);
});

test('oversized image is auto oriented without retaining private EXIF', async () => {
  const data = await create(4200, 2500).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const result = await prepareSelfieReference(reference(data, 'image/jpeg', 4200, 2500));
  const output = await sharp(result.data).metadata();
  assert.ok(output.height > output.width);
  assert.ok(Math.abs(output.height / output.width - 4200 / 2500) < 0.002);
  assert.equal(output.orientation, undefined);
  assert.equal(output.exif, undefined);
  result.dispose();
});

test('descriptor mismatch, corrupt input and paths produce fixed private errors', async () => {
  const data = await create(24, 20).png().toBuffer();
  for (const value of [
    reference(data, 'image/png', 25, 20),
    reference(data, 'image/jpeg', 24, 20),
    reference(Buffer.from('PRIVATE body /Users/private/secret.png'), 'image/png', 24, 20),
    reference('/Users/private/secret.png', 'image/png', 24, 20),
    reference('https://private.example/secret.png', 'image/png', 24, 20),
    reference(Buffer.alloc(16 * 1024 * 1024 + 1), 'image/png', 24, 20),
  ]) await assert.rejects(prepareSelfieReference(value), fixedError('IMAGE_REFERENCE_PREPARATION_FAILED'));
});

test('claimed metadata mismatch and invalid decoded dimensions fail safely', async () => {
  const data = await create(24, 20).png().toBuffer();
  await assert.rejects(prepareSelfieReference(reference(data, 'image/png', 8001, 8000)), fixedError('IMAGE_REFERENCE_PREPARATION_FAILED'));
  const oversized = Buffer.from(data);
  oversized.writeUInt32BE(8001, 16);
  oversized.writeUInt32BE(8000, 20);
  oversized.writeUInt32BE(crc32(oversized.subarray(12, 29)), 29);
  await assert.rejects(prepareSelfieReference(reference(oversized, 'image/png', 8000, 8000)), fixedError('IMAGE_REFERENCE_PREPARATION_FAILED'));
});

test('cancellation and expired deadlines never return bytes or disclose abort reasons', async () => {
  clearNativeCache();
  const data = await create(4200, 2500).jpeg().toBuffer();
  const value = reference(data, 'image/jpeg', 4200, 2500);
  const originalHash = hash(data);
  const controller = new AbortController();
  controller.abort(new Error('PRIVATE abort body'));
  await assert.rejects(prepareSelfieReference(value, { signal: controller.signal }), fixedError('IMAGE_CANCELLED'));
  await assert.rejects(prepareSelfieReference(value, { deadline: Date.now() - 1 }), fixedError('IMAGE_TIMEOUT'));
  const during = new AbortController();
  const pending = prepareSelfieReference(value, { signal: during.signal });
  const timer = setTimeout(() => during.abort(new Error('PRIVATE late body')), 5);
  try { await assert.rejects(pending, fixedError('IMAGE_CANCELLED')); } finally { clearTimeout(timer); }
  await assert.rejects(prepareSelfieReference(value, { deadline: Date.now() + 20 }), fixedError('IMAGE_TIMEOUT'));
  const timed = new AbortController();
  const timedPending = prepareSelfieReference(value, { signal: timed.signal });
  const timeoutTimer = setTimeout(() => timed.abort(Object.assign(new Error('PRIVATE timeout body'), { code: 'IMAGE_TIMEOUT' })), 5);
  try { await assert.rejects(timedPending, fixedError('IMAGE_TIMEOUT')); } finally { clearTimeout(timeoutTimer); }
  assert.equal(hash(data), originalHash);
});

test('high entropy JPEG is encoded within the native model budget', async () => {
  const width = 4200, height = 2500;
  const pixels = Buffer.allocUnsafe(width * height * 3);
  let state = 0x12345678;
  for (let i = 0; i < pixels.length; i++) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    pixels[i] = state & 255;
  }
  const data = await sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  pixels.fill(0);
  assert.ok(data.length <= 16 * 1024 * 1024);
  const originalHash = hash(data);
  const result = await prepareSelfieReference(reference(data, 'image/jpeg', width, height));
  assert.ok(result.data.length <= 16 * 1024 * 1024);
  assert.ok(result.descriptor.width <= 3732);
  assert.ok(Math.abs(result.descriptor.width / result.descriptor.height - width / height) < 0.002);
  assert.equal(hash(data), originalHash);
  result.dispose();
});

test('valid PNG headers with CRC-correct corrupt IDAT must fail actual pixel validation', async () => {
  const original = await create(24, 20, 4).png().toBuffer();
  const corrupt = Buffer.from(original);
  let changed = false;
  for (let offset = 8; offset + 12 <= corrupt.length;) {
    const size = corrupt.readUInt32BE(offset);
    if (corrupt.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
      corrupt.fill(0xff, offset + 8, offset + 8 + size);
      corrupt.writeUInt32BE(crc32(corrupt.subarray(offset + 4, offset + 8 + size)), offset + 8 + size);
      changed = true;
      break;
    }
    offset += size + 12;
  }
  assert.ok(changed);
  const metadata = await sharp(corrupt).metadata();
  assert.deepEqual([metadata.width, metadata.height], [24, 20]);
  await assert.rejects(sharp(corrupt).raw().toBuffer());
  const originalHash = hash(corrupt);
  await assert.rejects(prepareSelfieReference(reference(corrupt, 'image/png', 24, 20)), fixedError('IMAGE_REFERENCE_PREPARATION_FAILED'));
  assert.equal(hash(corrupt), originalHash);
});

test('under-limit decoded temporary pixels are erased on success, cancellation and timeout', async t => {
  const data = await create(24, 20, 4).png().toBuffer();
  const value = reference(data, 'image/png', 24, 20);
  const originalHash = hash(data);
  const toBuffer = sharp.prototype.toBuffer;
  for (const outcome of ['success', 'IMAGE_CANCELLED', 'IMAGE_TIMEOUT']) {
    clearNativeCache();
    let temporary;
    const controller = new AbortController();
    const hooked = t.mock.method(sharp.prototype, 'toBuffer', function (...args) {
      return toBuffer.apply(this, args).then(result => {
        temporary = result;
        assert.ok(Buffer.isBuffer(temporary));
        assert.ok(temporary.some(byte => byte !== 0));
        if (outcome !== 'success') controller.abort(Object.assign(new Error('PRIVATE decoded abort'), { code: outcome }));
        return result;
      });
    });
    try {
      const operation = prepareSelfieReference(value, { signal: controller.signal });
      if (outcome === 'success') assert.equal(await operation, value);
      else await assert.rejects(operation, fixedError(outcome));
      assert.ok(temporary?.every(byte => byte === 0));
      assert.equal(hash(data), originalHash);
    } finally { hooked.mock.restore(); }
  }
});
