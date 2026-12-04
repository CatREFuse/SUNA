import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryStore } from '../src/core/memory-store.mjs';
import { createCharacterMemoryView } from '../src/core/character-memory-view.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'suna-memory-view-'));
  const path = join(directory, 'book.sqlite');
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const memoryStore = createMemoryStore({ db });
  const people = { a: { workSummary: '已有工作摘要' }, b: { workSummary: '' } };
  const entities = { memory: [], dream: [], 'worker-task': [] };
  const character = id => { if (!people[id]) throw Object.assign(new Error('角色不存在'), { code: 'CHARACTER_NOT_FOUND' }); return people[id]; };
  const view = createCharacterMemoryView({ character, list: kind => entities[kind], memoryStore });
  return { view, entities, memoryStore, db, path, character };
}

test('working memories are isolated, searchable, bounded, detached and deterministic', t => {
  const { view, entities } = fixture(t);
  entities.memory.push(
    { id: 'second', characterId: 'a', desc: '去海边', createdAt: '2026-10-30', sourceMessageIds: ['m'], input: 'private' },
    { id: 'first', characterId: 'a', desc: '咖啡', createdAt: '2026-10-30' },
    { id: 'secret', characterId: 'b', desc: '去海边', createdAt: '2026-10-31' },
  );
  const result = view.get({ characterId: 'a', limit: '1' });
  assert.equal(result.workSummary, '已有工作摘要');
  assert.deepEqual(result.items.map(item => item.id), ['first']);
  assert.equal(result.total, 2);
  assert.equal(view.get({ characterId: 'a', offset: 1, limit: 1 }).items[0].id, 'second');
  assert.equal(view.get({ characterId: 'a', query: '海边' }).total, 1);
  assert.equal(view.get({ characterId: 'a', query: '不存在' }).total, 0);
  const entry = view.get({ characterId: 'a', query: '海边' }).items[0];
  entry.sourceMessageIds.push('changed');
  assert.deepEqual(entities.memory[0].sourceMessageIds, ['m']);
  assert.equal('input' in entry, false);
  assert.equal(view.get({ characterId: 'b' }).workSummary, '');
});

test('long memory reads persisted evidence and coverage without inventing unavailable relations', t => {
  const { view, memoryStore, path } = fixture(t);
  const old = memoryStore.apply('a', { memories: [{ id: 'old', desc: '海边约定', evidence: [{ source_message: 'm', quote: '海边' }] }], relations: [] }, { sourceMessages: [{ id: 'm', text: '一起去海边' }] }).memories[0];
  const next = memoryStore.apply('a', { memories: [{ id: 'new', desc: '海边取消', covered: old.id, evidence: [] }], relations: [] }).memories[0];
  memoryStore.apply('b', { memories: [{ id: 'other', desc: '海边秘密', evidence: [] }], relations: [] });
  const result = view.get({ characterId: 'a', source: 'long' });
  assert.equal(result.total, 2);
  assert.equal(result.relationsAvailable, false);
  assert.equal('related' in result.items[0], false);
  assert.deepEqual(result.items.find(item => item.id === old.id).coveredBy, [next.id]);
  assert.equal(result.items.find(item => item.id === next.id).covered, old.id);
  assert.deepEqual(view.get({ characterId: 'a', source: 'long', query: '海边' }).items.find(item => item.id === old.id).evidence, [{ source_message: 'm', quote: '海边' }]);
  const reopened = new DatabaseSync(path);
  try { assert.equal(createMemoryStore({ db: reopened }).list('a').length, 2); } finally { reopened.close(); }
});

test('optional relation projection excludes foreign endpoints', t => {
  const { character, entities, memoryStore } = fixture(t);
  const { memories } = memoryStore.apply('a', { memories: [{ id: 'one', desc: '一', evidence: [] }, { id: 'two', desc: '二', evidence: [] }], relations: [] });
  const view = createCharacterMemoryView({ character, list: kind => entities[kind], memoryStore, relations: () => [
    { memory_id: memories[0].id, related_id: memories[1].id, desc: '相连' },
    { memory_id: memories[0].id, related_id: 'foreign', desc: '禁止泄漏' },
  ] });
  const result = view.get({ characterId: 'a', source: 'long' });
  assert.equal(result.relationsAvailable, true);
  assert.deepEqual(result.items.find(item => item.id === memories[0].id).related, [{ id: memories[1].id, relation: '相连' }]);
});

test('dreams show stored content and real task states without internal snapshots or errors', t => {
  const { view, entities } = fixture(t);
  entities.dream.push({ id: 'job:dream:content', characterId: 'a', content: '梦到大海', fiction: true, createdAt: '2026-10-30', internal: 'secret' }, { id: 'foreign:dream', characterId: 'b', content: '梦到秘密', fiction: true });
  entities['worker-task'].push(
    { id: 'job', type: 'dream_cycle', args: { characterId: 'a', input: 'secret' }, status: 'failed', error: 'token=secret', frozenSnapshot: 'secret', steps: [{ name: 'dream', status: 'completed', result: 'secret' }] },
    { id: 'waiting', type: 'dream', args: { characterId: 'a' }, status: 'queued' },
    { id: 'foreign', type: 'dream', args: { characterId: 'b' }, status: 'completed' },
    { id: 'non-dream', type: 'diary_cycle', args: { characterId: 'a' }, status: 'running' },
  );
  const result = view.dreams({ characterId: 'a' });
  assert.equal(result.total, 1);
  assert.equal(result.taskTotal, 2);
  assert.equal(result.items[0].taskId, 'job');
  assert.equal(result.items[0].status, 'failed');
  assert.equal(result.items[0].fiction, true);
  assert.equal(result.tasks.find(task => task.id === 'waiting').status, 'queued');
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal(view.dreams({ characterId: 'a', query: '大海' }).taskTotal, 1);
  assert.equal(view.dreams({ characterId: 'a', query: '无结果' }).total, 0);
  assert.deepEqual(view.dreams({ characterId: 'a', query: '无结果' }).tasks, []);
});

test('validation, true empty data and upstream errors remain distinct', t => {
  const { view, character } = fixture(t);
  assert.equal(view.get({ characterId: 'a' }).total, 0);
  assert.equal(view.dreams({ characterId: 'a' }).taskTotal, 0);
  for (const method of ['get', 'dreams']) {
    for (const options of [{}, { characterId: 'a', query: '' }, { characterId: 'a', query: '  ' }, { characterId: 'a', limit: 101 }, { characterId: 'a', offset: -1 }, { characterId: 'a', limit: 1.5 }, { characterId: 'a', offset: null }, { characterId: 'a', offset: '' }, { characterId: 'a', limit: true }, { characterId: 'a', query: {} }]) assert.throws(() => view[method](options), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => view[method]({ characterId: 'missing' }), { code: 'CHARACTER_NOT_FOUND' });
  }
  assert.throws(() => view.get({ characterId: 'a', source: 'fake' }), { code: 'INVALID_ARGUMENT' });
  const broken = createCharacterMemoryView({ character, list: () => { throw new Error('storage unavailable'); }, memoryStore: { list() { throw new Error('storage unavailable'); } } });
  assert.throws(() => broken.get({ characterId: 'a' }), /storage unavailable/);
  assert.throws(() => broken.get({ characterId: 'a', source: 'long' }), /storage unavailable/);
  assert.throws(() => broken.dreams({ characterId: 'a' }), /storage unavailable/);
});
