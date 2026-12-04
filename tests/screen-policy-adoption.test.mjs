import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBookService } from '../src/core/book-service.mjs';
import { evaluateToolPermission } from '../src/core/tool-permissions.mjs';

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'suna-adopt-policy-')), revokes = [], events = [];
  const book = createBookService({ dataDir, runtime: { restrictImages: pair => revokes.push(pair) }, toolServices: { screenAccess: { revoke: pair => revokes.push(pair) } } });
  book.subscribe(event => events.push(event));
  t.after(async () => { await book.close(); await rm(dataDir, { recursive: true, force: true }); });
  const version = () => book.getPermissions().version;
  const adopt = (characterId, conversationId, expectedVersion = version()) => book.adoptScreenPolicy({ characterId, conversationId, expectedVersion });
  function rejected(input, code) {
    const before = book.getPermissions(), count = { events: events.length, revokes: revokes.length };
    assert.throws(() => book.adoptScreenPolicy(input), { code });
    assert.deepEqual(book.getPermissions(), before, 'rejection must not change version, records or legacy denials');
    assert.equal(events.length, count.events, 'rejection must not broadcast permission invalidation');
    assert.equal(revokes.length, count.revokes, 'rejection must not revoke an unrelated live capability');
  }
  const migrate = pairs => book.migrateScreenPermissions(pairs.map(pair => ({ ...pair, enabled: false })));
  return { book, dataDir, adopt, version, migrate, rejected, revokes, events };
}

for (const [channel, kind] of [['desktop', 'direct'], ['desktop', 'group'], ['onebot', 'direct'], ['onebot', 'group'], ['third-party-extension', 'direct']]) {
  test(`adoption removes only the exact legacy pair for ${channel}/${kind}`, async t => {
    const { book, adopt, version, migrate, revokes } = await fixture(t);
    const second = book.createCharacter({ name: 'Second fixture role' });
    const conv = book.createConversation({ channel, kind, participantIds: ['aiko', ...(kind === 'group' ? [second.id] : [])] });
    const other = book.createConversation({ channel: 'onebot', kind: 'group', participantIds: ['aiko', second.id] });
    const target = { characterId: 'aiko', conversationId: conv.id };
    const kept = [{ characterId: 'aiko', conversationId: other.id }, { characterId: second.id, conversationId: other.id }];
    book.setPermission({ characterId: 'aiko', tool: 'screenshot', scope: 'role', field: 'local', value: 'deny', expectedVersion: version() });
    migrate([target, ...kept]);
    const before = book.getPermissions(), result = adopt('aiko', conv.id);
    assert.equal(result.version, before.version + 1);
    assert.deepEqual(result.legacyScreenDenials, kept);
    assert.deepEqual(result.records, before.records, 'adoption must not add an allow or rewrite policy');
    assert.equal(evaluateToolPermission({ ...result, characterId: 'aiko', tool: 'screenshot', conversation: { ...conv, channel: 'desktop' }, sender: { type: 'human', id: 'local-owner', source: 'desktop' } }), false, 'role deny remains effective after removing legacy denial');
    assert.ok(revokes.some(pair => pair.characterId === 'aiko' && pair.conversationId === conv.id));
  });
}

test('unknown conversation cannot have its orphaned legacy pair adopted', async t => {
  const { book, version, migrate, rejected } = await fixture(t);
  migrate([{ characterId: 'aiko', conversationId: 'missing-conversation' }]);
  rejected({ characterId: 'aiko', conversationId: 'missing-conversation', expectedVersion: version() }, 'CONVERSATION_NOT_FOUND');
});

test('existing role outside the conversation cannot adopt a legacy pair', async t => {
  const { book, version, migrate, rejected } = await fixture(t);
  const second = book.createCharacter({ name: 'Nonmember fixture role' });
  migrate([{ characterId: second.id, conversationId: 'welcome' }]);
  rejected({ characterId: second.id, conversationId: 'welcome', expectedVersion: version() }, 'TARGET_DENIED');
});

test('unknown role cannot adopt an orphaned legacy pair', async t => {
  const { version, migrate, rejected } = await fixture(t);
  migrate([{ characterId: 'missing-role', conversationId: 'welcome' }]);
  rejected({ characterId: 'missing-role', conversationId: 'welcome', expectedVersion: version() }, 'CHARACTER_NOT_FOUND');
});

test('malformed conversation kind cannot have its legacy denial removed', async t => {
  const { dataDir, version, migrate, rejected } = await fixture(t);
  migrate([{ characterId: 'aiko', conversationId: 'welcome' }]);
  // Corrupt only this isolated fixture DB to exercise historical invalid data.
  const db = new DatabaseSync(path.join(dataDir, 'book.sqlite'));
  try {
    const row = db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id='welcome'").get();
    const payload = { ...JSON.parse(row.payload), kind: 'invalid-kind' };
    db.prepare("UPDATE entities SET payload=? WHERE kind='conversation' AND id='welcome'").run(JSON.stringify(payload));
  } finally { db.close(); }
  rejected({ characterId: 'aiko', conversationId: 'welcome', expectedVersion: version() }, 'PERMISSION_INVALID');
});

test('a removed legacy pair is rejected rather than reported as a successful adoption', async t => {
  const { adopt, version, migrate, rejected } = await fixture(t);
  migrate([{ characterId: 'aiko', conversationId: 'welcome' }]);
  adopt('aiko', 'welcome');
  rejected({ characterId: 'aiko', conversationId: 'welcome', expectedVersion: version() }, 'PERMISSION_INVALID');
});

test('stale adoption version rejects before any legacy pair removal', async t => {
  const { version, migrate, rejected } = await fixture(t);
  migrate([{ characterId: 'aiko', conversationId: 'welcome' }]);
  rejected({ characterId: 'aiko', conversationId: 'welcome', expectedVersion: version() - 1 }, 'VERSION_CONFLICT');
});

test('adoption accepts null-prototype data and rejects malformed or accessor inputs without evaluating them', async t => {
  const { adopt, version, migrate, rejected, book } = await fixture(t);
  migrate([{ characterId: 'aiko', conversationId: 'welcome' }]);
  const good = { characterId: 'aiko', conversationId: 'welcome', expectedVersion: version() };
  for (const input of [null, [], 'welcome', {}, { ...good, extra: true }, { ...good, expectedVersion: '1' }, { ...good, expectedVersion: -1 }, { ...good, expectedVersion: 1.5 }, { ...good, characterId: '' }, { ...good, conversationId: 'bad\nidentifier' }, { ...good, characterId: 'constructor' }, Object.assign(Object.create({ inherited: true }), good), { ...good, [Symbol('extra')]: true }]) rejected(input, 'PERMISSION_INVALID');
  let getterCalls = 0;
  const accessor = { ...good }; Object.defineProperty(accessor, 'conversationId', { enumerable: true, get() { getterCalls++; return 'welcome'; } });
  rejected(accessor, 'PERMISSION_INVALID'); assert.equal(getterCalls, 0);
  const accepted = book.adoptScreenPolicy(Object.assign(Object.create(null), good));
  assert.deepEqual(accepted.legacyScreenDenials, []);
});
