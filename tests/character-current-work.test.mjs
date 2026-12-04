import test from 'node:test'
import assert from 'node:assert/strict'
import {characterCurrentWork,characterWorkReceipts,executionElapsed} from '../src/ui/character-work.ts'

test('current and historical work use async image and delegated receipts exclusively',()=>{
  const base={characterId:'a',conversationId:'c',phase:'running',revision:1,acceptedAt:'1',updatedAt:'1'}
  const kinds=['image_tool','delegated','image_edit','progress','tone','image_search','future']
  const receipts=kinds.map(kind=>({...base,uid:kind,kind}))
  const snapshot={taskReceipts:[...receipts,{...receipts[2],revision:2,phase:'delivered'},
    {...receipts[1],revision:2,title:'分析书稿',latestMessage:'正在核对第二章'}],
    activity:[{runId:'r',characterId:'a'}],background:{tasks:[{id:'w',type:'tone',characterId:'a',status:'running'}]}}
  const current=characterCurrentWork(snapshot,'a')
  assert.deepEqual(current.map(row=>row.label),['分析书稿','异步生图'])
  assert.equal(current[0].receipt.latestMessage,'正在核对第二章')
  assert.deepEqual(characterWorkReceipts(snapshot.taskReceipts,'a').map(row=>row.kind),['delegated','image_edit','image_tool'])
  assert.deepEqual(characterCurrentWork(snapshot,'b'),[])
  assert.deepEqual(characterCurrentWork({},'a'),[])
})
test('simultaneous tasks with the same title distinguish their source',()=>{
  const snapshot={
    conversations:[{id:'c',channel:'desktop',title:'角色主私聊'},{id:'d',channel:'desktop',title:'小组讨论'}],
    taskReceipts:['a','b','d'].map(uid=>({uid,conversationId:uid==='d'?'d':'c',kind:'image_edit',title:'修改封面',phase:'running',revision:1,characterId:'a',acceptedAt:'1',updatedAt:'1'})),
  }
  assert.deepEqual(characterCurrentWork(snapshot,'a').map(task=>task.label),['修改封面 · 角色主私聊 #a','修改封面 · 角色主私聊 #b','修改封面 · 小组讨论'])
})
test('elapsed time uses execution timestamps, stops for delivery, and tolerates legacy records',()=>{
  const task={execution:'running',startedAt:'2026-11-25T01:00:00Z'}
  const now=Date.parse('2026-11-25T03:05:04Z')
  assert.equal(executionElapsed(task,now),'02:05:04')
  assert.equal(executionElapsed({...task,execution:'completed',finishedAt:'2026-11-25T01:00:15Z'},now),'00:00:15')
  for(const partial of [{},{execution:'queued'},{...task,execution:'completed'},{startedAt:'bad'}])assert.equal(executionElapsed(partial,now),'—')
})
