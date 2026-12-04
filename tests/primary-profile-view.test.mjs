import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createPersonProfileStore} from '../src/core/person-profile-store.mjs';
import {createPrimaryProfileView,PRIMARY_PROFILE_SUBJECT as primary} from '../src/core/primary-profile-view.mjs';

const qq=(id='123',name='同名用户')=>({kind:'human',platform:'qq',id,name});
function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());let time=0,aliases=[{accountId:'qq-account',platform:'qq',id:'123'}];
  const store=createPersonProfileStore({db,clock:()=>`2026-11-02T00:00:${String(time++).padStart(2,'0')}.000Z`,requireCharacter:id=>{if(!['a','b'].includes(id))throw Object.assign(new Error('missing'),{code:'CHARACTER_NOT_FOUND'});}});
  const view=createPrimaryProfileView({store,getAliases:characterId=>characterId==='a'?aliases:[]});
  const save=(subject=qq(),patch={})=>store.update({characterId:'a',subject,expectedVersion:store.get({characterId:'a',subject})?.version??0,profile:'喜欢咖啡\n使用 macOS',addressNames:['老师','Sensei'],source:{kind:'sunabot',recordId:`raw-${subject.id}`},...patch}).item;
  return {db,store,view,save,setAliases:value=>{aliases=value;}};
}
test('current trusted aliases form a read-only virtual profile without rewriting source rows or revisions',t=>{
  const {db,store,view,save,setAliases}=fixture(t);
  const first=save(),second=save(qq('456'),{profile:'使用 macOS\n喜欢摄影',addressNames:['Sensei','小蓝']});
  setAliases([{accountId:'qq-account',platform:'qq',id:'123'},{accountId:'other',platform:'qq',id:'456'}]);
  const before=store.entries({characterId:'a'}),item=view.get({characterId:'a',subject:primary});
  assert.equal(item.id,store.idFor({characterId:'a',subject:primary}));assert.equal(item.version,0);
  assert.deepEqual(item.subject,primary);assert.equal(item.profile,'喜欢咖啡\n使用 macOS\n喜欢摄影');assert.deepEqual(item.addressNames,['老师','Sensei','小蓝']);
  assert.deepEqual(item.aliases.map(alias=>alias.profileId),[first.id,second.id]);
  assert.deepEqual(item.aliases[0],{...qq(),profileId:first.id,version:first.version});
  assert.deepEqual(view.get({characterId:'a',subject:qq()}),item);assert.equal(view.list({characterId:'a'}).total,1);
  assert.deepEqual(view.resolveSubject({characterId:'a',subject:qq()}),primary);
  assert.deepEqual(view.detail({characterId:'a',id:first.id}),first);assert.deepEqual(store.entries({characterId:'a'}),before);
  assert.equal(db.prepare('SELECT count(*) n FROM person_profile_revisions').get().n,2);
  assert.equal(store.get({characterId:'a',subject:primary}),null);
});
test('native primary profile including explicit clears and name is authoritative over old alias content',t=>{
  const {store,view,save}=fixture(t);save();
  store.update({characterId:'a',subject:{...primary,name:''},expectedVersion:0,profile:'',addressNames:[],source:{kind:'manual'}});
  const item=view.get({characterId:'a',subject:primary});assert.equal(item.profile,'');assert.deepEqual(item.addressNames,[]);assert.equal(item.subject.name,'');assert.equal(item.version,1);
  save(qq(),{profile:'不应复活的旧画像',addressNames:['旧称呼']});
  assert.equal(view.list({characterId:'a'}).items[0].profile,'');assert.deepEqual(view.recall({characterId:'a',subject:primary,query:'旧画像'})[0].addressNames,[]);
});
test('first address-only or profile-only updates preserve omitted and null fields from the frozen virtual read',t=>{
  for(const patch of [{addressNames:['新称呼']},{profile:null,addressNames:['新称呼']},{profile:'更新正文'},{profile:'更新正文',addressNames:null}]){
    const {store,view,save}=fixture(t);const original=save(),base=view.get({characterId:'a',subject:primary});
    // A new source row version must not silently become part of this already-read update.
    save(qq(),{profile:'后来才写入的来源',addressNames:['后来称呼']});
    const result=view.update({characterId:'a',subject:primary,expectedVersion:0,baseSnapshot:base,source:{kind:'tool',messageId:'m1'},...patch});
    assert.equal(result.item.version,1);assert.equal(result.item.profile,patch.profile??original.profile);assert.deepEqual(result.item.addressNames,patch.addressNames??original.addressNames);
    assert.equal(store.get({characterId:'a',subject:qq()}).profile,'后来才写入的来源');
  }
});
test('explicit empty body and names are real records and do not resurrect virtual values',t=>{
  for(const patch of [{profile:''},{addressNames:[]},{profile:'',addressNames:[]}]){
    const {store,view,save}=fixture(t);save();const base=view.get({characterId:'a',subject:primary});
    const item=view.update({characterId:'a',subject:primary,expectedVersion:0,baseSnapshot:base,source:{kind:'tool'},...patch}).item;
    assert.equal(item.version,1);assert.equal(item.profile,Object.hasOwn(patch,'profile')?'':base.profile);assert.deepEqual(item.addressNames,Object.hasOwn(patch,'addressNames')?[]:base.addressNames);
    assert.equal(store.get({characterId:'a',subject:primary}).version,1);
  }
});
test('empty and skip decisions persist canonically without manufacturing a native profile',t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'suna-primary-profile-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const filename=path.join(root,'profiles.sqlite'),getAliases=()=>[{accountId:'qq-account',platform:'qq',id:'123'}];
  let db=new DatabaseSync(filename),store=createPersonProfileStore({db,requireCharacter:()=>{}}),view=createPrimaryProfileView({store,getAliases});
  store.update({characterId:'a',subject:qq(),expectedVersion:0,profile:'原始画像',addressNames:['老师'],source:{kind:'sunabot'}});
  for(const [index,patch] of [{},{profile:null},{addressNames:null},{profile:null,addressNames:null}].entries()){
    const item=view.update({characterId:'a',subject:qq(),expectedVersion:0,sourceDecisionKey:`empty-${index}`,source:{kind:'tool'},...patch}).item;
    assert.equal(item.version,0);assert.equal(item.profile,'原始画像');
  }
  view.completeDecision({characterId:'a',subject:qq(),sourceDecisionKey:'skip'});assert.equal(store.get({characterId:'a',subject:primary}),null);
  assert.equal(db.prepare('SELECT count(*) n FROM person_profile_revisions').get().n,1);db.close();
  db=new DatabaseSync(filename);t.after(()=>db.close());store=createPersonProfileStore({db,requireCharacter:()=>{}});view=createPrimaryProfileView({store,getAliases});
  for(const sourceDecisionKey of ['skip','empty-0','empty-1','empty-2','empty-3']){
    assert.equal(view.hasDecision({characterId:'a',subject:primary,sourceDecisionKey}),true);
    assert.equal(view.update({characterId:'a',subject:primary,expectedVersion:0,sourceDecisionKey,profile:'不应重放'}).duplicate,true);
  }
  assert.equal(store.get({characterId:'a',subject:primary}),null);assert.equal(store.hasDecision({characterId:'a',subject:qq(),sourceDecisionKey:'skip'}),false);
});
test('canonical CAS rejects stale first writes and later writes while preserving independent alias versions',t=>{
  const {store,view,save}=fixture(t);const old=save(),base=view.get({characterId:'a',subject:primary});
  const first=view.update({characterId:'a',subject:primary,expectedVersion:0,baseSnapshot:base,profile:'已更正',sourceDecisionKey:'first',source:{kind:'tool'}}).item;
  assert.equal(first.version,1);assert.equal(store.get({characterId:'a',subject:qq()}).version,old.version);
  assert.throws(()=>view.update({characterId:'a',subject:primary,expectedVersion:0,baseSnapshot:base,profile:'过期'}),{code:'VERSION_CONFLICT'});
  const latest=view.update({characterId:'a',subject:primary,expectedVersion:1,profile:'最新'}).item;
  assert.equal(view.update({characterId:'a',subject:primary,expectedVersion:0,sourceDecisionKey:'first',profile:'重放'}).item.profile,latest.profile);
  assert.throws(()=>view.update({characterId:'a',subject:primary,expectedVersion:1,profile:'旧版本'}),{code:'VERSION_CONFLICT'});
});
test('removing or replacing a binding restores its source contact without transferring primary content',t=>{
  const {store,view,save,setAliases}=fixture(t);const old=save();save(qq('456'),{profile:'新联系人原始画像'});
  view.update({characterId:'a',subject:primary,expectedVersion:0,profile:'仅主用户的新认知',addressNames:['主用户称呼']});
  setAliases([{accountId:'qq-account',platform:'qq',id:'456'}]);
  assert.deepEqual(view.get({characterId:'a',subject:qq()}),old);
  assert.equal(view.get({characterId:'a',subject:qq('456')}).profile,'仅主用户的新认知');
  assert.equal(view.list({characterId:'a'}).total,2);assert.deepEqual(store.get({characterId:'a',subject:qq()}),old);
  setAliases([]);assert.equal(view.get({characterId:'a',subject:qq('456')}).profile,'新联系人原始画像');
  assert.equal(view.get({characterId:'a',subject:primary}).profile,'仅主用户的新认知');assert.equal(view.list({characterId:'a'}).total,3);
});
test('same names, nonhuman subjects, other platforms and other observers never become aliases',t=>{
  const {view,save,store}=fixture(t);save();
  const subjects=[qq('456'),{...qq(),platform:'wechat'},{...qq(),kind:'character',platform:'suna'},{...qq(),kind:'character'}];
  for(const [index,subject] of subjects.entries())save(subject,{profile:`独立画像 ${index}`});
  store.update({characterId:'b',subject:qq(),expectedVersion:0,profile:'另一角色的认知'});
  for(const [index,subject] of subjects.entries())assert.equal(view.get({characterId:'a',subject}).profile,`独立画像 ${index}`);
  for(const subject of subjects)assert.deepEqual(view.resolveSubject({characterId:'a',subject}),subject);
  assert.equal(view.get({characterId:'b',subject:qq()}).profile,'另一角色的认知');assert.equal(view.get({characterId:'b',subject:primary}),null);
  assert.equal(view.list({characterId:'a'}).total,5);assert.throws(()=>view.get({characterId:'missing',subject:primary}),{code:'CHARACTER_NOT_FOUND'});
});
test('identity stamp tracks ready account bindings and alias revisions, excluding primary own writes',t=>{
  const {view,save,setAliases}=fixture(t);save();const first=view.identityStamp({characterId:'a'});
  view.update({characterId:'a',subject:primary,expectedVersion:0,profile:'本次更新'});assert.equal(view.identityStamp({characterId:'a'}),first);
  save(qq(),{profile:'别名新版本'});const changed=view.identityStamp({characterId:'a'});assert.notEqual(changed,first);
  setAliases([{accountId:'different-account',platform:'qq',id:'123'}]);assert.notEqual(view.identityStamp({characterId:'a'}),changed);
  setAliases([{accountId:'b',platform:'qq',id:'123'},{accountId:'a',platform:'qq',id:'123'}]);const ordered=view.identityStamp({characterId:'a'});
  setAliases([{accountId:'a',platform:'qq',id:'123'},{accountId:'b',platform:'qq',id:'123'},{accountId:'b',platform:'qq',id:'123'}]);assert.equal(view.identityStamp({characterId:'a'}),ordered);assert.equal(view.list({characterId:'a'}).total,1);
});
test('recall ranks the real corpus then maps and deduplicates active aliases with canonical exact first',t=>{
  const {view,save,setAliases}=fixture(t);save(qq(),{profile:'摄影咖啡'});save(qq('456'),{profile:'摄影 macOS'});const ordinary=save(qq('789'),{profile:'摄影相机'});
  setAliases([{accountId:'first',platform:'qq',id:'123'},{accountId:'second',platform:'qq',id:'456'}]);
  const matches=view.recall({characterId:'a',subject:primary,query:'摄影',limit:6});
  assert.equal(matches.length,2);assert.equal(matches[0].subject.id,primary.id);assert.equal(matches[0].version,0);assert.equal(matches[1].id,ordinary.id);
  const other=view.recall({characterId:'a',subject:qq('789'),query:'摄影',limit:6});assert.equal(other[0].id,ordinary.id);assert.equal(other.length,2);
  assert.deepEqual(view.recall({characterId:'b',subject:primary,query:'摄影'}),[]);
});
test('list search and pagination operate on unified profiles while source IDs remain readable',t=>{
  const {view,save}=fixture(t);const raw=save();save(qq('456'),{profile:'独立资料',addressNames:['小绿']});
  assert.equal(view.list({characterId:'a',query:'123'}).items[0].subject.id,primary.id);assert.equal(view.list({characterId:'a',query:'小绿'}).total,1);
  assert.equal(view.list({characterId:'a',offset:1,limit:1}).items[0].subject.id,'456');assert.equal(view.list({characterId:'a',kind:'character'}).total,0);
  assert.equal(view.detail({characterId:'a',id:raw.id}).subject.id,'123');assert.throws(()=>view.detail({characterId:'b',id:raw.id}),{code:'PROFILE_NOT_FOUND'});
  assert.throws(()=>view.list({characterId:'a',limit:101}),{code:'PROFILE_INVALID'});assert.throws(()=>view.recall({characterId:'a',subject:primary,limit:7}),{code:'PROFILE_INVALID'});
});
test('invalid private bases and untrusted binding shapes cannot broaden identity',t=>{
  const {view,save,setAliases}=fixture(t);save();const base=view.get({characterId:'a',subject:primary});
  for(const patch of [{characterId:'b'},{id:'wrong'},{version:1},{subject:qq()}])assert.throws(()=>view.update({characterId:'a',subject:primary,expectedVersion:0,baseSnapshot:{...base,...patch},addressNames:['新']}),{code:'PROFILE_INVALID'});
  for(const alias of [{accountId:'a',platform:'desktop',id:'local-owner'},{accountId:'a',platform:'suna',id:'a'},{accountId:'a',platform:'qq',id:''},{platform:'qq',id:'123'}]){setAliases([alias]);assert.throws(()=>view.get({characterId:'a',subject:primary}),{code:'PROFILE_INVALID'});}
});

test('exact profile tool lookup scopes IDs by observer and platform, resolves trusted aliases and reports nickname ambiguity without exposing profile text',t=>{
  const {view,save}=fixture(t);
  const lookup=selector=>view.lookup({characterId:'a',selector});
  save(primary);
  // The trusted alias works without a stored QQ row.
  assert.deepEqual(lookup({userId:'123',platform:'qq'}).subject,primary);
  save(qq('456','Chris'));
  save({...qq('456','Chris'),platform:'other'});
  save({kind:'character',platform:'suna',id:'456',name:'另一角色'});
  assert.equal(lookup({userId:'456'}).status,'ambiguous');
  const ambiguous=lookup({nickname:'ＣＨＲＩＳ'});
  assert.equal(ambiguous.status,'ambiguous');
  assert.equal(ambiguous.total,2);
  assert.equal(ambiguous.candidates.some(item=>'profile' in item),false);
  assert.equal(lookup({nickname:'Chris',platform:'qq'}).subject.platform,'qq');
  assert.equal(lookup({roleId:'456'}).subject.kind,'character');
  assert.equal(lookup({nickname:'另一角色'}).subject.kind,'character');
  assert.equal(view.lookup({characterId:'b',selector:{roleId:'456'}}).status,'not_found');
  assert.throws(()=>lookup({roleId:'456',userId:'456'}),{code:'PROFILE_LOOKUP_INVALID'});
});
