import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as channelManagement from '../src/ui/channel-management.mjs';

const accounts=[{accountId:'account-a'},{accountId:'account-b'}];
const shared={id:'shared',channel:'onebot',kind:'group',participantIds:['a','b'],channelTarget:{accountId:'account-a',platform:'qq',kind:'group'},channelAccountIds:['account-a','account-b']};
async function fixture(t,target,conversations=[]){
 const directory=await mkdtemp(path.join(tmpdir(),'suna-channel-section-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const source=await readFile(new URL('../src/ui/views/ChannelsView.vue',import.meta.url),'utf8');
 const copy=path.join(directory,'ChannelsView.vue');await writeFile(copy,source.replaceAll('import.meta.env.DEV','false'));
 const relative=path.relative(new URL('../src/ui/',import.meta.url).pathname,copy);
 return componentFixture(t,relative,{state:{characters:[],conversations,messages:[],prompts:[],settings:{},activity:[]},active:false,target},{modules:{'../channel-management.mjs':channelManagement},globals:{location:{search:''}}});
}

test('entering the channel section without a destination never shows target-loading or retry state',async t=>{
 for(const target of [undefined,{}, {accountId:undefined,conversationId:undefined}]){
  const f=await fixture(t,target,[shared]);const reading=f.ui.load();f.calls.at(-1).resolve({plugins:[],connections:accounts});await reading;
  assert.equal(f.ui.loaded.value,true);assert.equal(f.ui.accountsLoading.value,false);assert.equal(f.ui.selectedAccountId.value,'account-a');assert.equal(f.ui.recordId.value,'');assert.equal(f.ui.targetPending,false);assert.equal(f.ui.targetStatus.value,null);
  f.ui.applyTarget();assert.equal(f.ui.targetStatus.value,null,'later account refreshes cannot recreate the banner');
  assert.deepEqual(f.calls.map(call=>call.url),['/channels'],'ordinary entry does not need a target /snapshot read');
 }
});

test('a concrete account still waits for account readiness and then consumes its destination',async t=>{
 const f=await fixture(t,{accountId:'account-b'});f.ui.applyTarget();assert.equal(f.ui.targetPending,true);assert.equal(f.ui.targetStatus.value.kind,'waiting');
 f.ui.connections.value=accounts;f.ui.applyTarget();assert.equal(f.ui.targetPending,false);assert.equal(f.ui.targetStatus.value,null);assert.equal(f.ui.selectedAccountId.value,'account-b');assert.equal(f.ui.recordId.value,'');
});

test('a concrete conversation still waits for a late snapshot and does not open a different account',async t=>{
 const f=await fixture(t,{accountId:'account-b',conversationId:'shared'});f.ui.connections.value=accounts;f.ui.applyTarget();
 assert.equal(f.ui.targetPending,true);assert.match(f.ui.targetStatus.value.message,/正在读取会话记录/);assert.equal(f.ui.recordId.value,'');
 f.props.state.conversations=[shared];await nextTick();assert.equal(f.ui.targetPending,false);assert.equal(f.ui.targetStatus.value,null);assert.equal(f.ui.selectedAccountId.value,'account-b');assert.equal(f.ui.recordId.value,'shared');
});

test('returning to a plain section clears stale target errors without replacing the current account',async t=>{
 const f=await fixture(t,{accountId:'account-b',conversationId:'shared'});f.ui.connections.value=accounts;f.ui.selectedAccountId.value='account-b';f.ui.applyTarget();
 f.ui.targetStatus.value={kind:'error',message:'上一次目标等待错误'};f.props.target={accountId:undefined,conversationId:undefined};await nextTick();
 assert.equal(f.ui.targetPending,false);assert.equal(f.ui.targetStatus.value,null);assert.equal(f.ui.selectedAccountId.value,'account-b');assert.equal(f.ui.recordId.value,'');
 f.props.state.conversations=[shared];await nextTick();assert.equal(f.ui.recordId.value,'','the old target must not reopen when its snapshot arrives later');
});
