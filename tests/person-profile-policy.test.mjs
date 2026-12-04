import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createMemoryStore} from '../src/core/memory-store.mjs';
import {createPersonProfileStore} from '../src/core/person-profile-store.mjs';
import {createProfileReview} from '../src/core/person-profile-review.mjs';
import {createPersonProfileTool} from '../src/core/person-profile-tool.mjs';
import {profileTokenCount} from '../src/core/person-profile-compression.mjs';

function fixture(t,workerClient){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const clock=()=>new Date().toISOString(),memoryStore=createMemoryStore({db,clock});
  const review=createProfileReview({db,clock,memoryStore,workerClient});
  const store=createPersonProfileStore({db,clock,requireCharacter(){},review});
  const subject={kind:'human',platform:'qq',id:'contact',name:'联系人'},identity={characterId:'role',subject};
  const tool=id=>createPersonProfileTool({store,review,...identity,sourceDecisionKey:id,assertCurrent:()=>true,source:{kind:'tool',messageId:id}});
  return {db,review,store,identity,tool,memoryStore};
}
test('live write separates dated events into searchable long memory, holds ambiguous prose and deduplicates replay',async t=>{
  const {db,store,identity,tool,memoryStore}=fixture(t);
  const input={action:'record',profile:'长期偏好短句，昨天参加了音乐会。\n未核实信息'};
  await tool('one').execute(input);
  assert.equal(store.get(identity).profile,'长期偏好短句');
  assert.equal(store.list({characterId:'role',query:'音乐会'}).total,0);
  assert.equal(memoryStore.recall({characterId:'role',query:'音乐会'}).memories.length,1);
  assert.equal(db.prepare("SELECT count(*) n FROM person_profile_fragments WHERE disposition='pending'").get().n,1);
  await tool('two').execute(input);
  assert.equal(memoryStore.list('role').length,1);
  const exported=JSON.stringify(store.recall({...identity,query:'音乐会'}));
  assert.doesNotMatch(exported,/音乐会|未核实信息/);
});
test('large writes compress once, fail without replacing profile, and recheck version after concurrent writes',async t=>{
  let mode='fail',unblock,started,requestCount=0;const called=new Promise(resolve=>{started=resolve});
  const {store,identity,tool}=fixture(t,{request:async request=>{
    assert.equal(request.name,'person_profile_compression');requestCount++;
    if(mode==='fail')throw Error('provider offline');
    if(mode==='hold'){started();await new Promise(resolve=>{unblock=resolve});}
    return {result:{profile:'长期偏好咖啡',addressNames:[],eventIds:[]}};
  }});
  const input={action:'record',profile:'长期偏好咖啡。'.repeat(1001)};
  await tool('base').execute({action:'record',profile:'喜欢茶'});
  const first=tool('failed');
  await assert.rejects(first.execute(input),/provider offline/);
  assert.equal(store.get(identity).profile,'喜欢茶');
  mode='hold';const writing=first.execute(input);await called;
  await tool('other').execute({action:'record',profile:'喜欢红茶'});unblock();
  assert.equal((await writing).code,'PROFILE_VERSION_CONFLICT');assert.equal(store.get(identity).profile,'喜欢红茶');
  mode='ok';await tool('new').execute(input);
  assert.equal(store.get(identity).profile,'长期偏好咖啡');assert.ok(profileTokenCount(store.get(identity))<=1000);assert.equal(requestCount,3);
});
test('legacy projection preserves raw oversized text and routes structural events even on a duplicate import',t=>{
  const {store,db,review,memoryStore}=fixture(t);
  const raw='喜欢咖啡。'.repeat(1001);
  const legacy=[{characterId:'role',id:'old',data:{userId:'subject',fact:raw,events:['昨夜发出邀请']}}];
  store.migrateLegacy(legacy);store.migrateLegacy(legacy);store.reviewHistorical();
  assert.equal(review.pendingRows().length,1);
  assert.equal(JSON.parse(review.pendingRows()[0].pending).profile,raw);
  assert.equal(db.prepare('SELECT count(*) n FROM person_profile_review_originals').get().n,1);
  assert.equal(store.entries({characterId:'role'})[0].profile,'');
  assert.equal(memoryStore.list('role').length,1);
});

test('Book startup reviews an old database once and publishes only the compressed, committed portrait to UI and recall',async t=>{
  const {createBookService}=await import('../src/core/book-service.mjs');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {default:path}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const folder=await mkdtemp(path.join(tmpdir(),'profile-policy-'));
  let book=createBookService({dataDir:folder});
  t.after(async()=>{await book.close();await rm(folder,{recursive:true,force:true});});
  book.setSettings({background:{enabled:false,diaryEnabled:false}});await book.close();
  const db=new DatabaseSync(path.join(folder,'book.sqlite'));
  const long='长期偏好咖啡。'.repeat(1001)+'昨天参加了音乐会。';
  const key={kind:'human',platform:'qq',id:'test-user',name:'用户'};
  const legacy=createPersonProfileStore({db,requireCharacter(){}});
  legacy.update({characterId:'aiko',subject:key,expectedVersion:0,profile:long,source:{kind:'manual'}});
  db.close();
  let calls=0;
  const workerClient={request:async request=>{
    assert.equal(request.name,'person_profile_compression');
    calls++;
    return {result:{profile:'长期偏好咖啡',addressNames:[],eventIds:[]}};
  }};
  book=createBookService({dataDir:folder,workerClient});
  assert.equal(book.listPersonProfiles({characterId:'aiko'}).items[0].profile,'');
  await book.start();
  for(let i=0; i<100&&!book.listPersonProfiles({characterId:'aiko'}).items[0].profile;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(book.listPersonProfiles({characterId:'aiko'}).items[0].profile,'长期偏好咖啡');
  assert.equal(book.recallMemory({characterId:'aiko',query:'音乐会'}).memories.length,1);
  assert.equal(calls,1);
  await book.close();book=createBookService({dataDir:folder,workerClient});await book.start();
  assert.equal(book.listPersonProfiles({characterId:'aiko'}).items[0].profile,'长期偏好咖啡');assert.equal(calls,1);
});

test('local review resolves a retained fragment per observer with the raw text intact and an idempotent decision',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {mkdtemp,rm,writeFile}=await import('node:fs/promises');
  const {default:path}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const folder=await mkdtemp(path.join(tmpdir(),'profile-review-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const file=path.join(folder,'book.sqlite'),db=new DatabaseSync(file);t.after(()=>db.close());
  const clock=()=>new Date().toISOString(),memoryStore=createMemoryStore({db,clock});
  const review=createProfileReview({db,memoryStore,clock});
  const store=createPersonProfileStore({db,clock,review,requireCharacter(){}});
  const subject={kind:'human',platform:'qq',id:'one',name:'甲'};
  store.update({characterId:'r',subject,expectedVersion:0,profile:'蓝绿色'});
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,['scripts/review-person-profile-fragments.mjs','--book',file,'--role','r',...args],{encoding:'utf8'}));
  const [pending]=cli();
  const correction=path.join(folder,'correction.txt');await writeFile(correction,'长期偏好蓝绿色');
  const args=['--fragment',pending.id,'--as','observation','--text-file',correction];
  assert.equal(cli(...args).status,'completed');assert.equal(cli(...args).status,'completed');
  assert.deepEqual(cli(),[]);assert.equal(store.get({characterId:'r',subject}).profile,'长期偏好蓝绿色');
  assert.equal(db.prepare('SELECT body FROM person_profile_fragments WHERE id=?').get(pending.id).body,'蓝绿色');
});
