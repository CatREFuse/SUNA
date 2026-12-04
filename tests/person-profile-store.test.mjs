import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createPersonProfileStore} from '../src/core/person-profile-store.mjs';
function fixture(t){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());let time=0;
 const store=createPersonProfileStore({db,clock:()=>`2026-11-02T00:00:${String(time++).padStart(2,'0')}.000Z`,requireCharacter:id=>{if(!['a','b'].includes(id))throw Object.assign(new Error('missing'),{code:'CHARACTER_NOT_FOUND'})}});
 const subject={kind:'human',platform:'qq',id:'123',name:'同名用户'};
 const update=(patch={})=>store.update({characterId:'a',subject,expectedVersion:0,profile:'喜欢咖啡',addressNames:['老师','Sensei'],source:{kind:'tool',messageId:'m1',conversationId:'c1'},...patch});
 return {db,store,subject,update};
}
test('profiles are isolated by observer, subject kind, platform and stable id, never by nickname',t=>{
 const {store,subject,update}=fixture(t);const a=update().item;
 for(const patch of [{characterId:'b'},{subject:{...subject,id:'456'}},{subject:{...subject,platform:'desktop'}},{subject:{...subject,kind:'character',platform:'suna'}}])assert.notEqual(update(patch).item.id,a.id);
 assert.equal(store.list({characterId:'a'}).total,4);assert.equal(store.list({characterId:'b'}).total,1);
 assert.throws(()=>store.detail({characterId:'b',id:a.id}),{code:'PROFILE_NOT_FOUND'});
 assert.throws(()=>store.list({characterId:'missing'}),{code:'CHARACTER_NOT_FOUND'});
});
test('partial and null fields preserve content, explicit empty values clear it, address order is stable',t=>{
 const {store,subject,update}=fixture(t);const first=update({addressNames:[' 老师 ','Sensei','老师','']}).item;
 assert.deepEqual(first.addressNames,['老师','Sensei']);
 const changed=update({expectedVersion:1,profile:null,addressNames:['猫老师','老师']}).item;
 assert.equal(changed.profile,'喜欢咖啡');assert.equal(changed.version,2);
 const body=update({expectedVersion:2,profile:'使用 macOS',addressNames:null}).item;
 assert.deepEqual(body.addressNames,['猫老师','老师']);
 const cleared=update({expectedVersion:3,profile:'',addressNames:[]}).item;
 assert.equal(cleared.profile,'');assert.deepEqual(cleared.addressNames,[]);
 assert.equal(store.get({characterId:'a',subject}).version,4);
});
test('long profiles are preserved and invalid updates fail without partial writes',t=>{
 const {store,update,subject}=fixture(t);const profile='完整长期认知。'.repeat(2000);assert.equal(update({profile}).item.profile,profile);
 for(const patch of [{profile:3},{addressNames:'老师'},{addressNames:[null]},{expectedVersion:-1},{subject:{...subject,id:''}},{subject:{...subject,platform:'QQ'}}])assert.throws(()=>update({expectedVersion:1,...patch}));
 assert.equal(store.get({characterId:'a',subject}).version,1);
});
test('stale CAS cannot overwrite a newer aggregate or its source',t=>{
 const {store,subject,update}=fixture(t);update();const current=update({expectedVersion:1,profile:'更正后的认知'}).item;
 assert.throws(()=>update({expectedVersion:1,profile:'旧请求猜测'}),{code:'VERSION_CONFLICT'});
 assert.deepEqual(store.get({characterId:'a',subject}),current);
 assert.equal(store.history({characterId:'a',id:current.id}).length,2);
});
test('decision keys are durable and an old duplicate cannot roll back a later decision',t=>{
 const {store,subject,update}=fixture(t);update({sourceDecisionKey:'run1'});
 const latest=update({expectedVersion:1,profile:'后来更正',sourceDecisionKey:'run2'}).item;
 const retry=update({expectedVersion:0,profile:'过期正文',sourceDecisionKey:'run1'});
 assert.equal(retry.duplicate,true);assert.deepEqual(retry.item,latest);
 assert.equal(store.get({characterId:'a',subject}).profile,'后来更正');
 assert.equal(store.history({characterId:'a',id:latest.id}).length,2);
});
test('unchanged updates do not manufacture versions and missing fields do not create blank profiles',t=>{
 const {store,subject,update}=fixture(t);const skipped=store.update({characterId:'a',subject,expectedVersion:0});assert.equal(skipped.item,null);
 const before=update().item;const again=update({expectedVersion:1});assert.equal(again.changed,false);assert.deepEqual(again.item,before);
});
test('listing, filtering and paging retain deterministic subjects and reject invalid paging',t=>{
 const {store,subject,update}=fixture(t);update();update({subject:{...subject,id:'456'},profile:'使用Windows',addressNames:['小蓝']});update({subject:{...subject,id:'arona',kind:'character',platform:'suna'},profile:'助手'});
 assert.equal(store.list({characterId:'a',query:'咖啡'}).total,1);assert.equal(store.list({characterId:'a',query:'小蓝'}).items[0].subject.id,'456');
 assert.equal(store.list({characterId:'a',query:'QQ'}).total,2);assert.equal(store.list({characterId:'a',kind:'character'}).total,1);
 assert.equal(store.list({characterId:'a',offset:1,limit:1}).items[0].subject.id,'456');
 for(const options of [{offset:-1},{limit:101},{query:'x'.repeat(501)},{kind:'unknown'}])assert.throws(()=>store.list({characterId:'a',...options}));
});
test('legacy profiles migrate per explicit QQ identity without merging other platforms or observers',t=>{
 const {store}=fixture(t);const records=[{id:'old1',characterId:'a',data:{id:'legacy1',userId:'123',userIds:['123','456'],userName:'同名',fact:'喜欢咖啡',addressNames:['老师']}},{id:'old2',characterId:'b',data:{userId:'123',fact:'喜欢茶'}}];
 const snapshot=structuredClone(records);const result=store.migrateLegacy(records);assert.equal(result.created,3);assert.deepEqual(records,snapshot);
 assert.equal(store.list({characterId:'a'}).total,2);assert.equal(store.list({characterId:'b'}).total,1);
 assert.equal(store.get({characterId:'a',subject:{kind:'human',platform:'desktop',id:'123'}}),null);
 assert.equal(store.migrateLegacy(records).duplicates,2);assert.equal(store.list({characterId:'a'}).total,2);
});
test('legacy aggregation preserves distinct facts and ordered names; unresolved identities are not guessed',t=>{
 const {store}=fixture(t);const records=[{id:'old1',characterId:'a',data:{userId:'123',fact:'喜欢咖啡\n使用Windows',addressNames:['老师','Sensei']}},{id:'old2',characterId:'a',data:{userId:'123',value:'使用Windows\n喜欢摄影',addressNames:['Sensei','小蓝']}},{id:'loose',characterId:'a',data:{id:'user_profile_999',userName:'也叫小蓝',fact:'未知身份'}}];
 const result=store.migrateLegacy(records);assert.equal(result.merged,1);assert.equal(result.unresolved,1);
 const item=store.list({characterId:'a'}).items[0];assert.equal(item.profile,'喜欢咖啡\n使用Windows\n喜欢摄影');assert.deepEqual(item.addressNames,['老师','Sensei','小蓝']);
 assert.equal(store.get({characterId:'a',subject:{kind:'human',platform:'qq',id:'999'}}),null);
 assert.equal(store.migrateLegacy(records).duplicates,3);
});
test('a later native correction survives another legacy source record and restart-like migration',t=>{
 const {store,subject}=fixture(t);store.migrateLegacy([{id:'old1',characterId:'a',data:{userId:'123',fact:'旧档案'}}]);
 const native=store.update({characterId:'a',subject,expectedVersion:1,profile:'已更正',source:{kind:'tool',messageId:'real'}}).item;
 const report=store.migrateLegacy([{id:'old2',characterId:'a',data:{userId:'123',fact:'另一份旧档案'}}]);assert.equal(report.skippedNative,1);
 assert.deepEqual(store.get({characterId:'a',subject}),native);
});
test('native confirmation with identical content takes ownership before any later legacy import',t=>{
 for(const kind of ['manual','tool']){
  const {store,subject}=fixture(t);
  store.migrateLegacy([{id:'old1',characterId:'a',data:{userId:'123',fact:'已核对的画像',addressNames:['老师']}}]);
  const confirmed=store.update({characterId:'a',subject:{...subject,name:''},expectedVersion:1,profile:'已核对的画像',addressNames:['老师'],sourceDecisionKey:'confirmed',source:{kind,messageId:'native-confirmation'}});
  assert.equal(confirmed.changed,true);assert.equal(confirmed.item.version,2);assert.equal(confirmed.item.source.kind,kind);
  const duplicate=store.update({characterId:'a',subject,expectedVersion:1,profile:'过期正文',sourceDecisionKey:'confirmed',source:{kind}});
  assert.equal(duplicate.duplicate,true);assert.deepEqual(duplicate.item,confirmed.item);
  assert.throws(()=>store.update({characterId:'a',subject,expectedVersion:1,profile:'过期正文',source:{kind}}),{code:'VERSION_CONFLICT'});
  const report=store.migrateLegacy([{id:'old2',characterId:'a',data:{userId:'123',fact:'不应重新拼入的旧画像',addressNames:['旧称呼']}}]);
  assert.equal(report.skippedNative,1);assert.equal(report.merged,0);assert.deepEqual(store.get({characterId:'a',subject}),confirmed.item);
  const cleared=store.update({characterId:'a',subject,expectedVersion:2,profile:'',addressNames:[],source:{kind}}).item;
  assert.equal(cleared.profile,'');assert.deepEqual(cleared.addressNames,[]);
  assert.equal(store.migrateLegacy([{id:'old3',characterId:'a',data:{userId:'123',fact:'也不能恢复',addressName:'旧称呼'}}]).skippedNative,1);
  assert.deepEqual(store.get({characterId:'a',subject}),cleared);
 }
});
test('omitted or null profile fields cannot take ownership merely by supplying a native source',t=>{
 for(const kind of ['manual','tool']){
  const {store,subject}=fixture(t);
  store.migrateLegacy([{id:'old1',characterId:'a',data:{userId:'123',fact:'旧画像',addressNames:['老师']}}]);
  const before=store.get({characterId:'a',subject});
  for(const patch of [{},{profile:null},{addressNames:null},{profile:null,addressNames:null}]){
   const result=store.update({characterId:'a',subject:{...subject,name:''},expectedVersion:1,source:{kind,messageId:'empty-record'},...patch});
   assert.equal(result.changed,false);assert.deepEqual(result.item,before);
  }
  assert.equal(store.history({characterId:'a',id:before.id}).length,1);
  const report=store.migrateLegacy([{id:'old2',characterId:'a',data:{userId:'123',fact:'另一条旧事实'}}]);
  assert.equal(report.skippedNative,0);assert.equal(report.merged,1);
  assert.equal(store.get({characterId:'a',subject}).source.kind,'sunabot');
 }
});
test('legacy canonical and singular address fields preserve names without reviving explicit empty values',t=>{
 const {store}=fixture(t);
 const shapes=[
  {addressName:' 老师 '},
  {address_name:'猫老师'},
  {salutation:'Sensei'},
  {addressNames:'首选称呼',addressName:'不应覆盖'},
  {addressNames:['第二称呼','首选称呼','第二称呼'],addressName:'不应追加'},
  {addressNames:[],addressName:'不应复活'},
  {addressNames:'',addressName:'不应复活'},
  {addressNames:null,addressName:'旧版本称呼'},
  {addressName:'第一字段',address_name:'第二字段',salutation:'第三字段'}
 ];
 const records=shapes.map((shape,index)=>({id:`shape-${index}`,characterId:'a',data:{userId:String(100+index),fact:'旧画像',...shape}}));
 const raw=structuredClone(records);assert.equal(store.migrateLegacy(records).created,shapes.length);assert.deepEqual(records,raw);
 const expected=[['老师'],['猫老师'],['Sensei'],['首选称呼'],['第二称呼','首选称呼'],[],[],['旧版本称呼'],['第一字段']];
 expected.forEach((value,index)=>assert.deepEqual(store.get({characterId:'a',subject:{kind:'human',platform:'qq',id:String(100+index)}}).addressNames,value));
 assert.equal(store.migrateLegacy(records).duplicates,shapes.length);
 assert.throws(()=>store.update({characterId:'a',subject:{kind:'human',platform:'qq',id:'100'},expectedVersion:1,addressNames:'仍不接受新DTO字符串'}),{code:'PROFILE_INVALID'});
});
test('legacy explicit safe numeric identities normalize without guessing unsafe or unrelated identities',t=>{
 const {store}=fixture(t);
 const records=[
  {id:'numeric',characterId:'a',data:{userId:123456789,userIds:['123456789',234567890],fact:'旧画像'}},
  ...[-1,1.5,Number.MAX_SAFE_INTEGER+1,NaN,Infinity].map((userId,index)=>({id:`invalid-${index}`,characterId:'a',data:{userId,fact:'不能猜测身份'}}))
 ];
 const report=store.migrateLegacy(records);assert.equal(report.created,2);assert.equal(report.unresolved,5);
 assert.deepEqual(store.list({characterId:'a'}).items.map(item=>item.subject.id),['123456789','234567890']);
 assert.equal(store.get({characterId:'a',subject:{kind:'human',platform:'desktop',id:'123456789'}}),null);
 assert.equal(store.get({characterId:'b',subject:{kind:'human',platform:'qq',id:'123456789'}}),null);
});
test('profile and migration savepoints participate in the enclosing Book transaction',t=>{
 const {db,store,subject,update}=fixture(t);db.exec('BEGIN');update();db.exec('ROLLBACK');assert.equal(store.get({characterId:'a',subject}),null);
 assert.throws(()=>store.migrateLegacy([{id:'good',characterId:'a',data:{userId:'123',fact:'不应部分写入'}},{id:'bad',characterId:'missing',data:{userId:'456',fact:'无效'}}]),{code:'CHARACTER_NOT_FOUND'});
 assert.equal(store.list({characterId:'a'}).total,0);assert.equal(db.prepare('SELECT count(*) count FROM person_profile_imports').get().count,0);
});
test('skip and empty decisions survive database reopen without manufacturing a profile or revision',t=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'suna-profile-decisions-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const filename=path.join(root,'profiles.sqlite'),subject={kind:'human',platform:'qq',id:'123'},identity={characterId:'a',subject};
 let db=new DatabaseSync(filename),store=createPersonProfileStore({db,requireCharacter:()=>{}});
 assert.equal(store.completeDecision({...identity,sourceDecisionKey:'skip'}).duplicate,false);
 assert.equal(store.update({...identity,expectedVersion:0,sourceDecisionKey:'empty'}).item,null);
 assert.equal(store.list({characterId:'a'}).total,0);assert.equal(db.prepare('SELECT count(*) n FROM person_profile_revisions').get().n,0);db.close();
 db=new DatabaseSync(filename);t.after(()=>db.close());store=createPersonProfileStore({db,requireCharacter:()=>{}});
 for(const sourceDecisionKey of ['skip','empty']){assert.equal(store.hasDecision({...identity,sourceDecisionKey}),true);assert.equal(store.completeDecision({...identity,sourceDecisionKey}).duplicate,true);assert.equal(store.update({...identity,expectedVersion:0,sourceDecisionKey,profile:'不应重放'}).duplicate,true);}
 assert.equal(store.hasDecision({...identity,subject:{...subject,platform:'desktop'},sourceDecisionKey:'skip'}),false);assert.equal(store.list({characterId:'a'}).total,0);
});
test('failed and rolled-back decisions do not block a later valid update',t=>{
 const {db,store,subject}=fixture(t),identity={characterId:'a',subject,sourceDecisionKey:'round'};
 db.exec('BEGIN');store.completeDecision(identity);db.exec('ROLLBACK');assert.equal(store.hasDecision(identity),false);
 assert.throws(()=>store.update({...identity,expectedVersion:0,profile:42}),{code:'PROFILE_INVALID'});assert.equal(store.hasDecision(identity),false);
 const saved=store.update({...identity,expectedVersion:0,profile:'有效'});assert.equal(saved.changed,true);assert.equal(store.hasDecision(identity),true);
});
