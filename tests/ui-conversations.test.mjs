import test from 'node:test';
import assert from 'node:assert/strict';
import {reactive} from 'vue';
import {conversationScope,conversationTimestamp,conversationTime,listConversations,initialConversationState,createConversationController,selectRelatedConversation} from '../src/ui/conversation-state.mjs';

const make=(id,channel='desktop',kind='direct',extra={})=>({id,title:id,participantIds:['aiko'],channel,kind,createdAt:'2026-10-29T01:00:00Z',...extra});
const snapshot=()=>({characters:[{id:'aiko',name:'助手'},{id:'mio',name:'澪'}],conversations:[make('desktop-a'),make('desktop-b'),make('desktop-group','desktop','group',{participantIds:['aiko','mio']}),make('channel-direct','onebot'),make('channel-group','onebot','group')]});
function fixture(){
  const state=reactive(initialConversationState()),source=snapshot(),calls=[],refreshes=[];
  const controller=createConversationController({state,getSnapshot:()=>source,request:(url,body)=>new Promise((resolve,reject)=>calls.push({url,body,resolve,reject})),refresh:async()=>{refreshes.push(true);controller.reconcile()},requestId:()=>`request-${calls.length}`});
  controller.reconcile();return {state,source,calls,refreshes,controller};
}

test('two independent lists retain selections, filters and per-id drafts even for the same character',()=>{
  const {state,controller,source}=fixture();
  controller.select('desktop-a');state.drafts['desktop-a']='单聊 A 草稿';state.queries.desktop='a';state.kinds.desktop='direct';
  controller.select('desktop-b');state.drafts['desktop-b']='同角色单聊 B 草稿';
  controller.select('channel-direct');state.drafts['channel-direct']='渠道单聊草稿';state.queries.channel='channel';state.kinds.channel='group';
  assert.equal(state.selected.desktop,'desktop-b');assert.equal(state.selected.channel,'channel-direct');
  assert.equal(state.queries.desktop,'a');assert.equal(state.queries.channel,'channel');
  assert.deepEqual(listConversations(source.conversations,'channel',state.queries.channel,state.kinds.channel).map(item=>item.id),['channel-group']);
  controller.select('desktop-group');controller.select('desktop-a');
  assert.equal(state.drafts['desktop-a'],'单聊 A 草稿');assert.equal(state.drafts['desktop-b'],'同角色单聊 B 草稿');assert.equal(state.drafts['channel-direct'],'渠道单聊草稿');
  assert.equal(source.conversations.length,5);assert.equal(conversationScope(source.conversations[3]),'channel');
});

test('list sorting uses valid last activity or creation time and search includes safe channel display fields',()=>{
  const entries=[make('older','desktop','direct',{lastMessageAt:'not-a-date',createdAt:'2026-10-28'}),make('newer','desktop','group',{lastMessageAt:'2026-10-29T04:00:00Z'}),make('newest','desktop','direct',{display:{lastMessageAt:'2026-10-29T05:00:00Z'}}),make('bad','desktop','direct',{createdAt:'bad'}),make('qq','onebot','group',{display:{channel:{accountLabel:'工作账号',groupName:'项目群'},participantNames:['澪']}})];
  assert.deepEqual(listConversations(entries,'desktop').map(item=>item.id),['newest','newer','older','bad']);
  assert.deepEqual(listConversations(entries,'channel','工作账号').map(item=>item.id),['qq']);
  assert.deepEqual(listConversations(entries,'channel','澪').map(item=>item.id),['qq']);
  assert.deepEqual(listConversations(entries,'desktop','项目群'),[]);
  assert.equal(conversationTimestamp(entries[0]),Date.parse('2026-10-28'));assert.equal(conversationTime('bad'),'');assert.equal(conversationTime(undefined),'');
});

test('A and B send concurrently; a late failure belongs to A and never overwrites newer typing or selection',async()=>{
  const {state,controller,calls,source}=fixture();
  source.conversations[0].participantIds=['aiko','mio'];
  controller.select('desktop-a');state.drafts['desktop-a']='A 原文 @澪';const a=controller.send('desktop-a');
  assert.equal(state.sending['desktop-a'],true);state.drafts['desktop-a']='A 发送后的新输入';
  controller.select('desktop-b');state.drafts['desktop-b']='B 原文';const b=controller.send('desktop-b');
  assert.equal(calls.length,2);assert.equal(state.sending['desktop-b'],true);assert.deepEqual(calls[0].body.mentionIds,['mio']);
  assert.equal(calls[0].url,'/conversations/desktop-a/messages');assert.equal(calls[1].url,'/conversations/desktop-b/messages');
  calls[1].resolve({runs:[{status:'completed'}]});await b;
  calls[0].reject(new Error('A 连接失败'));assert.equal(await a,false);
  assert.equal(state.selected.desktop,'desktop-b');assert.equal(controller.errorFor('desktop-b'),'');assert.equal(controller.errorFor('desktop-a'),'A 连接失败');
  assert.equal(state.drafts['desktop-a'],'A 发送后的新输入');assert.equal(state.failedText['desktop-a'],'A 原文 @澪');
  const followup=controller.send('desktop-a');state.drafts['desktop-a']='下一段输入';calls[2].resolve({runs:[{status:'completed'}]});await followup;
  assert.equal(state.failedText['desktop-a'],'A 原文 @澪','sending a later draft must not discard the earlier recoverable text');
  controller.recover('desktop-a');assert.equal(state.drafts['desktop-a'],'A 原文 @澪\n下一段输入');assert.equal(state.failedText['desktop-a'],undefined);
  assert.equal(state.sending['desktop-a'],false);assert.equal(state.sending['desktop-b'],false);
});

test('transport failure restores only an empty origin draft; model failure preserves a submitted message without restoring it',async()=>{
  const {state,controller,calls}=fixture();
  state.drafts['desktop-a']='恢复原文';const transport=controller.send('desktop-a');calls[0].reject(new Error('offline'));await transport;
  assert.equal(state.drafts['desktop-a'],'恢复原文');assert.equal(state.failedText['desktop-a'],undefined);
  const model=controller.send('desktop-a');controller.select('channel-direct');calls[1].resolve({runs:[{status:'failed',error:'模型未配置'}]});await model;
  assert.equal(state.errors['desktop-a'],'模型未配置');assert.equal(state.drafts['desktop-a'],'');assert.equal(state.scope,'channel');assert.equal(state.selected.channel,'channel-direct');
  assert.equal(state.errors['channel-direct'],undefined);
});

test('reconciliation preserves valid selections and cancellation errors stay with the requested conversation',async()=>{
  const {state,controller,calls,source}=fixture();controller.select('desktop-b');controller.select('channel-direct');
  source.conversations.push(make('latest','desktop','direct',{lastMessageAt:'2099-01-01'}));controller.reconcile();
  assert.equal(state.selected.desktop,'desktop-b');assert.equal(state.selected.channel,'channel-direct');
  const cancel=controller.cancel('desktop-b');calls[0].reject(new Error('停止失败'));await cancel;
  assert.equal(state.errors['desktop-b'],'停止失败');assert.equal(state.errors['channel-direct'],undefined);
  source.conversations=source.conversations.filter(item=>item.id!=='desktop-b');controller.reconcile();assert.equal(state.selected.desktop,'latest');assert.equal(state.scope,'channel');
});

test('dismissing one persisted error does not hide a later background failure with the same text',()=>{
  const {controller,source}=fixture(),conversation=source.conversations[0];
  Object.assign(conversation,{lastRunAt:'2026-10-30T01:00:00Z',lastRunStatus:'failed',lastError:'渠道失败'});
  controller.reconcile();assert.equal(controller.errorFor(conversation.id),'渠道失败');
  controller.dismissError(conversation.id);assert.equal(controller.errorFor(conversation.id),'');
  conversation.lastMessageAt='2026-10-30T01:00:30Z';controller.reconcile();assert.equal(controller.errorFor(conversation.id),'');
  conversation.lastRunAt='2026-10-30T01:01:00Z';controller.reconcile();assert.equal(controller.errorFor(conversation.id),'渠道失败');
  assert.equal(controller.errorFor('desktop-b'),'');
});

test('new server terminals clear obsolete local errors and a successful send cannot mask later ambient errors',async()=>{
  const {state,controller,calls,source}=fixture(),conversation=source.conversations[0];
  state.drafts[conversation.id]='请求';const send=controller.send(conversation.id);calls[0].reject(new Error('本地连接失败'));await send;
  controller.reconcile();assert.equal(controller.errorFor(conversation.id),'本地连接失败');
  Object.assign(conversation,{lastRunAt:'2026-10-30T02:00:00Z',lastRunStatus:'completed',lastError:null});
  controller.reconcile();assert.equal(controller.errorFor(conversation.id),'');assert.equal(state.errors[conversation.id],undefined);
  const next=controller.send(conversation.id);calls[1].resolve({runs:[{status:'completed'}]});await next;
  Object.assign(conversation,{lastRunAt:'2026-10-30T02:01:00Z',lastRunStatus:'failed',lastError:'后台投递失败'});
  controller.reconcile();assert.equal(controller.errorFor(conversation.id),'后台投递失败');
  controller.dismissError(conversation.id);assert.equal(controller.errorFor(conversation.id),'');
});

test('late request failures do not overwrite a newer server result or its dismissed error',async()=>{
  const {state,controller,calls,source}=fixture(),conversation=source.conversations[0];
  state.drafts[conversation.id]='原请求';const send=controller.send(conversation.id);
  Object.assign(conversation,{lastRunAt:'2026-10-30T03:00:00Z',lastRunStatus:'failed',lastError:'新的后台错误'});
  controller.reconcile();assert.equal(controller.errorFor(conversation.id),'新的后台错误');
  controller.dismissError(conversation.id);calls[0].reject(new Error('晚到的旧请求错误'));await send;
  assert.equal(controller.errorFor(conversation.id),'');assert.equal(state.drafts[conversation.id],'原请求');
  const retry=controller.send(conversation.id);
  Object.assign(conversation,{lastRunAt:'2026-10-30T03:01:00Z',lastRunStatus:'completed',lastError:null});controller.reconcile();
  calls[1].resolve({runs:[{status:'failed',error:'先前运行失败'}]});await retry;
  assert.equal(controller.errorFor(conversation.id),'');
});

test('only explicit related-chat navigation transfers focus after rendering and a later selection cancels it',async()=>{
  const {controller,state}=fixture();let focus=0,render;
  const ports={select:controller.select,afterRender:()=>new Promise(resolve=>{render=resolve}),isCurrent:id=>state.selected[state.scope]===id,focus:()=>focus++};
  const selected=selectRelatedConversation('desktop-b',ports);assert.equal(focus,0);render();assert.equal(await selected,true);assert.equal(focus,1);
  controller.reconcile();assert.equal(focus,1,'background reconciliation has no focus side effect');
  const superseded=selectRelatedConversation('desktop-a',ports);controller.select('channel-direct');render();assert.equal(await superseded,false);assert.equal(focus,1);
  assert.equal(await selectRelatedConversation('missing',ports),false);assert.equal(focus,1);
});

test('channel sends require an explicit role for shared conversations and use manual delivery receipts',async()=>{
  const {state,controller,calls,source}=fixture();const conv=source.conversations.find(c=>c.id==='channel-group');conv.participantIds=['aiko','mio'];
  state.drafts[conv.id]='角色发言';assert.equal(await controller.send(conv.id),false);assert.equal(calls.length,0);assert.equal(state.drafts[conv.id],'角色发言');
  assert.equal(await controller.send(conv.id,{characterId:'stranger'}),false);assert.equal(calls.length,0);
  const sending=controller.send(conv.id,{characterId:'mio'});assert.equal(calls[0].body.characterId,'mio');assert.equal(calls[0].url,'/conversations/channel-group/messages');calls[0].resolve({status:'completed',published_message_ids:['role-message']});assert.equal(await sending,true);assert.equal(state.drafts[conv.id],'');
});
test('channel retries reuse unknown delivery identity and preserve new typing across failures',async()=>{
  const {state,controller,calls}=fixture();const id='channel-direct';state.drafts[id]='渠道原文';
  const first=controller.send(id);assert.equal(calls[0].body.characterId,'aiko');calls[0].reject(new Error('网络中断'));assert.equal(await first,false);assert.equal(state.drafts[id],'渠道原文');
  const retry=controller.send(id);assert.equal(calls[1].body.requestId,calls[0].body.requestId);calls[1].resolve({status:'running'});assert.equal(await retry,false);assert.equal(state.drafts[id],'渠道原文');
  const poll=controller.send(id);assert.equal(calls[2].body.requestId,calls[0].body.requestId);state.drafts[id]='更新内容';calls[2].resolve({status:'failed',error:'渠道未连接'});assert.equal(await poll,false);assert.equal(state.drafts[id],'更新内容');assert.equal(state.failedText[id],'渠道原文');
  const next=controller.send(id);assert.notEqual(calls[3].body.requestId,calls[0].body.requestId);calls[3].resolve({status:'completed'});assert.equal(await next,true);
});
test('desktop sends keep the user path without a channel character identity',async()=>{
  const {state,controller,calls}=fixture();state.drafts['desktop-a']='给角色的消息';const sent=controller.send('desktop-a',{characterId:'mio'});assert.equal('characterId' in calls[0].body,false);calls[0].resolve({runs:[]});assert.equal(await sent,true);
});
