import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createMemoryStore } from '../src/core/memory-store.mjs';

test('BM25 recalls Chinese terms with complete old-to-new coverage and bidirectional relations, preserving raw scores', () => {
  const db = new DatabaseSync(':memory:'); let time = '2026-10-27T00:00:00Z';
  const store = createMemoryStore({ db, clock: () => time });
  const apply = (characterId, result, sources = []) => { db.exec('BEGIN'); try { const value = store.apply(characterId, result, { sourceMessages: sources }); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const first = apply('aiko', { memories: [{ id: 'old', desc: '[impression_score: 9] 我和主人约定周末去海边', covered: null, evidence: [{ source_message: 'message', quote: '去海边' }] }, { id: 'coffee', desc: '我喜欢咖啡', covered: null, evidence: [] }], relations: [{ memory_id: 'old', related_id: 'coffee', desc: '同一次出游安排' }] }, [{ id: 'message', text: '周末一起去海边' }]);
  time = '2026-10-29T00:00:00Z';
  const latest = apply('aiko', { memories: [{ id: 'new', desc: '[impression_score: 9] 出游已经取消，原约定不再有效', covered: first.identities.old, evidence: [] }], relations: [] });
  const result = store.recall({ characterId: 'aiko', query: '海边' });
  const old = result.memories.find(memory => memory.id === first.identities.old), newest = result.memories.find(memory => memory.id === latest.identities.new), related = result.memories.find(memory => memory.id === first.identities.coffee);
  assert.equal(result.memories[0].id, old.id); assert.ok(newest.types.includes('latest')); assert.ok(old.types.includes('direct')); assert.equal(old.desc, '[impression_score: 9] 我和主人约定周末去海边');
  assert.equal(related.level, 1); assert.equal('evidence' in related, false); assert.ok(old.related.some(edge => edge.id === related.id)); assert.ok(related.related.some(edge => edge.id === old.id));
  assert.deepEqual(store.recall({ characterId: 'other', query: '海边' }), { memories: [], truncated: false });
  const dated = store.recall({ characterId: 'aiko', query: '海边', date: ['2026-10-27T00:00:00Z', '2026-10-27T23:59:59Z'] }); assert.ok(dated.memories.some(memory => memory.id === newest.id));
  const before = store.list('aiko').length;
  assert.throws(() => apply('aiko', { memories: [{ id: 'bad', desc: '假证据', covered: null, evidence: [{ source_message: 'missing', quote: 'not real' }] }], relations: [] }), { code: 'INVALID_MEMORY_EVIDENCE' }); assert.equal(store.list('aiko').length, before);
  assert.throws(() => apply('other', { memories: [{ id: 'wrong-owner', desc: '越界', covered: old.id, evidence: [] }], relations: [] }), { code: 'INVALID_MEMORY_REFERENCE' });
  assert.throws(() => apply('aiko', { memories: [{ id: 'a', desc: 'A', covered: 'b', evidence: [] }, { id: 'b', desc: 'B', covered: 'a', evidence: [] }], relations: [] }), { code: 'INVALID_MEMORY_REFERENCE' }); assert.equal(store.list('aiko').length, before);
  db.close();
});

test('recall truncates historical bodies at 128 revisions but still returns the true latest version',()=>{
  const db=new DatabaseSync(':memory:'),store=createMemoryStore({db,clock:()=> '2026-10-29T00:00:00Z'});
  let prior;
  db.exec('BEGIN');
  for(let index=0;index<135;index++){const result=store.apply('aiko',{memories:[{id:`temp${index}`,desc:index===0?'独特检索词：石榴约定':`第${index}次订正`,covered:prior??null,evidence:[]}],relations:[]});prior=result.memories[0].id;}
  db.exec('COMMIT');
  const recalled=store.recall({characterId:'aiko',query:'石榴约定'});
  assert.equal(recalled.truncated,true);assert.equal(recalled.memories.at(-1).id,prior);
  assert.ok(recalled.memories.at(-1).types.includes('latest'));assert.equal(recalled.memories.at(-1).level,0);
  assert.equal(recalled.memories.filter(memory=>memory.types.includes('newer')&&!memory.types.includes('latest')).length,128);
  assert.equal(recalled.memories.some(memory=>memory.desc==='第130次订正'),false);
  db.close();
});
