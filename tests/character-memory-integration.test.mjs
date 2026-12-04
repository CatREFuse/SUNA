import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBookService } from '../src/core/book-service.mjs';
import { createMemoryStore } from '../src/core/memory-store.mjs';

test('book exposes scoped memory/dream browsing, validates roles and rejects reads after closing', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'suna-memory-integration-'));
  let book;
  const workerClient = { request() { throw new Error('浏览不能调用模型'); } };
  const runtime = { runWorker() { throw new Error('不能回退 DSH worker'); }, run() { throw new Error('浏览不能调用模型'); } };
  try {
    book = createBookService({ dataDir, runtime, workerClient });
    assert.deepEqual(book.validateCharacter('aiko'), { id: 'aiko' });
    assert.equal(book.getCharacterMemories({ characterId: 'aiko' }).total, 0);
    assert.equal(book.getCharacterMemories({ characterId: 'aiko', source: 'long' }).relationsAvailable, true);
    assert.equal(book.getCharacterDreams({ characterId: 'aiko' }).total, 0);
    for (const read of [() => book.validateCharacter('missing'), () => book.getCharacterMemories({ characterId: 'missing' }), () => book.getCharacterDreams({ characterId: 'missing' })]) assert.throws(read, { code: 'CHARACTER_NOT_FOUND' });
    const closing = book.close();
    assert.throws(() => book.getCharacterMemories({ characterId: 'aiko' }), { code: 'CLOSED' });
    await closing;
    for (const read of [() => book.validateCharacter('aiko'), () => book.getCharacterMemories({ characterId: 'aiko' }), () => book.getCharacterDreams({ characterId: 'aiko' })]) assert.throws(read, { code: 'CLOSED' });
  } finally {
    await book?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('book reads its persisted memory-store tables and dream entities without mixing roles or other books', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'suna-memory-persistence-'));
  const dataDir = path.join(root, 'primary');
  let book, other;
  try {
    book = createBookService({ dataDir });
    const second = book.createCharacter({ name: '另一个角色' });
    await book.close();
    const db = new DatabaseSync(path.join(dataDir, 'book.sqlite'));
    let stored;
    try {
      const store = createMemoryStore({ db, clock: () => '2026-10-30T04:00:00Z' });
      stored = store.apply('aiko', { memories: [
        { id: 'one', desc: '海边约定', evidence: [{ source_message: 'm', quote: '海边' }] },
        { id: 'two', desc: '同一天的咖啡', evidence: [] },
      ], relations: [{ memory_id: 'one', related_id: 'two', desc: '同一天' }] }, { sourceMessages: [{ id: 'm', text: '一起去海边' }] });
      store.apply(second.id, { memories: [{ id: 'private', desc: '海边秘密', evidence: [] }], relations: [] });
      const put = (kind, id, value) => db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,1,?)').run(kind, id, JSON.stringify({ id, ...value }));
      put('memory', 'working-one', { characterId: 'aiko', desc: '工作记忆正文', createdAt: '2026-10-30' });
      put('memory', 'working-private', { characterId: second.id, desc: '另一个角色私密记忆' });
      put('dream', 'job:dream:content', { characterId: 'aiko', content: '梦见大海', fiction: true, createdAt: '2026-10-30' });
      put('dream', 'dream-private', { characterId: second.id, content: '另一个角色私密梦境' });
      put('worker-task', 'job', { type: 'dream_cycle', args: { characterId: 'aiko', input: 'private' }, status: 'completed', createdAt: '2026-10-30', steps: [] });
    } finally { db.close(); }
    book = createBookService({ dataDir });
    const long = book.getCharacterMemories({ characterId: 'aiko', source: 'long' });
    assert.equal(long.total, 2);
    assert.equal(long.relationsAvailable, true);
    const memory = long.items.find(item => item.id === stored.identities.one);
    assert.deepEqual(memory.evidence, [{ source_message: 'm', quote: '海边' }]);
    assert.deepEqual(memory.related, [{ id: stored.identities.two, relation: '同一天' }]);
    assert.equal(book.getCharacterMemories({ characterId: 'aiko' }).items[0].desc, '工作记忆正文');
    const dreams = book.getCharacterDreams({ characterId: 'aiko' });
    assert.equal(dreams.total, 1);
    assert.equal(dreams.items[0].taskId, 'job');
    assert.equal(dreams.items[0].content, '梦见大海');
    assert.equal(JSON.stringify(dreams).includes('private'), false);
    assert.equal(book.getCharacterMemories({ characterId: second.id, source: 'long' }).total, 1);
    other = createBookService({ dataDir: path.join(root, 'separate') });
    assert.equal(other.getCharacterMemories({ characterId: 'aiko', source: 'long' }).total, 0);
    assert.equal(other.getCharacterDreams({ characterId: 'aiko' }).total, 0);
    await book.close();
    book = createBookService({ dataDir });
    assert.equal(book.getCharacterMemories({ characterId: 'aiko', source: 'long' }).total, 2);
  } finally {
    await book?.close();
    await other?.close();
    await rm(root, { recursive: true, force: true });
  }
});
