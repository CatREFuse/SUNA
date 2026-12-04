import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {managementUrl,managementTargetFromSearch,normalizeManagementTarget} from '../src/ui/management-navigation.mjs';
import {managementDestination} from '../desktop/management-target.mjs';
import {saveChannelMainList} from '../src/ui/conversation-display.mjs';

test('browser management destination roundtrips nested settings and role ownership independently',()=>{
 for(const target of [
  {section:'settings',settingsTarget:{tab:'prompts',characterId:'role/a',scope:'worker',name:'memory'}},
  {section:'characters',characterId:'role/a',roleSettingsTarget:{characterId:'role/a',tab:'permissions',tool:'screenshot',accountId:'qq:one',conversationId:'c/1'}},
  {section:'channels',accountId:'qq:one',conversationId:'c/1'},
 ]){const url=new URL(managementUrl('http://localhost:4260/?conversationId=old',target));assert.equal(url.searchParams.get('window'),'management');assert.deepEqual(managementTargetFromSearch(url.search),target);}
 assert.deepEqual(managementTargetFromSearch('?window=settings&tab=prompts&characterId=role-a'),{section:'settings',settingsTarget:{tab:'prompts',characterId:'role-a'}});
 for(const input of [{section:'unknown'},{section:'channels',url:'https://external'},{section:'settings',settingsTarget:{apiKey:'secret'}},{section:'characters',roleSettingsTarget:{characterId:'a',tab:'wrong'}}])assert.equal(normalizeManagementTarget(input),null);
});

test('display save only commits newer confirmed channel DTO; failures preserve authoritative state',async()=>{
 const state={capabilities:{channelConversationMainListV1:true},conversations:[{id:'qq/a',channel:'onebot',version:2,showInMainList:false}]};let call;
 await saveChannelMainList({id:'qq/a',shown:true,getSnapshot:()=>state,request:async(...args)=>{call=args;return {id:'qq/a',channel:'onebot',version:3,showInMainList:true}}});assert.deepEqual(call,['/conversations/qq%2Fa',{showInMainList:true,expectedVersion:2}]);assert.equal(state.conversations[0].showInMainList,true);
 const before=structuredClone(state);await assert.rejects(saveChannelMainList({id:'qq/a',shown:false,getSnapshot:()=>state,request:async()=>{throw Object.assign(new Error('conflict'),{code:'VERSION_CONFLICT'})}}),{code:'VERSION_CONFLICT'});assert.deepEqual(state,before);
 for(const result of [{id:'qq/a',channel:'onebot',version:4,showInMainList:1},{id:'qq/a',channel:'onebot',version:3,showInMainList:false},{id:'other',channel:'onebot',version:4,showInMainList:false},null])await assert.rejects(saveChannelMainList({id:'qq/a',shown:false,getSnapshot:()=>state,request:async()=>result}),{code:'CHANNEL_DISPLAY_UNCONFIRMED'});
 assert.deepEqual(state,before);
});

test('late display ack does not roll back newer snapshot and unsupported/desktop never write',async()=>{
 const state={capabilities:{channelConversationMainListV1:true},conversations:[{id:'c',channel:'onebot',version:1,showInMainList:false}]};let resolve;
 const pending=saveChannelMainList({id:'c',shown:true,getSnapshot:()=>state,request:()=>new Promise(done=>resolve=done)});state.conversations[0].version=5;resolve({id:'c',channel:'onebot',version:2,showInMainList:true});await pending;assert.equal(state.conversations[0].version,5);assert.equal(state.conversations[0].showInMainList,false);
 let calls=0;for(const next of [{...state,capabilities:{}},{...state,conversations:[{id:'c',channel:'desktop',version:1}]}])await assert.rejects(saveChannelMainList({id:'c',shown:true,getSnapshot:()=>next,request:async()=>calls++}));assert.equal(calls,0);
});

test('management renderer entry is separate and cannot initialize chat state or mark reads',async()=>{
 const entry=await readFile(new URL('../src/ui/main.ts',import.meta.url),'utf8'),manager=await readFile(new URL('../src/ui/ManagementApp.vue',import.meta.url),'utf8');
 assert.match(entry,/management\s*\?\s*import\('\.\/ManagementApp\.vue'\)\s*:\s*import\('\.\/App\.vue'\)/);
 assert.match(entry,/\.then\(\(\{default:Root\}\)=>createApp\(Root\)/);
 assert.match(entry,/\['management','settings'\]/);
 assert.doesNotMatch(manager,/createConversationController|initialConversationState|\/read[`'\"]|readVisible|localStorage|observability-controller/);
});

test('browser and native targets share rejection and canonicalization across posted, legacy and URL destinations',()=>{
 const denied=[
  {section:'channels',conversationId:'c'},
  {section:'plugins',settingsTarget:{tab:'model'}},
  {section:'settings',characterId:'a',settingsTarget:{tab:'prompts',characterId:'b'}},
  {section:'settings',settingsTarget:{tab:'screen'}},
  {section:'channels',accountId:' a'},
 ];
 for(const input of denied){
  assert.throws(()=>managementDestination(input));
  assert.equal(normalizeManagementTarget(input),null);
  assert.throws(()=>managementUrl('http://fixture.invalid/',input));
 }
 let read=false;
 assert.equal(normalizeManagementTarget({section:'characters',get requestId(){read=true;return 42}}),null);
 assert.equal(read,false);
 const cases=[
  {section:'settings',settingsTarget:{tab:'screen',characterId:'a',permissionAccountId:'qq',permissionConversationId:'c'}},
  {section:'settings',settingsTarget:{characterId:'a'}},
  {section:'settings',characterId:'a',settingsTarget:{tab:'prompts',scope:'worker'}},
  {section:'settings',characterId:'a',settingsTarget:{tab:'prompts',characterId:'a',scope:'worker'}},
  {section:'characters',roleSettingsTarget:{characterId:'a',tab:'permissions'}},
 ];
 for(const target of cases){
  const expected=managementDestination(target);
  assert.deepEqual(normalizeManagementTarget(target),expected);
  const delivered={...target,requestId:99};
  assert.equal(normalizeManagementTarget(delivered).requestId,99);
  const url=new URL(managementUrl('http://fixture.invalid/?conversationId=old#discard',delivered));
  assert.equal(url.hash,'');assert.equal(url.searchParams.has('requestId'),false);
  assert.deepEqual(managementTargetFromSearch(url.search),expected);
 }
 const nativeRole={...managementDestination(cases[0]),requestId:9};
 nativeRole.roleSettingsTarget.requestId=9;
 assert.deepEqual(normalizeManagementTarget(nativeRole),nativeRole);
 assert.throws(()=>managementDestination(nativeRole));
 assert.equal(normalizeManagementTarget({...nativeRole,requestId:0}),null);
 const expectedLegacy=managementDestination(cases[0]);
 for(const url of ['?roleSettings=permissions&characterId=a&permissionTool=screenshot&permissionAccountId=qq&permissionConversationId=c','?window=settings&tab=screen&characterId=a&permissionAccountId=qq&permissionConversationId=c'])assert.deepEqual(managementTargetFromSearch(url),expectedLegacy);
 for(const tab of ['screen','permissions','prompts']){
  const link=managementTargetFromSearch('?window=management&section=settings&characterId=a&tab='+tab);
  assert.deepEqual(link,managementDestination({section:'settings',characterId:'a',settingsTarget:{tab,characterId:'a'}}));
 }
 for(const url of ['?window=management&section=channels&conversationId=c','?window=management&section=plugins&roleSettings=permissions&characterId=a','?window=settings&tab=prompts&settingsCharacterId=b&characterId=a'])assert.equal(managementTargetFromSearch(url),null);
});

test('pending role navigation waits for a mounted editor and stale async dispatch cannot win',async()=>{
 const source=await readFile(new URL('../src/ui/ManagementApp.vue',import.meta.url),'utf8');
 const code=source.slice(source.indexOf('async function dispatchTarget()'),source.indexOf('watch(characterEditor,'));
 const ts=await import('typescript'),vm=await import('node:vm');let release;
 const context={state:{value:{characters:[{id:'a'},{id:'b'}]}},ready:{value:true},closed:false,characterEditor:{value:undefined},pendingTarget:{section:'characters',characterId:'a'},dispatchSequence:0,section:{value:'channels'},diagnosticsOpen:{value:false},nextTick:()=>new Promise(done=>release=done),settingsTarget:{},settingsSequence:0,channelTarget:{}};
 vm.runInNewContext(ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,context);
 await context.dispatchTarget();assert.equal(context.pendingTarget.characterId,'a');let selections=[];context.characterEditor.value={selectPerson:id=>selections.push(id)};const old=context.dispatchTarget();context.pendingTarget={section:'plugins'};await context.dispatchTarget();release();await old;assert.deepEqual(selections,[]);assert.equal(context.section.value,'plugins');
 context.pendingTarget={section:'characters',characterId:'b'};const latest=context.dispatchTarget();release();await latest;assert.deepEqual(selections,['b']);assert.equal(context.pendingTarget,null);
});


test('a main-window conversation target waits for its newer snapshot and only latest target wins',async()=>{
 const source=await readFile(new URL('../src/ui/App.vue',import.meta.url),'utf8'),ts=await import('typescript'),vm=await import('node:vm');
 const start=source.indexOf('function receiveConversationTarget('),end=source.indexOf('const stopConversationTarget=',start);
 let refreshes=0;const selected=[];const context={settingsWindow:false,petWindow:false,lastConversationRequest:0,initialConversationId:null,snapshotReady:{value:true},selectConversation:id=>{if(id==='ready'){selected.push(id);context.initialConversationId=null;return true}return false},refresh:()=>{refreshes++;return Promise.resolve()}};
 vm.runInNewContext(ts.transpileModule(source.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,context);
 context.receiveConversationTarget({conversationId:'new',requestId:10});assert.equal(context.initialConversationId,'new');assert.equal(refreshes,1);assert.deepEqual(selected,[]);
 context.receiveConversationTarget({conversationId:'older',requestId:9});assert.equal(context.initialConversationId,'new');assert.equal(refreshes,1);
 context.receiveConversationTarget({conversationId:'ready',requestId:11});assert.deepEqual(selected,['ready']);assert.equal(context.initialConversationId,null);assert.equal(refreshes,1);
});
