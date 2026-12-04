import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';

const person=(extra={})=>({id:'aiko',name:'助手',role:'administrator',persona:'已有背景',personality:{immutable:{backgrounds:'已有背景',temper:'已有气质'},mutable:{trait:'',habit:'已有习惯',dialogue:''}},version:4,provider:'saved-provider',model:'saved-model',toneEnabled:true,background:{enabled:true,diaryEnabled:false,dreamCron:'0 2 * * *'},groupWakeWords:['助手','AIKO'],replyToTrigger:false,...extra});
const state=(extra={})=>({capabilities:{channelGroupSchedulerV2:true},characters:[person(),person({id:'other',name:'另一角色',groupWakeWords:['另'],replyToTrigger:true})],...extra});
const acknowledgement=(call,version)=>({id:'aiko',version,groupWakeWords:call.body.groupWakeWords,replyToTrigger:call.body.replyToTrigger});

test('role behavior loads real defaults and remains in the shared draft across tabs',async t=>{
  const {ui}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
  assert.equal(ui.groupWakeWordsText.value,'助手，AIKO');assert.equal(ui.replyToTrigger.value,false);assert.equal(ui.dirty.value,false);
  await ui.selectDetailTab('reply');ui.groupWakeWordsText.value='新唤醒，Hello';ui.replyToTrigger.value=true;
  await ui.selectDetailTab('identity');await ui.selectDetailTab('background');await ui.selectDetailTab('reply');
  assert.equal(ui.groupWakeWordsText.value,'新唤醒，Hello');assert.equal(ui.replyToTrigger.value,true);assert.equal(ui.dirty.value,true);
  ui.selectPerson('other');assert.equal(ui.selected.value,'aiko');assert.equal(ui.discardOpen.value,true);
  ui.discardAndContinue();await nextTick();assert.equal(ui.selected.value,'other');assert.equal(ui.groupWakeWordsText.value,'另');assert.equal(ui.replyToTrigger.value,true);assert.equal(ui.dirty.value,false);
});

test('mixed comma wake words save as a normalized array without creating a persona revision',async t=>{
  const {ui,calls}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
  ui.groupWakeWordsText.value=' 助手, AIKO，aiko， ，Hello,HELLO，Ä,ä ';ui.replyToTrigger.value=true;
  const saving=ui.saveInline(),body=calls[0].body;
  assert.equal(calls[0].url,'/characters/aiko');assert.equal(calls[0].method,'PATCH');assert.equal(body.expectedVersion,4);
  assert.deepEqual(body.groupWakeWords,['助手','AIKO','Hello','Ä','ä']);assert.equal(body.replyToTrigger,true);
  for(const key of ['name','persona','personality'])assert.equal(Object.hasOwn(body,key),false);
  assert.equal(body.provider,'saved-provider');assert.equal(body.model,'saved-model');assert.equal(body.toneEnabled,true);assert.deepEqual(body.background,{enabled:true,diaryEnabled:false,dreamCron:'0 2 * * *'});
  await settle(calls[0],acknowledgement(calls[0],5));assert.equal(await saving,true);assert.equal(ui.groupWakeWordsText.value,'助手，AIKO，Hello，Ä，ä');assert.equal(ui.version.value,5);assert.equal(ui.dirty.value,false);
});

test('new behavior fields save together with real identity and existing settings edits',async t=>{
  const {ui,calls}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
  ui.groupWakeWordsText.value='Hey';ui.replyToTrigger.value=true;ui.name.value='更新名字';ui.personality.value.immutable.backgrounds='更新背景';ui.personality.value.mutable.habit='更新习惯';ui.provider.value='new-provider';ui.toneEnabled.value=false;
  const saving=ui.saveInline();assert.equal(calls[0].body.name,'更新名字');assert.equal(calls[0].body.persona,'更新背景');assert.equal(calls[0].body.personality.mutable.habit,'更新习惯');assert.equal(calls[0].body.provider,'new-provider');assert.equal(calls[0].body.toneEnabled,false);assert.deepEqual(calls[0].body.groupWakeWords,['Hey']);
  await settle(calls[0],acknowledgement(calls[0],5));assert.equal(await saving,true);
});

test('failures and version conflicts preserve behavior drafts until explicit discard loads the latest snapshot',async t=>{
  const {ui,props,calls,events}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
  ui.groupWakeWordsText.value='本地草稿';ui.replyToTrigger.value=true;
  props.state.characters=[person({version:7,groupWakeWords:['外部修改'],replyToTrigger:false})];await nextTick();
  assert.equal(ui.version.value,4);assert.equal(ui.groupWakeWordsText.value,'本地草稿');
  const failed=ui.saveInline();calls[0].reject(Object.assign(new Error('版本冲突'),{code:'VERSION_CONFLICT'}));assert.equal(await failed,false);
  assert.equal(ui.groupWakeWordsText.value,'本地草稿');assert.equal(ui.replyToTrigger.value,true);assert.equal(ui.version.value,4);assert.equal(ui.dirty.value,true);assert.equal(events.filter(([name])=>name==='error').length,1);
  ui.viewPerson();ui.discardAndContinue();assert.equal(ui.groupWakeWordsText.value,'外部修改');assert.equal(ui.replyToTrigger.value,false);assert.equal(ui.version.value,7);assert.equal(ui.dirty.value,false);
});

test('invalid wake input cannot bypass validation through save-and-continue',async t=>{
  for(const words of ['x'.repeat(4097),'😀'.repeat(65),Array.from({length:33},(_,i)=>`word${i}`).join('，'),'valid\u0000']){
    const {ui,calls}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
    ui.groupWakeWordsText.value=words;ui.replyToTrigger.value=true;ui.selectPerson('other');
    await ui.saveAndContinue();assert.equal(calls.length,0);assert.equal(ui.selected.value,'aiko');assert.equal(ui.discardOpen.value,true);assert.equal(ui.groupWakeWordsText.value,words);assert.equal(ui.replyToTrigger.value,true);assert.equal(ui.dirty.value,true);assert.ok(ui.groupReplyError.value);
  }
});

test('empty words clear the list and Unicode codepoints rather than UTF-16 units set the per-word limit',async t=>{
  const {ui,calls}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
  ui.groupWakeWordsText.value='😀'.repeat(64);const first=ui.saveInline();assert.deepEqual(calls[0].body.groupWakeWords,['😀'.repeat(64)]);await settle(calls[0],acknowledgement(calls[0],5));assert.equal(await first,true);
  ui.groupWakeWordsText.value=' , ， ';const second=ui.saveInline();assert.deepEqual(calls[1].body.groupWakeWords,[]);await settle(calls[1],acknowledgement(calls[1],6));assert.equal(await second,true);assert.equal(ui.groupWakeWordsText.value,'');
});

test('a newer edit during persistence stays dirty and cannot be replaced by a late successful save',async t=>{
  const {ui,calls}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
  ui.groupWakeWordsText.value='待保存';const saving=ui.saveInline();ui.selectPerson('other');assert.equal(ui.selected.value,'aiko');assert.equal(await ui.saveInline(),false);
  ui.groupWakeWordsText.value='保存中新增';await settle(calls[0],acknowledgement(calls[0],5));assert.equal(await saving,false);assert.equal(ui.groupWakeWordsText.value,'保存中新增');assert.equal(ui.dirty.value,true);
});

test('old backends keep existing edits usable without submitting unsupported group fields',async t=>{
  const {ui,calls}=await componentFixture(t,'views/CharactersView.vue',{state:state({capabilities:{}})});
  assert.equal(ui.supportsGroupReply.value,false);assert.equal(ui.dirty.value,false);ui.provider.value='legacy-provider';
  const saving=ui.saveInline();assert.equal(Object.hasOwn(calls[0].body,'groupWakeWords'),false);assert.equal(Object.hasOwn(calls[0].body,'replyToTrigger'),false);assert.equal(calls[0].body.provider,'legacy-provider');await settle(calls[0],{version:5});assert.equal(await saving,true);
});

test('losing backend capability retains an existing behavior draft and blocks a silent partial save',async t=>{
  const {ui,props,calls}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
  ui.groupWakeWordsText.value='能力丢失后保留';ui.replyToTrigger.value=true;props.state.capabilities.channelGroupSchedulerV2=false;await nextTick();
  assert.equal(await ui.saveInline(),false);assert.equal(calls.length,0);assert.equal(ui.groupWakeWordsText.value,'能力丢失后保留');assert.equal(ui.replyToTrigger.value,true);assert.equal(ui.dirty.value,true);assert.match(ui.groupReplyError.value,/不支持/);
});

test('unconfirmed 200 responses never clear the draft, advance the version or automatically resend',async t=>{
  const invalidResponses=[null,{},
    {id:'aiko',version:5},
    {id:'other',version:5,groupWakeWords:['HELLO'],replyToTrigger:true},
    {id:'aiko',version:4,groupWakeWords:['HELLO'],replyToTrigger:true},
    {id:'aiko',version:3,groupWakeWords:['HELLO'],replyToTrigger:true},
    {id:'aiko',version:5.5,groupWakeWords:['HELLO'],replyToTrigger:true},
    {id:'aiko',version:5,groupWakeWords:'HELLO',replyToTrigger:true},
    {id:'aiko',version:5,groupWakeWords:['hello'],replyToTrigger:true},
    {id:'aiko',version:5,groupWakeWords:['HELLO'],replyToTrigger:false},
    {id:'aiko',version:5,groupWakeWords:['HELLO']},
  ];
  for(const response of invalidResponses){
    const {ui,calls,events}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
    ui.groupWakeWordsText.value=' HELLO,hello ';ui.replyToTrigger.value=true;const before=ui.original.value;ui.selectPerson('other');
    const saving=ui.saveAndContinue();await settle(calls[0],response);await saving;
    assert.equal(calls.length,1);assert.equal(ui.original.value,before);assert.equal(ui.version.value,4);assert.equal(ui.groupWakeWordsText.value,' HELLO,hello ');assert.equal(ui.replyToTrigger.value,true);assert.equal(ui.dirty.value,true);assert.equal(ui.selected.value,'aiko');assert.equal(ui.discardOpen.value,true);
    assert.match(ui.groupReplyError.value,/未确认/);assert.equal(events.some(([name])=>name==='notice'||name==='refresh'),false);assert.equal(events.filter(([name])=>name==='error').length,1);
  }
});

test('proactive messages uses the role draft, version and authoritative receipt',async t=>{
  const role=person({proactiveMessagesEnabled:false})
  const {ui,calls,props}=await componentFixture(t,'views/CharactersView.vue',{state:state({characters:[role]})})
  assert.equal(ui.supportsProactiveMessages.value,true)
  assert.equal(ui.proactiveMessagesEnabled.value,false)
  ui.proactiveMessagesEnabled.value=true
  await ui.selectDetailTab('identity')
  assert.equal(ui.dirty.value,true)
  const unconfirmed=ui.saveInline()
  assert.equal(calls[0].url,'/characters/aiko')
  assert.equal(calls[0].body.expectedVersion,4)
  assert.equal(calls[0].body.proactiveMessagesEnabled,true)
  await settle(calls[0],acknowledgement(calls[0],5))
  assert.equal(await unconfirmed,false)
  assert.equal(ui.dirty.value,true)
  assert.equal(ui.version.value,4)
  assert.match(ui.proactiveError.value,/未确认/)
  const saving=ui.saveInline()
  await settle(calls[1],{...acknowledgement(calls[1],5),proactiveMessagesEnabled:true})
  assert.equal(await saving,true)
  assert.equal(ui.version.value,5)
  assert.equal(ui.dirty.value,false)
  ui.proactiveMessagesEnabled.value=false
  const changed=ui.saveInline()
  props.state.characters=[{...role,version:7,proactiveMessagesEnabled:true}]
  await nextTick()
  await settle(calls[2],{...acknowledgement(calls[2],6),proactiveMessagesEnabled:false})
  assert.equal(await changed,false)
  assert.equal(ui.dirty.value,true)
  ui.viewPerson()
  ui.discardAndContinue()
  assert.equal(ui.proactiveMessagesEnabled.value,true)
  assert.equal(ui.version.value,7)
})

test('legacy and unrelated role edits omit the proactive messages field',async t=>{
  for(const fields of [{},{proactiveMessagesEnabled:true}]){
    const {ui,calls}=await componentFixture(t,'views/CharactersView.vue',{state:state({characters:[person(fields)]})})
    assert.equal(ui.supportsProactiveMessages.value,Object.hasOwn(fields,'proactiveMessagesEnabled'))
    ui.provider.value='edited'
    const saving=ui.saveInline()
    assert.equal(Object.hasOwn(calls[0].body,'proactiveMessagesEnabled'),false)
    await settle(calls[0],acknowledgement(calls[0],5))
    assert.equal(await saving,true)
  }
})
