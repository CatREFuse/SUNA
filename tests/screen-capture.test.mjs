import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync } from 'node:zlib';
import { crc32 } from '../src/channels/archive.mjs';
import { createScreenCaptureHost, MAX_SCREEN_CAPTURE_BYTES, MAX_SCREEN_CAPTURE_TOTAL_BYTES, MAX_SCREEN_CAPTURE_IMAGES } from '../desktop/screen-capture.mjs';

// Injected NativeImage fixtures only. This suite never imports Electron or captures a desktop.
function png(width, height, marker = 31) {
  const chunk = (type, data) => { const name = Buffer.from(type), size = Buffer.alloc(4), checksum = Buffer.alloc(4); size.writeUInt32BE(data.length); checksum.writeUInt32BE(crc32(Buffer.concat([name, data]))); return Buffer.concat([size, name, data, checksum]); };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 0;
  const pixels = Buffer.alloc((width + 1) * height, marker); for (let y = 0; y < height; y++) pixels[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
function nativeImage(width = 640, height = 360, marker = 31, options = {}, record = { encodes: 0, resizes: [] }) {
  return { record, isEmpty: () => !!options.empty, getSize: scale => { assert.equal(scale, 1); return { width, height }; },
    crop() { assert.fail('capture must never crop'); },
    resize(settings) {
      assert.equal(Object.hasOwn(settings, 'width') !== Object.hasOwn(settings, 'height'), true, 'only one dimension may be specified to preserve aspect');
      record.resizes.push(settings); const ratio = settings.width ? settings.width / width : settings.height / height;
      return nativeImage(Math.round(width * ratio), Math.round(height * ratio), marker, options, record);
    },
    toPNG(settings) {
      record.encodes++; assert.deepEqual(settings, { scaleFactor: 1 });
      if (options.throw) throw options.throw;
      if (options.encodingMismatch) return png(1, 1);
      if (options.oversized && (options.alwaysOversized || Math.max(width, height) > 3072)) {
        const data = Buffer.alloc(MAX_SCREEN_CAPTURE_BYTES + 1); png(width, height).copy(data); return data;
      }
      return png(width, height, marker);
    }
  };
}
const display = (overrides = {}) => ({ id: 42, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1, rotation: 0, ...overrides });
const request = (runId = 'run-a', overrides = {}) => ({ permissionGranted: true, runId, characterId: 'aiko', conversationId: 'conversation-a', triggerId: `trigger-${runId}`, provider: 'configured-provider', model: 'configured-image-model', grantRevision: 1, ...overrides });
const source = (image = nativeImage(), overrides = {}) => ({ id: 'screen:12:0', display_id: '42', name: 'Entire Screen', thumbnail: image, ...overrides });
const matches = (code, reason) => error => { assert.equal(error.code, code); if (reason) assert.equal(error.reason, reason); return true; };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function until(check) { for (let n = 0; n < 100; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 1)); } assert.fail('dependency did not run'); }
function setup(t, overrides = {}) {
  const state = { auth: [], sources: [], displayCalls: 0, permissions: [], permission: 'granted', grant: { allowed: true, revision: 1 }, currentDisplay: display(), image: nativeImage() };
  const screen = overrides.screen ?? { getPrimaryDisplay: () => { state.displayCalls++; return state.currentDisplay; }, getAllDisplays: () => state.currentDisplays ?? [state.currentDisplay] };
  const testScreen = { ...screen, getAllDisplays: screen.getAllDisplays ?? (() => [screen.getPrimaryDisplay()]) };
  const host = createScreenCaptureHost({
    authorize: async input => { state.auth.push(input); assert.equal(Object.isFrozen(input.binding), true); return state.grant; },
    desktopCapturer: { getSources: async options => { state.sources.push(options); return [source(state.image)]; } },
    systemPreferences: { getMediaAccessStatus: type => { state.permissions.push(type); return state.permission; } },
    clock: () => '2026-10-30T00:00:00.000Z', ...overrides, screen: testScreen
  }); t.after(() => host.close()); return { host, state };
}

test('only exact trusted owner and a complete fixed run binding may reach authorization', async t => {
  const { host, state } = setup(t);
  for (const value of [false, 'true', 1, undefined]) await assert.rejects(host.capture(request(`not-owner-${value}`, { permissionGranted: value })), matches('permission.denied', 'permission.required'));
  await assert.rejects(host.capture(request('not-owner-false')), matches('permission.denied', 'permission.required'));
  for (const field of ['runId', 'characterId', 'conversationId', 'triggerId', 'provider', 'model']) await assert.rejects(host.capture(request(`missing-${field}`, { [field]: '' })), matches('capture.unavailable', 'context.invalid'));
  assert.equal(state.auth.length, 0); assert.equal(state.sources.length, 0); assert.equal(state.displayCalls, 0);
});

test('each capture checks the current persistent grant twice and returns a fresh memory-only image', async t => {
  const { host, state } = setup(t); const input = request(); input.untrustedExtra = 'must not enter authorization';
  const batch = await host.capture(input), first = batch.images[0]; state.image = nativeImage(640, 360, 77); const second = (await host.capture(input)).images[0];
  assert.deepEqual(Object.keys(batch).sort(), ['images', 'grantRevision', 'capturedAt'].sort());assert.equal(batch.images.length, 1);assert.equal(batch.capturedAt, first.capturedAt);assert.equal(batch.grantRevision, first.grantRevision);
  assert.deepEqual(state.auth.map(value => value.phase), ['before', 'after', 'before', 'after']);
  assert.equal(state.auth.every(value => value.binding.untrustedExtra === undefined), true); assert.equal(state.auth[0].signal instanceof AbortSignal, true);
  assert.equal(first.mime, 'image/png'); assert.equal(first.displayId, '42'); assert.equal(first.grantRevision, 1); assert.equal(first.capturedAt, '2026-10-30T00:00:00.000Z');
  assert.equal(first.width, 640); assert.equal(first.height, 360); assert.equal(first.source.fullDisplay, true); assert.notEqual(first.data, second.data);
  assert.deepEqual(Object.keys(first).sort(), ['mime', 'data', 'width', 'height', 'capturedAt', 'displayId', 'grantRevision', 'source'].sort());
  const bytes = Buffer.from(second.data, 'base64'); assert.equal(bytes.toString('base64'), second.data);
  const idatSize = bytes.readUInt32BE(33), raw = inflateSync(bytes.subarray(41, 41 + idatSize)); assert.equal(raw[1], 77); assert.equal(raw.at(-1), 77);
  assert.equal(state.sources.length, 2); assert.equal(state.permissions.every(type => type === 'screen'), true);
});

test('an explicit grant revision is mandatory and stale requests fail before collection', async t => {
  const { host, state } = setup(t);
  for (const value of [undefined, null, '1', -1, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(host.capture(request(`revision-invalid-${value}`, { grantRevision: value })), matches('permission.denied', 'grant.invalid'));
  }
  assert.equal(state.auth.length, 0);
  state.grant = { allowed: true, revision: 2 };
  await assert.rejects(host.capture(request('revision-stale')), matches('permission.denied', 'grant.changed'));
  assert.equal(state.sources.length, 0);
  await assert.rejects(host.capture(request('revision-stale', { grantRevision: 2 })), matches('permission.denied', 'grant.changed'));
  assert.equal((await host.capture(request('revision-fresh', { grantRevision: 2 }))).grantRevision, 2);
});

test('an absent grant or denied/unknown system permission never calls getSources and cannot be retried in the same run', async t => {
  const { host, state } = setup(t); state.grant = { allowed: false, revision: 1 };
  await assert.rejects(host.capture(request('denied-grant')), matches('permission.denied', 'grant.missing')); state.grant = { allowed: true, revision: 1 };
  await assert.rejects(host.capture(request('denied-grant')), matches('permission.denied', 'grant.missing'));
  for (const permission of ['denied', 'restricted', 'not-determined', 'unknown']) {
    state.permission = permission;
    await assert.rejects(host.capture(request(permission)), matches(permission === 'denied' || permission === 'restricted' ? 'permission.denied' : 'capture.unavailable'));
    state.permission = 'granted'; await assert.rejects(host.capture(request(permission)));
  }
  assert.equal(state.sources.length, 0);
});

test('provider/model, role, conversation and trigger changes permanently invalidate an already bound run', async t => {
  const { host, state } = setup(t);
  for (const field of ['characterId', 'conversationId', 'triggerId', 'provider', 'model']) {
    const original = request(`change-${field}`); await host.capture(original); const count = state.sources.length;
    await assert.rejects(host.capture({ ...original, [field]: 'different' }), matches('permission.denied', 'context.changed'));
    await assert.rejects(host.capture(original), matches('permission.denied', 'context.changed')); assert.equal(state.sources.length, count);
  }
});

test('request mutation cannot change the frozen subject during an asynchronous grant check', async t => {
  const wait = deferred(), seen = []; const { host } = setup(t, { authorize: async input => { seen.push(input); if (input.phase === 'before') await wait.promise; return { allowed: true, revision: 1 }; } });
  const input = request(), result = host.capture(input); await until(() => seen.length === 1); input.provider = 'mutated-provider'; input.characterId = 'other'; wait.resolve(); await result;
  assert.equal(seen.every(value => value.binding.provider === 'configured-provider' && value.binding.characterId === 'aiko'), true);
  await assert.rejects(host.capture(input), matches('permission.denied', 'context.changed'));
});

test('caller abort before authorization completes prevents all capture and ignores late approval', async t => {
  const wait = deferred(), started = deferred(), controller = new AbortController(); let captured = 0;
  const { host } = setup(t, { authorize: async () => { started.resolve(); return wait.promise; }, desktopCapturer: { getSources: async () => { captured++; return [source()]; } } });
  const input = request('cancel-before', { signal: controller.signal }), result = host.capture(input); await started.promise; controller.abort('sensitive external reason');
  await assert.rejects(result, matches('run.cancelled', 'caller.cancelled')); wait.resolve({ allowed: true, revision: 1 }); await Promise.resolve();
  await assert.rejects(host.capture(request('cancel-before')), matches('run.cancelled')); assert.equal(captured, 0);
});

test('releaseRun tombstones unseen and in-flight runs and late native data is never encoded', async t => {
  const wait = deferred(), image = nativeImage(); let captured = 0;
  const { host } = setup(t, { desktopCapturer: { getSources: () => { captured++; return wait.promise; } } });
  host.releaseRun('unseen'); await assert.rejects(host.capture(request('unseen')), matches('run.cancelled', 'run.released')); assert.equal(captured, 0);
  const result = host.capture(request('in-flight')); await until(() => captured === 1); host.releaseRun('in-flight'); await assert.rejects(result, matches('run.cancelled', 'run.released'));
  wait.resolve([source(image)]); await Promise.resolve(); await Promise.resolve(); assert.equal(image.record.encodes, 0);
  await assert.rejects(host.capture(request('in-flight')), matches('run.cancelled')); assert.equal(captured, 1);
});

test('revoke cancels every run of only the affected pair; a new run requires the current reissued grant', async t => {
  const waits = [deferred(), deferred()], calls = [], deniedPairs = new Set(); let revision = 1;
  const { host } = setup(t, { authorize: async ({ binding }) => ({ allowed: !deniedPairs.has(binding.conversationId), revision }), desktopCapturer: { getSources: () => { calls.push(true); return calls.length <= 2 ? waits[calls.length - 1].promise : Promise.resolve([source()]); } } });
  const first = host.capture(request('pair-a1')), second = host.capture(request('pair-a2')); await until(() => calls.length === 2);
  const other = request('pair-b', { conversationId: 'conversation-b' }); await host.capture(other);
  deniedPairs.add('conversation-a'); host.revoke({ characterId: 'aiko', conversationId: 'conversation-a' });
  await assert.rejects(first, matches('permission.denied', 'grant.revoked')); await assert.rejects(second, matches('permission.denied', 'grant.revoked')); await host.capture(other);
  await assert.rejects(host.capture(request('pair-a-new')), matches('permission.denied', 'grant.missing'));
  deniedPairs.delete('conversation-a'); revision = 2; await assert.rejects(host.capture(request('pair-a1')), matches('permission.denied', 'grant.revoked'));
  assert.equal((await host.capture(request('pair-a-reissued', { grantRevision: 2 }))).grantRevision, 2);
  for (const wait of waits) wait.resolve([source()]);
});

test('revocation or revision change after native capture prevents returning the image', async t => {
  for (const mode of ['deny', 'revision', 'revoke']) await t.test(mode, async sub => {
    let host; const image = nativeImage(); const setupResult = setup(sub, { authorize: async ({ phase }) => {
      if (phase === 'after' && mode === 'revoke') host.revoke({ characterId: 'aiko', conversationId: 'conversation-a' });
      return { allowed: !(phase === 'after' && mode === 'deny'), revision: phase === 'after' && mode === 'revision' ? 2 : 1 };
    }, desktopCapturer: { getSources: async () => [source(image)] } }); host = setupResult.host;
    await assert.rejects(host.capture(request()), matches('permission.denied', mode === 'deny' ? 'grant.missing' : mode === 'revision' ? 'grant.changed' : 'grant.revoked'));
    assert.equal(image.record.encodes, 1); await assert.rejects(host.capture(request()), matches('permission.denied'));
  });
});

test('timeouts revoke the run during authorization or native collection without waiting for unabortable dependencies', async t => {
  for (const phase of ['authorization', 'native']) await t.test(phase, async sub => {
    const wait = deferred(), image = nativeImage(); let collections = 0;
    const { host } = setup(sub, { timeoutMs: 10, authorize: async () => phase === 'authorization' ? wait.promise : { allowed: true, revision: 1 }, desktopCapturer: { getSources: () => { collections++; return wait.promise; } } });
    await assert.rejects(host.capture(request()), matches('run.cancelled', 'capture.timeout')); await assert.rejects(host.capture(request()), matches('run.cancelled'));
    wait.resolve(phase === 'authorization' ? { allowed: true, revision: 1 } : [source(image)]); await Promise.resolve(); await Promise.resolve();
    assert.equal(collections, phase === 'native' ? 1 : 0); assert.equal(image.record.encodes, 0);
  });
});

test('close shares completion, rejects pending calls and never encodes late native output', async t => {
  const wait = deferred(), image = nativeImage(); let collections = 0;
  const { host } = setup(t, { desktopCapturer: { getSources: () => { collections++; return wait.promise; } } });
  const result = host.capture(request()); await until(() => collections === 1); const closing = host.close(); assert.equal(host.close(), closing);
  await assert.rejects(result, matches('tool.disabled', 'host.closed')); await closing;
  wait.resolve([source(image)]); await Promise.resolve(); await Promise.resolve(); assert.equal(image.record.encodes, 0);
  await assert.rejects(host.capture(request('new-run')), matches('tool.disabled')); assert.equal(collections, 1);
});

test('primary source uses exact display_id, never screen order, title or a window source', async t => {
  const expected = nativeImage(640, 360, 91), decoy = nativeImage(640, 360, 14), calls = [];
  const { host } = setup(t, { desktopCapturer: { getSources: async options => { calls.push(options); return [source(decoy, { display_id: '7', name: 'Entire Screen', id: 'screen:0:0' }), source(expected, { name: 'Secondary-looking title' }), source(decoy, { id: 'window:1:0' })]; } } });
  const image = (await host.capture(request())).images[0]; assert.equal(image.data, png(640, 360, 91).toString('base64')); assert.equal(decoy.record.encodes, 0);
  assert.deepEqual(calls[0], { types: ['screen'], thumbnailSize: { width: 1280, height: 720 }, fetchWindowIcons: false });
});

test('missing, ambiguous or empty primary sources fail instead of returning another display', async t => {
  for (const sources of [[], [source(undefined, { display_id: '' })], [source(undefined, { display_id: '7' })], [source(undefined, { id: 'window:2:0' })], [source(), source()], [source(nativeImage(640, 360, 1, { empty: true }))]]) {
    const { host } = setup(t, { desktopCapturer: { getSources: async () => sources } }); await assert.rejects(host.capture(request()), matches('capture.unavailable'));
  }
});

test('primary display changes in collection or after the grant recheck discard the capture', async t => {
  for (const phase of ['collection', 'grant']) await t.test(phase, async sub => {
    let primary = display(), image = nativeImage();
    const { host } = setup(sub, { screen: { getPrimaryDisplay: () => primary }, desktopCapturer: { getSources: async () => { if (phase === 'collection') primary = display({ id: 7 }); return [source(image)]; } }, authorize: async ({ phase: step }) => { if (step === 'after' && phase === 'grant') primary = display({ scaleFactor: 2 }); return { allowed: true, revision: 1 }; } });
    await assert.rejects(host.capture(request()), matches('capture.unavailable', 'display.changed')); assert.equal(image.record.encodes, phase === 'collection' ? 0 : 1);
  });
});

test('the full display is downscaled proportionally to 4096 and the actual PNG dimensions are reported', async t => {
  const image = nativeImage(8192, 4096), options = [];
  const { host } = setup(t, { screen: { getPrimaryDisplay: () => display({ bounds: { x: -4096, y: 0, width: 4096, height: 2048 }, scaleFactor: 2 }) }, desktopCapturer: { getSources: async value => { options.push(value); return [source(image)]; } } });
  const captured = (await host.capture(request())).images[0]; assert.equal(captured.width, 4096); assert.equal(captured.height, 2048); assert.equal(captured.source.thumbnailWidth, 8192); assert.equal(captured.source.displayWidth, 8192); assert.equal(captured.source.downscaled, true);
  assert.deepEqual(options[0].thumbnailSize, { width: 4096, height: 2048 }); assert.deepEqual(image.record.resizes, [{ width: 4096, quality: 'best' }]);
  const bytes = Buffer.from(captured.data, 'base64'); assert.equal(bytes.readUInt32BE(16), 4096); assert.equal(bytes.readUInt32BE(20), 2048); assert(bytes.length <= MAX_SCREEN_CAPTURE_BYTES);
});

test('an oversized PNG is reduced without cropping, while an encoder that cannot meet 8 MiB fails', async t => {
  const image = nativeImage(4096, 2304, 1, { oversized: true }); const { host } = setup(t, { desktopCapturer: { getSources: async () => [source(image)] } });
  const captured = (await host.capture(request())).images[0]; assert.equal(captured.width, 3072); assert.equal(captured.height, 1728); assert.equal(captured.source.fullDisplay, true); assert(Buffer.from(captured.data, 'base64').length <= MAX_SCREEN_CAPTURE_BYTES);
  const impossible = setup(t, { desktopCapturer: { getSources: async () => [source(nativeImage(640, 360, 1, { oversized: true, alwaysOversized: true }))] } });
  await assert.rejects(impossible.host.capture(request()), matches('capture.unavailable', 'image.too_large'));
});

test('aspect or encoded dimension mismatches are rejected and native dependency errors never leak details', async t => {
  for (const image of [nativeImage(640, 480), nativeImage(640, 360, 1, { encodingMismatch: true }), nativeImage(640, 360, 1, { throw: Object.assign(new Error('/private/customer/secret-key'), { code: 'capture.unavailable' }) })]) {
    const { host } = setup(t, { desktopCapturer: { getSources: async () => [source(image)] } }); await assert.rejects(host.capture(request()), error => { assert.equal(error.code, 'capture.unavailable'); assert.doesNotMatch(error.message, /customer|secret-key/); return true; });
  }
  const { host } = setup(t, { authorize: async () => { throw Object.assign(new Error('private auth secret'), { code: 'permission.denied' }); } });
  await assert.rejects(host.capture(request()), error => { assert.equal(error.code, 'capture.unavailable'); assert.equal(error.reason, 'host.failed'); assert.doesNotMatch(error.message, /private|secret/); return true; });
});

test('bounded run tracking fails closed instead of evicting release tombstones', async t => {
  const { host, state } = setup(t, { maxTrackedRuns: 2 }); host.releaseRun('released-a'); host.releaseRun('released-b'); host.releaseRun('released-c');
  await assert.rejects(host.capture(request('released-a')), matches('run.cancelled', 'run.released'));
  await assert.rejects(host.capture(request('released-c')), matches('capture.unavailable', 'host.capacity'));
  await assert.rejects(host.capture(request('new')), matches('capture.unavailable', 'host.capacity')); assert.equal(state.sources.length, 0); assert.equal(state.auth.length, 0);
});

test('all displays are matched by exact IDs, ordered primary first and preserve mixed orientation and scale', async t => {
  const primary = display(), portrait = display({ id: 7, bounds: { x: -1080, y: 0, width: 1080, height: 1920 } }), retina = display({ id: 2, bounds: { x: 1280, y: 0, width: 1600, height: 900 }, scaleFactor: 2 });
  const a = nativeImage(640, 360, 11), b = nativeImage(270, 480, 22), c = nativeImage(800, 450, 33), calls = []; let enumerations = 0;
  const { host } = setup(t, { screen: { getPrimaryDisplay: () => primary, getAllDisplays: () => ++enumerations % 2 ? [portrait, primary, retina] : [retina, portrait, primary] }, desktopCapturer: { getSources: async options => { calls.push(options); return [source(b, { display_id: '7' }), source(c, { display_id: '2' }), source(a)]; } } });
  const batch = await host.capture(request('all'));
  assert.deepEqual(batch.images.map(image => image.displayId), ['42', '2', '7']); assert.equal(batch.images.length, 3); assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].thumbnailSize, { width: 3200, height: 1920 });
  assert.deepEqual(batch.images.map(image => [image.width, image.height]), [[640, 360], [800, 450], [270, 480]]);
  assert.deepEqual(batch.images.map(image => image.source.displayWidth), [1280, 3200, 1080]);
  assert.deepEqual(batch.images.map(image => image.data), [png(640, 360, 11), png(800, 450, 33), png(270, 480, 22)].map(bytes => bytes.toString('base64')));
  assert(batch.images.every(image => image.capturedAt === batch.capturedAt && image.grantRevision === batch.grantRevision && image.source.fullDisplay));
});

test('a missing or ambiguous secondary display fails the whole batch before encoding a primary substitute', async t => {
  for (const mode of ['missing', 'ambiguous']) await t.test(mode, async sub => {
    const primary = nativeImage(), secondary = display({ id: 7 });
    const { host } = setup(sub, { screen: { getPrimaryDisplay: () => display(), getAllDisplays: () => [display(), secondary] }, desktopCapturer: { getSources: async () => [source(primary), ...(mode === 'ambiguous' ? [source(nativeImage(), { display_id: '7' }), source(nativeImage(), { display_id: '7' })] : [])] } });
    await assert.rejects(host.capture(request()), matches('capture.unavailable', mode === 'missing' ? 'source.not_found' : 'source.ambiguous'));assert.equal(primary.record.encodes, 0);
  });
});

test('failure on a later screen discards and zeroes already encoded sibling buffers', async t => {
  const first = nativeImage(), encode = first.toPNG, owned = [];
  first.toPNG = options => { const bytes = encode(options); owned.push(bytes); return bytes; };
  const { host } = setup(t, { screen: { getPrimaryDisplay: () => display(), getAllDisplays: () => [display(), display({ id: 7 })] }, desktopCapturer: { getSources: async () => [source(first), source(nativeImage(640, 360, 3, { empty: true }), { display_id: '7' })] } });
  await assert.rejects(host.capture(request()), matches('capture.unavailable', 'image.empty'));assert.equal(owned.length, 1);assert(owned[0].every(byte => byte === 0));
  await assert.rejects(host.capture(request()), matches('capture.unavailable', 'image.empty'));
});

test('secondary topology or primary selection changes reject all captured screens', async t => {
  for (const mode of ['unplug', 'resize', 'primary']) await t.test(mode, async sub => {
    const first = display(), second = display({ id: 7, bounds: { x: 1280, y: 0, width: 1280, height: 720 } });let primary = first, displays = [first, second];const image = nativeImage();
    const { host } = setup(sub, { screen: { getPrimaryDisplay: () => primary, getAllDisplays: () => displays }, desktopCapturer: { getSources: async () => { if (mode === 'unplug') displays = [first];else if (mode === 'resize') displays = [first, { ...second, rotation: 90 }];else primary = second;return [source(image), source(nativeImage(), { display_id: '7' })]; } } });
    await assert.rejects(host.capture(request()), matches('capture.unavailable', 'display.changed'));assert.equal(image.record.encodes, 0);
  });
});

test('empty, duplicate, over-limit or incomplete display enumeration never falls back to primary-only capture', async t => {
  for (const displays of [[], [display(), display()], Array.from({ length: MAX_SCREEN_CAPTURE_IMAGES + 1 }, (_, id) => display({ id })), [display({ id: 7 })]]) {
    let collections = 0;const { host } = setup(t, { screen: { getPrimaryDisplay: () => display(), getAllDisplays: () => displays }, desktopCapturer: { getSources: async () => { collections++;return [source()]; } } });
    await assert.rejects(host.capture(request()), matches('capture.unavailable'));assert.equal(collections, 0);
  }
  assert.throws(() => createScreenCaptureHost({ screen: { getPrimaryDisplay: () => display() }, desktopCapturer: { getSources() {} }, systemPreferences: { getMediaAccessStatus() {} }, authorize() {} }), TypeError);
});

test('the total encoded-screen byte budget rejects a complete oversized batch and clears every buffer', async t => {
  const displays = [42, 1, 2, 3].map(id => display({ id })), owned = [], bytesPerImage = 7 * 1024 * 1024;
  assert(bytesPerImage < MAX_SCREEN_CAPTURE_BYTES);assert(bytesPerImage * displays.length > MAX_SCREEN_CAPTURE_TOTAL_BYTES);
  const sources = displays.map(display => { const image = nativeImage();image.toPNG = () => { const bytes = Buffer.alloc(bytesPerImage);png(640, 360).copy(bytes);owned.push(bytes);return bytes; };return source(image, { display_id: String(display.id) }); });
  const { host } = setup(t, { screen: { getPrimaryDisplay: () => displays[0], getAllDisplays: () => displays }, desktopCapturer: { getSources: async () => sources } });
  await assert.rejects(host.capture(request()), matches('capture.unavailable', 'image.too_large'));assert.equal(owned.length, 4);assert(owned.every(bytes => bytes.every(byte => byte === 0)));
});

test('same-Run batches serialize collection while keeping their independently fresh image order', async t => {
  const first = deferred(), second = deferred();let calls = 0;
  const { host } = setup(t, { desktopCapturer: { getSources: () => ++calls === 1 ? first.promise : second.promise } });
  const a = host.capture(request()), b = host.capture(request());await until(() => calls === 1);await new Promise(resolve => setTimeout(resolve, 5));assert.equal(calls, 1);
  first.resolve([source(nativeImage(640, 360, 11))]);const one = await a;await until(() => calls === 2);second.resolve([source(nativeImage(640, 360, 22))]);const two = await b;
  assert.equal(one.images[0].data, png(640, 360, 11).toString('base64'));assert.equal(two.images[0].data, png(640, 360, 22).toString('base64'));
});

test('release aborts an active batch and its queued sibling without another native capture', async t => {
  const wait = deferred(), image = nativeImage();let calls = 0;
  const { host } = setup(t, { desktopCapturer: { getSources: () => { calls++;return wait.promise; } } });
  const a = host.capture(request()), b = host.capture(request());await until(() => calls === 1);host.releaseRun('run-a');await assert.rejects(a, matches('run.cancelled', 'run.released'));await assert.rejects(b, matches('run.cancelled', 'run.released'));
  wait.resolve([source(image)]);await Promise.resolve();await Promise.resolve();assert.equal(calls, 1);assert.equal(image.record.encodes, 0);
});
