import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, writeFile, stat, readdir, mkdir, rename, rm, chmod, symlink } from 'node:fs/promises';
import { createScreenPermissions } from '../src/core/screen-permissions.mjs';

const pair = { characterId: 'aiko', conversationId: 'welcome' };
const other = { characterId: 'aiko', conversationId: 'conv-2' };
const at = '2026-10-30T01:00:00.000Z';
const reject = (code, reason) => failure => { assert.equal(failure.code, code); if (reason) assert.equal(failure.reason, reason); assert.doesNotMatch(failure.message, /private-value|credential-echo/); return true; };
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'suna-screen-permissions-')), file = path.join(root, 'permissions/screen.json');
  const store = await createScreenPermissions({ file, clock: () => at, ...options });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); }); return { store, file, root };
}
const deferred = () => { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; };

test('fresh storage is deny-by-default, private and metadata-only with immutable snapshots', async t => {
  const { store, file } = await fixture(t);
  assert.deepEqual(store.snapshot(), { version: 0, grants: [] }); assert.deepEqual(store.check(pair), { allowed: false, revision: 0 });
  assert.equal((await stat(file)).mode & 0o777, 0o600); assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schemaVersion: 1, version: 0, records: [] });
  const result = await store.grant({ ...pair, expectedVersion: 0 }); assert.equal(result.version, 1); assert.deepEqual(store.check(pair), { allowed: true, revision: 1 });
  result.grants[0].characterId = 'changed'; result.grants.push({ ...other }); assert.equal(store.snapshot().grants.length, 1); assert.equal(store.snapshot().grants[0].characterId, 'aiko');
  assert.deepEqual(Object.keys(store.snapshot()).sort(), ['grants', 'version']); assert.deepEqual(Object.keys(store.snapshot().grants[0]).sort(), ['characterId', 'conversationId', 'revision', 'grantedAt'].sort());
});

test('real grants and revocations are monotonic; regrant survives restart without reusing a revision', async t => {
  let time = at; const { store, file } = await fixture(t, { clock: () => time });
  await store.grant({ ...pair, expectedVersion: 0 }); await store.revoke({ ...pair, expectedVersion: 1 }); assert.deepEqual(store.check(pair), { allowed: false, revision: 2 }); assert.equal(store.snapshot().grants.length, 0);
  await store.close(); const second = await createScreenPermissions({ file, clock: () => time }); t.after(() => second.close());
  time = '2026-10-30T02:00:00.000Z'; const newGrant = await second.grant({ ...pair, expectedVersion: 2 }); assert.equal(newGrant.version, 3); assert.equal(newGrant.grants[0].revision, 3); assert.equal(newGrant.grants[0].grantedAt, time);
  await second.grant({ ...other, expectedVersion: 3 }); assert.deepEqual(second.check(pair), { allowed: true, revision: 3 }); assert.deepEqual(second.check(other), { allowed: true, revision: 4 });
  assert.deepEqual(second.check({ characterId: 'another-role', conversationId: 'welcome' }), { allowed: false, revision: 0 });
});

test('same-state updates are idempotent but stale expectedVersion is always rejected first', async t => {
  const callbacks = [], { store, file } = await fixture(t, { onRevoke: value => callbacks.push(value) });
  assert.equal((await store.revoke({ ...pair, expectedVersion: 0 })).version, 0);
  await store.grant({ ...pair, expectedVersion: 0 }); const first = await readFile(file, 'utf8');
  assert.equal((await store.set({ ...pair, enabled: true, expectedVersion: 1 })).version, 1); assert.equal(await readFile(file, 'utf8'), first);
  await assert.rejects(store.grant({ ...pair, expectedVersion: 0 }), reject('permission.conflict')); await store.revoke({ ...pair, expectedVersion: 1 });
  const revoked = await readFile(file, 'utf8'); assert.equal((await store.revoke({ ...pair, expectedVersion: 2 })).version, 2); assert.equal(await readFile(file, 'utf8'), revoked); assert.equal(callbacks.length, 1);
  await assert.rejects(store.revoke({ ...pair, expectedVersion: 1 }), reject('permission.conflict'));
});

test('queued writes check their version under serialization and cannot overwrite a concurrent owner decision', async t => {
  const { store } = await fixture(t);
  const writes = await Promise.allSettled([store.grant({ ...pair, expectedVersion: 0 }), store.grant({ ...other, expectedVersion: 0 }), store.revoke({ ...pair, expectedVersion: 0 })]);
  assert.equal(writes[0].status, 'fulfilled'); assert.equal(writes[1].reason.code, 'permission.conflict'); assert.equal(writes[2].reason.code, 'permission.conflict'); assert.equal(store.snapshot().version, 1); assert.equal(store.snapshot().grants.length, 1);
  await store.grant({ ...other, expectedVersion: 1 }); assert.equal(store.snapshot().version, 2); assert.equal(store.snapshot().grants.length, 2);
});

test('strict IDs, required versions and unknown payload fields cannot create grants', async t => {
  const { store } = await fixture(t);
  for (const value of ['', '__proto__', 'constructor', 'prototype', 'a'.repeat(201), '../role', 'two words', '\0', {}, [], null]) {
    for (const field of ['characterId', 'conversationId']) await assert.rejects(store.grant({ ...pair, [field]: value, expectedVersion: 0 }), reject('permission.invalid'));
  }
  for (const expectedVersion of [undefined, -1, 0.1, '0', NaN, Infinity]) await assert.rejects(store.grant({ ...pair, expectedVersion }), reject('permission.invalid'));
  for (const extra of [{ settings: { enabled: true } }, { toolEnabled: true }, { data: 'private-value' }, { apiKey: 'credential-echo' }, { authority: { isOwner: true } }]) await assert.rejects(store.grant({ ...pair, expectedVersion: 0, ...extra }), reject('permission.invalid'));
  await assert.rejects(store.grant({ ...pair, enabled: false, expectedVersion: 0 }), reject('permission.invalid')); await assert.rejects(store.set({ ...pair, enabled: 'true', expectedVersion: 0 }), reject('permission.invalid'));
  assert.deepEqual(store.snapshot(), { version: 0, grants: [] });
});

test('caller pair validation denies stale grants and still permits revoking an existing orphan', async t => {
  let valid = true; const { store } = await fixture(t, { validatePair: value => valid && value.characterId === pair.characterId && value.conversationId === pair.conversationId });
  await assert.rejects(store.grant({ ...other, expectedVersion: 0 }), reject('permission.notfound')); await assert.rejects(store.revoke({ ...other, expectedVersion: 0 }), reject('permission.notfound'));
  await store.grant({ ...pair, expectedVersion: 0 }); valid = false; assert.deepEqual(store.check(pair), { allowed: false, revision: 1 });
  assert.equal((await store.revoke({ ...pair, expectedVersion: 1 })).version, 2); assert.deepEqual(store.check(pair), { allowed: false, revision: 2 });
  await assert.rejects(store.grant({ ...pair, expectedVersion: 2 }), reject('permission.notfound')); assert.equal(store.snapshot().grants.length, 0);
});

test('revocation notification runs only after the file and cached decision are committed', async t => {
  let store, file, callback; const fixtureResult = await fixture(t, { onRevoke: async event => {
    callback = event; assert.equal(Object.isFrozen(event), true); assert.deepEqual(store.check(pair), { allowed: false, revision: event.revision });
    const disk = JSON.parse(await readFile(file, 'utf8')); assert.equal(disk.version, event.version); assert.equal(disk.records[0].enabled, false); assert.equal(disk.records[0].revision, event.revision);
  } }); ({ store, file } = fixtureResult);
  await store.grant({ ...pair, expectedVersion: 0 }); assert.equal(callback, undefined); await store.revoke({ ...pair, expectedVersion: 1 });
  assert.deepEqual(callback, { ...pair, revision: 2, version: 2 });
});

test('actual failed atomic replacement preserves old permission state and sends no revoke notification', async t => {
  let notifications = 0; const { store, file } = await fixture(t, { onRevoke: () => notifications++ });
  await store.grant({ ...pair, expectedVersion: 0 }); const oldBytes = await readFile(file), backup = file + '.saved';
  await rename(file, backup); await mkdir(file);
  await assert.rejects(store.revoke({ ...pair, expectedVersion: 1 }), reject('permission.storage', 'file.write_failed'));
  assert.deepEqual(store.check(pair), { allowed: true, revision: 1 }); assert.equal(store.snapshot().version, 1); assert.equal(notifications, 0); assert.deepEqual(await readFile(backup), oldBytes);
  assert.equal((await readdir(path.dirname(file))).some(name => name.endsWith('.tmp')), false);
  await rm(file, { recursive: true }); await rename(backup, file); await store.revoke({ ...pair, expectedVersion: 1 }); assert.equal(notifications, 1); assert.equal(store.snapshot().version, 2);
});

test('notification failures never restore a persisted grant or expose callback details', async t => {
  const { store, file } = await fixture(t, { onRevoke: async () => { throw new Error('private-value credential-echo'); } }); await store.grant({ ...pair, expectedVersion: 0 });
  const result = await store.revoke({ ...pair, expectedVersion: 1 }); assert.deepEqual(result, { version: 2, grants: [], revocationNotified: false, notificationError: 'permission.notify_failed' }); assert.deepEqual(store.check(pair), { allowed: false, revision: 2 });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).records[0].enabled, false); assert.doesNotMatch(JSON.stringify(result), /private-value|credential-echo/);
});

test('queued input primitives are frozen and close immediately denies further use while draining a callback', async t => {
  const entered = deferred(), finish = deferred(), secondEntered = deferred(), secondFinish = deferred(); let notifications = 0;
  const { store } = await fixture(t, { onRevoke: async () => { if (++notifications === 1) { entered.resolve(); await finish.promise; } else { secondEntered.resolve(); await secondFinish.promise; } } });
  await store.grant({ ...pair, expectedVersion: 0 }); const revoked = store.revoke({ ...pair, expectedVersion: 1 }); await entered.promise;
  const input = { ...other, expectedVersion: 2 }, queued = store.grant(input); input.characterId = 'changed'; input.expectedVersion = 0;
  finish.resolve(); await revoked; await queued; assert.deepEqual(store.check(other), { allowed: true, revision: 3 }); assert.deepEqual(store.check({ ...other, characterId: 'changed' }), { allowed: false, revision: 0 });
  const secondRevocation = store.revoke({ ...other, expectedVersion: 3 }); await secondEntered.promise;
  const closing = store.close(); assert.equal(store.close(), closing); assert.deepEqual(store.check(other), { allowed: false, revision: 4 });
  let drained = false; void closing.then(() => { drained = true; }); await Promise.resolve(); assert.equal(drained, false);
  await assert.rejects(store.grant({ ...pair, expectedVersion: 4 }), reject('permission.unavailable', 'store.closed'));
  secondFinish.resolve(); await secondRevocation; await closing; assert.equal(drained, true);
});

test('existing file modes are hardened; malformed or pixel-bearing documents are never overwritten', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'suna-screen-invalid-')); t.after(() => rm(root, { recursive: true, force: true })); const file = path.join(root, 'screen.json');
  const record = { ...pair, enabled: true, revision: 1, grantedAt: at }, good = { schemaVersion: 1, version: 1, records: [record] };
  await writeFile(file, JSON.stringify(good), { mode: 0o644 }); await chmod(file, 0o644); const loaded = await createScreenPermissions({ file }); assert.equal((await stat(file)).mode & 0o777, 0o600); assert.equal(loaded.check(pair).allowed, true); await loaded.close();
  for (const document of ['invalid private-value', { ...good, pixels: 'credential-echo' }, { ...good, records: [record, record] }, { ...good, records: [{ ...record, characterId: '__proto__' }] }, { ...good, records: [{ ...record, revision: 2 }] }, { ...good, records: [{ ...record, enabled: false }] }, { schemaVersion: 1, version: 1, records: [] }]) {
    const bytes = typeof document === 'string' ? document : JSON.stringify(document); await writeFile(file, bytes);
    await assert.rejects(createScreenPermissions({ file }), reject('permission.invalid')); assert.equal(await readFile(file, 'utf8'), bytes);
  }
  await writeFile(file, ' '.repeat(4 * 1024 * 1024 + 1)); await assert.rejects(createScreenPermissions({ file }), reject('permission.invalid'));
});

test('symlink permission files and throwing/asynchronous pair validators fail closed without dependency error echoes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'suna-screen-symlink-')); t.after(() => rm(root, { recursive: true, force: true })); const target = path.join(root, 'private-value'), link = path.join(root, 'screen.json');
  await writeFile(target, 'credential-echo', { mode: 0o644 }); await symlink(target, link); await assert.rejects(createScreenPermissions({ file: link }), reject('permission.storage')); assert.equal((await stat(target)).mode & 0o777, 0o644);
  const throwing = await fixture(t, { validatePair: () => { throw new Error('private-value'); } }); await assert.rejects(throwing.store.grant({ ...pair, expectedVersion: 0 }), reject('permission.notfound'));
  const asynchronous = await fixture(t, { validatePair: async () => { throw new Error('credential-echo'); } }); await assert.rejects(asynchronous.store.grant({ ...pair, expectedVersion: 0 }), reject('permission.invalid', 'validator.async'));
});

test('invalid clocks do not commit or notify and permission metadata contains no image or secret fields', async t => {
  let calls = 0; const { store, file } = await fixture(t, { clock: () => 'private-value', onRevoke: () => calls++ });
  await assert.rejects(store.grant({ ...pair, expectedVersion: 0 }), reject('permission.invalid', 'clock.invalid')); assert.equal(calls, 0); assert.equal(store.snapshot().version, 0);
  const disk = await readFile(file, 'utf8'); assert.doesNotMatch(disk, /data|base64|pixels|apiKey|private-value/); assert.deepEqual(store.check(pair), { allowed: false, revision: 0 });
});
