import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createGroupDecisionWindowReader, selectGroupDecisionWindow } from '../src/core/group-decision-window.mjs';

const schema = 'CREATE TABLE messages(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,sequence INTEGER NOT NULL,payload TEXT NOT NULL,UNIQUE(conversation_id,sequence))';
const message = (sequence, patch={}) => ({ id:'m'+sequence, conversationId:'g', sequence, sender:{type:'human'}, ...patch });
const put = (db, row, payload=row) => db.prepare('INSERT INTO messages VALUES(?,?,?,?)').run(row.id,row.conversationId,row.sequence,JSON.stringify(payload));
function compare(db, read, anchorIds, upperSequence) {
  const options = { conversationId:'g', anchorIds, upperSequence };
  const result = fn => { try { return fn(); } catch (error) { assert.equal(error.code,'GROUP_DECISION_INPUT'); return {code:error.code}; } };
  const expected = result(() => selectGroupDecisionWindow(db.prepare('SELECT payload FROM messages WHERE conversation_id=? AND sequence<=? ORDER BY sequence').all('g',upperSequence).map(r=>JSON.parse(r.payload)),options));
  assert.deepEqual(result(()=>read(options)),expected);
  return expected;
}

test('indexed windows match the public selector across sparse history, long tails, legacy field types and foreign or future anchors',t=>{
  const db = new DatabaseSync(':memory:'); t.after(()=>db.close()); db.exec(schema);
  for(let i=1;i<=400;i++)put(db,message(i,i%4===0?{source:{internal:true}}:{}));
  for(let i=401;i<=2400;i++)put(db,message(i,{source:{type:'ttm'}}));
  const variants=[{}, {source:{internal:1}}, {source:{internal:'true'}}, {source:{internal:true}}, {status:['failed']}, {status:'failed'}, {status:null}, {source:'old'}, {source:{type:'system'}}, {source:{type:['ttm']}}, {sender:{type:'system'}}, {sender:{type:'character'}}];
  for(let i=2401;i<=2600;i++)put(db,message(i,variants[(i-2401)%variants.length]));
  put(db,message(10,{id:'foreign',conversationId:'other'}));
  const read=createGroupDecisionWindowReader(db);
  const window=compare(db,read,['m2401','m2402'],2402);
  assert.equal(window.messages.length,18);
  assert.equal(window.messages.at(-2).id,'m2401');
  assert.ok(compare(db,read,['m2401','m5','m5'],2599).messages.length>300);
  for(const anchors of [['m1'],['m2401'],['foreign'],['absent'],['m2600'],['m2404'],['m2401','m2404'],['m2423']])compare(db,read,anchors,2599);
  // Index membership changes immediately when a message is made internal.
  db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(message(2401,{source:{internal:true}})),'m2401');
  assert.equal(compare(db,read,['m2401'],2402).code,'GROUP_DECISION_INPUT');
});

test('pre-index archives preserve payload identity and sequence, duplicates outside the slice and malformed records within the cutoff',t=>{
  const db = new DatabaseSync(':memory:'); t.after(()=>db.close()); db.exec(schema);
  for(let i=1;i<=100;i++)put(db,message(i));
  const patch=(i,payload)=>db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(payload),'m'+i);
  patch(1,message(1,{id:'old-id',sequence:2}));
  patch(2,message(2,{sequence:1}));
  patch(3,message(3,{sequence:'3'}));
  patch(4,message(4,{conversationId:'another'}));
  patch(5,message(5,{id:5}));
  const read=createGroupDecisionWindowReader(db);
  compare(db,read,['old-id','m80'],90); compare(db,read,['m1'],90);
  patch(1,message(1,{id:'m16'})); // duplicate outside the 16 preceding anchor m80
  assert.equal(compare(db,read,['m80'],90).code,'GROUP_DECISION_INPUT');
  patch(1,message(1,{sequence:16}));
  assert.equal(compare(db,read,['m80'],90).code,'GROUP_DECISION_INPUT');
  patch(1,message(1));
  db.prepare('UPDATE messages SET payload=? WHERE id=?').run('invalid json','m97');
  compare(db,read,['m80'],90);
  assert.throws(()=>read({conversationId:'g',anchorIds:['m90'],upperSequence:100}),SyntaxError);
});

test('concurrent edits from another SQLite connection cannot split a window across two snapshots',t=>{
  const directory=mkdtempSync(path.join(tmpdir(),'suna-decision-snapshot-')),file=path.join(directory,'book.sqlite');
  const db=new DatabaseSync(file), writer=new DatabaseSync(file);
  t.after(()=>{db.close();writer.close();rmSync(directory,{recursive:true,force:true});});
  db.exec('PRAGMA journal_mode=WAL');db.exec(schema);
  for(let i=1;i<=40;i++)put(db,message(i,{text:'old'}));
  let written=false;
  const read=createGroupDecisionWindowReader({
    exec:sql=>db.exec(sql),
    prepare(sql){
      const stmt=db.prepare(sql);
      if(!sql.includes('ORDER BY sequence DESC LIMIT'))return stmt;
      return {all(...args){
        const rows=stmt.all(...args);
        if(!written){
          writer.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(message(39,{source:{internal:true}})),'m39');
          put(writer,message(41,{text:'late'}));written=true;
        }
        return rows;
      }};
    },
  });
  const options={conversationId:'g',anchorIds:['m35'],upperSequence:40};
  assert.ok(read(options).messages.some(m=>m.id==='m39'&&m.text==='old'));
  assert.ok(written);
  assert.ok(read(options).messages.every(m=>m.id!=='m39'&&m.id!=='m41'));
});
