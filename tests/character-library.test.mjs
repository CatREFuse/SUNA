import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, symlink, readdir, mkdir, rename, link } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createCharacterLibrary, CHARACTER_LIBRARY_LIMITS } from '../src/core/character-library.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD5Ip3+AAAADElEQVQIHWP4z8AAAAMBAQBb2/lEAAAAAElFTkSuQmCC';
const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-library-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const validateCharacter = id => ['alice', 'bob'].includes(id);
  return { dataDir, validateCharacter, library: await createCharacterLibrary({ dataDir, validateCharacter }) };
}
const folderFor = (dataDir, id) => path.join(dataDir, 'character-library', createHash('sha256').update(id).digest('hex'));
const code = value => error => { assert.equal(error.code, value); assert.ok(error.status >= 400); return true; };

test('empty lists are real; documents persist, search full body, and remain scoped', async t => {
  const { dataDir, validateCharacter, library } = await fixture(t);
  assert.deepEqual(await library.listDocuments({ characterId: 'alice' }), { items: [], total: 0, offset: 0, limit: 20 });
  const content = `# Plain markdown\n${'正文 '.repeat(100)}unique-body-term\n<script>alert('stored verbatim')</script>`;
  const row = await library.addDocument({ characterId: 'alice', title: 'first.md', content });
  assert.equal(row.characterId, 'alice'); assert.equal(row.size, Buffer.byteLength(content));
  assert.ok(!('content' in row)); assert.equal(row.excerpt.length, 240);
  assert.equal((await library.getDocument({ characterId: 'alice', id: row.id })).content, content);
  const reopened = await createCharacterLibrary({ dataDir, validateCharacter });
  assert.equal((await reopened.listDocuments({ characterId: 'alice', query: 'UNIQUE-BODY-TERM' })).total, 1);
  assert.equal((await reopened.listDocuments({ characterId: 'bob', query: 'unique-body-term' })).total, 0);
  await assert.rejects(reopened.getDocument({ characterId: 'bob', id: row.id }), code('LIBRARY_NOT_FOUND'));
  assert.equal((await reopened.listDocuments({ characterId: 'alice', query: 'absent' })).total, 0);
});

test('PNG/GIF uploads resolve to stored actual bytes and never cross roles', async t => {
  const { dataDir, validateCharacter, library } = await fixture(t);
  assert.equal((await library.listEmojis({ characterId: 'alice' })).total, 0);
  const row = await library.addEmoji({ characterId: 'alice', name: 'hello', description: 'wave', data: png, mime: 'image/png' });
  await library.addEmoji({ characterId: 'alice', name: 'motion', data: gif, mime: 'image/gif' });
  const reopened = await createCharacterLibrary({ dataDir, validateCharacter });
  const result = await reopened.resolveEmoji({ characterId: 'alice', id: row.id });
  assert.equal(result.mime, 'image/png');
  assert.deepEqual(await readFile(result.filename), Buffer.from(png, 'base64'));
  assert.equal((await reopened.listEmojis({ characterId: 'alice', query: 'WAVE' })).total, 1);
  assert.equal((await reopened.listEmojis({ characterId: 'bob' })).total, 0);
  await assert.rejects(reopened.resolveEmoji({ characterId: 'bob', id: row.id }), code('LIBRARY_NOT_FOUND'));
});

test('same-process concurrent writes across service instances do not lose metadata', async t => {
  const { dataDir, validateCharacter, library } = await fixture(t);
  const second = await createCharacterLibrary({ dataDir, validateCharacter });
  await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? library : second).addDocument({ characterId: i % 3 ? 'alice' : 'bob', title: `doc ${i}`, content: `body ${i}` })));
  await Promise.all(Array.from({ length: 10 }, (_, i) => second.addEmoji({ characterId: 'alice', name: `image ${i}`, data: png, mime: 'image/png' })));
  assert.equal((await library.listDocuments({ characterId: 'alice' })).total, 20);
  assert.equal((await second.listDocuments({ characterId: 'bob' })).total, 10);
  assert.equal((await library.listEmojis({ characterId: 'alice' })).total, 10);
  const slice = await library.listDocuments({ characterId: 'alice', offset: 3, limit: 4 });
  assert.equal(slice.items.length, 4); assert.equal(slice.total, 20);
  assert.equal((await library.listDocuments({ characterId: 'alice', offset: 200 })).items.length, 0);
  assert.ok((await readdir(folderFor(dataDir, 'alice'))).every(name => !name.endsWith('.tmp')));
});

test('unknown roles and traversal are rejected before accessing resources', async t => {
  const { dataDir, library } = await fixture(t);
  for (const characterId of ['unknown', '../bob', '/tmp', '', null, 'alice/bob']) {
    await assert.rejects(library.listDocuments({ characterId }), code('CHARACTER_NOT_FOUND'));
    await assert.rejects(library.listEmojis({ characterId }), code('CHARACTER_NOT_FOUND'));
  }
  for (const id of ['../../index.json', '', 'not-a-uuid']) {
    await assert.rejects(library.getDocument({ characterId: 'alice', id }), code('LIBRARY_NOT_FOUND'));
    await assert.rejects(library.resolveEmoji({ characterId: 'alice', id }), code('LIBRARY_NOT_FOUND'));
  }
  const throwing = await createCharacterLibrary({ dataDir, validateCharacter() { throw new Error('/private/secret'); } });
  await assert.rejects(throwing.listDocuments({ characterId: 'alice' }), error => error.code === 'CHARACTER_NOT_FOUND' && !error.message.includes('secret'));
  const voidValidator = await createCharacterLibrary({ dataDir, validateCharacter() {} });
  assert.equal((await voidValidator.listDocuments({ characterId: 'alice' })).total, 0);
});

test('pagination and search validation reject bad types and unbounded requests', async t => {
  const { library } = await fixture(t);
  for (const options of [{ offset: -1 }, { offset: '0' }, { offset: 0.5 }, { limit: 0 }, { limit: 101 }, { limit: '5' }]) {
    await assert.rejects(library.listEmojis({ characterId: 'alice', ...options }), code('LIBRARY_INVALID_PAGINATION'));
    await assert.rejects(library.listDocuments({ characterId: 'alice', ...options }), code('LIBRARY_INVALID_PAGINATION'));
  }
  for (const query of [null, [], 'a'.repeat(501)]) await assert.rejects(library.listDocuments({ characterId: 'alice', query }), code('LIBRARY_INVALID_INPUT'));
});

test('unsupported, malformed, truncated and oversized images leave empty storage', async t => {
  const { library } = await fixture(t);
  const inputs = [
    { mime: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
    { mime: 'image/jpeg', data: png }, { mime: 'image/png', data: 'not base64' },
    { mime: 'image/png', data: png.slice(0, 32) }, { mime: 'image/png', data: 'data:image/png;base64,' + png },
    { mime: 'image/gif', data: Buffer.from('GIF89a').toString('base64') },
    { mime: 'image/jpeg', data: Buffer.from([255,216,255,217]).toString('base64') },
  ];
  for (const input of inputs) await assert.rejects(library.addEmoji({ characterId: 'alice', name: 'bad', ...input }), code('LIBRARY_INVALID_IMAGE'));
  await assert.rejects(library.addEmoji({ characterId: 'alice', name: 'large', mime: 'image/png', data: Buffer.alloc(CHARACTER_LIBRARY_LIMITS.imageBytes + 1).toString('base64') }), code('LIBRARY_TOO_LARGE'));
  assert.equal((await library.listEmojis({ characterId: 'alice' })).total, 0);
});

test('documents accept text only and enforce byte/character boundaries without execution', async t => {
  const { library } = await fixture(t);
  for (const content of [null, {}, '', '\0binary', 'a\x01b']) await assert.rejects(library.addDocument({ characterId: 'alice', title: 'file', content }), code('LIBRARY_INVALID_INPUT'));
  await assert.rejects(library.addDocument({ characterId: 'alice', title: 'large', content: 'x'.repeat(CHARACTER_LIBRARY_LIMITS.documentCharacters + 1) }), code('LIBRARY_TOO_LARGE'));
  const row = await library.addDocument({ characterId: 'alice', title: '../../arbitrary.txt', content: '{"__proto__":{"x":true}}' });
  assert.equal((await library.getDocument({ characterId: 'alice', id: row.id })).content, '{"__proto__":{"x":true}}');
  assert.equal({}.x, undefined);
});

test('root and character-directory symlinks cannot escape the owned storage', async t => {
  const { dataDir, validateCharacter, library } = await fixture(t);
  const outside = path.join(dataDir, 'outside'); await mkdir(outside);
  const role = folderFor(dataDir, 'alice'); await symlink(outside, role, 'dir');
  await assert.rejects(library.addDocument({ characterId: 'alice', title: 'x', content: 'secret' }), code('LIBRARY_UNSAFE_PATH'));
  assert.deepEqual(await readdir(outside), []);
  await rm(path.join(dataDir, 'character-library'), { recursive: true });
  await symlink(outside, path.join(dataDir, 'character-library'), 'dir');
  await assert.rejects(createCharacterLibrary({ dataDir, validateCharacter }), code('LIBRARY_UNSAFE_PATH'));
  await assert.rejects(library.listEmojis({ characterId: 'bob' }), code('LIBRARY_UNSAFE_PATH'));
});

test('symlinked index, document and image files are rejected without exposing contents', async t => {
  const { dataDir, library } = await fixture(t);
  const outside = path.join(dataDir, 'private.txt'); await writeFile(outside, 'secret-outside');
  const doc = await library.addDocument({ characterId: 'alice', title: 'one', content: 'one' });
  const folder = folderFor(dataDir, 'alice');
  await rm(path.join(folder, `${doc.id}.txt`)); await symlink(outside, path.join(folder, `${doc.id}.txt`));
  await assert.rejects(library.getDocument({ characterId: 'alice', id: doc.id }), code('LIBRARY_UNSAFE_PATH'));
  await assert.rejects(library.listDocuments({ characterId: 'alice', query: 'secret' }), code('LIBRARY_UNSAFE_PATH'));
  const image = await library.addEmoji({ characterId: 'alice', name: 'one', data: png, mime: 'image/png' });
  await rm(path.join(folder, `${image.id}.png`)); await symlink(outside, path.join(folder, `${image.id}.png`));
  await assert.rejects(library.resolveEmoji({ characterId: 'alice', id: image.id }), code('LIBRARY_UNSAFE_PATH'));
  await rm(path.join(folder, 'index.json')); await symlink(outside, path.join(folder, 'index.json'));
  await assert.rejects(library.listEmojis({ characterId: 'alice' }), code('LIBRARY_UNSAFE_PATH'));
  await assert.rejects(library.addDocument({ characterId: 'alice', title: 'two', content: 'two' }), code('LIBRARY_UNSAFE_PATH'));
  assert.equal(await readFile(outside, 'utf8'), 'secret-outside');
});

test('corrupt indexes and metadata traversal are storage errors with no path leakage', async t => {
  const { dataDir, library } = await fixture(t);
  await library.listDocuments({ characterId: 'alice' });
  const file = path.join(folderFor(dataDir, 'alice'), 'index.json');
  for (const payload of ['bad json', JSON.stringify({ version: 1, characterId: 'bob', emojis: [], documents: [] }), JSON.stringify({ version: 1, characterId: 'alice', emojis: [], documents: [{ id: '../../secret', title: 'unsafe', characterId: 'alice', excerpt: '', size: 1, createdAt: '' }] })]) {
    await writeFile(file, payload);
    await assert.rejects(library.listDocuments({ characterId: 'alice' }), error => error.code === 'LIBRARY_STORAGE_ERROR' && !error.message.includes(dataDir));
  }
});


test('real JPEG and WebP images satisfy format checks while truncated structures fail', async t => {
  const { library } = await fixture(t);
  const images = [
    ['image/jpeg', '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+L6KKK/lM/38P//Z'],
    ['image/webp', 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'],
  ];
  for (const [mime, data] of images) {
    const row = await library.addEmoji({ characterId: 'alice', name: mime, data, mime });
    assert.equal((await library.resolveEmoji({ characterId: 'alice', id: row.id })).mime, mime);
    const truncated = Buffer.from(data, 'base64').subarray(0, 20).toString('base64');
    await assert.rejects(library.addEmoji({ characterId: 'alice', name: 'truncated', data: truncated, mime }), code('LIBRARY_INVALID_IMAGE'));
  }
});

test('ancestor replacement symlinks and hard-linked content cannot escape scope', async t => {
  const { dataDir, library } = await fixture(t);
  const doc = await library.addDocument({ characterId: 'alice', title: 'file', content: 'one' });
  const filename = path.join(folderFor(dataDir, 'alice'), `${doc.id}.txt`);
  await link(filename, path.join(dataDir, 'hard-link.txt'));
  await assert.rejects(library.getDocument({ characterId: 'alice', id: doc.id }), code('LIBRARY_UNSAFE_PATH'));
  const base = await mkdtemp(path.join(os.tmpdir(), 'suna-library-ancestor-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const owned = path.join(base, 'owned'), outside = path.join(base, 'outside');
  const second = await createCharacterLibrary({ dataDir: owned, validateCharacter: () => true });
  await rename(owned, path.join(base, 'original'));
  await mkdir(outside); await symlink(outside, owned, 'dir');
  await assert.rejects(second.listDocuments({ characterId: 'alice' }), code('LIBRARY_UNSAFE_PATH'));
  assert.deepEqual(await readdir(outside), []);
});
