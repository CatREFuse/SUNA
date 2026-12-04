import test from 'node:test';
import assert from 'node:assert/strict';
import {reactive} from 'vue';
import {initialConversationState,createConversationController} from '../src/ui/conversation-state.mjs';
const message=(id,conversationId='a',extra={})=>({id,conversationId,text:id,status:'delivered',sender:{id:'person',type:'human',name:'对方'},role:'user',...extra});
const attachment=(id,conversationId='a')=>({id,conversationId,kind:'image',name:`${id}.png`,mime:'image/png',size:8,url:`/media-local/${id}.png`});
function fixture({channel=false,capabilities={messageSendReceiptsV1:true,messageReferencesV1:true}}={}){
 const state=reactive(initialConversationState()),calls=[],events=[];let serial=0;
 const source={capabilities,characters:[{id:'role',name:'角色'}],conversations:[{id:'a',title:'A',kind:'direct',channel:channel?'onebot':'desktop',participantIds:['role']},{id:'b',title:'B',kind:'direct',channel:'desktop',participantIds:['role']}],messages:[message('quoted'),message('quoted-2'),message('foreign','b')]};
 const controller=createConversationController({state,getSnapshot:()=>source,request:(url,body)=>new Promise((resolve,reject)=>calls.push({url,body,resolve,reject})),refresh:async()=>events.push('refresh'),requestId:()=>`request-${++serial}`});
 controller.reconcile();return {state,source,calls,events,controller};
}
const receipt=(call,extra={})=>({conversationId:'a',requestId:call.body?.requestId??call.url.split('/').at(-1),acceptance:'persisted',messageIds:['accepted'],messages:[message('accepted','a',{requestId:call.body?.requestId??call.url.split('/').at(-1)})],status:'completed',runs:[],...extra});
async function until(predicate){for(let i=0;i<16&&!predicate();i++)await Promise.resolve();assert.ok(predicate(),'expected request/hook was scheduled');}

test('preparation freezes the whole bundle and a rejection preserves new text, files and reply choice',async()=>{
 const f=fixture();f.state.drafts.a='原文 @角色';f.state.attachments.a=[attachment('old')];f.state.replyTo.a='quoted';
 let prepared,release;const sending=f.controller.send('a',{onPrepared:context=>{prepared=context;return new Promise(resolve=>release=resolve)}});
 assert.equal(f.calls.length,1,'presentation preparation does not delay dispatch');assert.equal(f.state.drafts.a,'');assert.deepEqual(f.state.attachments.a,[]);assert.equal(f.state.replyTo.a,undefined);
 assert.equal(Object.isFrozen(prepared.payload),true);assert.equal(Object.isFrozen(prepared.bundle.attachments[0]),true);assert.throws(()=>prepared.payload.attachmentIds.push('changed'));
 f.state.drafts.a='新输入';f.state.attachments.a=[attachment('new')];f.state.replyTo.a='quoted-2';release();await until(()=>f.calls.length===1);
 assert.deepEqual(f.calls[0].body,{text:'原文 @角色',requestId:'request-1',mentionIds:['role'],attachmentIds:['old'],replyToMessageId:'quoted'});
 f.calls[0].reject(Object.assign(new Error('附件被拒绝'),{status:400}));assert.equal(await sending,false);assert.equal(f.calls.length,1,'definite rejection does not look up or resend');
 assert.equal(f.state.drafts.a,'新输入');assert.deepEqual(f.state.attachments.a.map(item=>item.id),['new']);assert.equal(f.state.replyTo.a,'quoted-2');
 const failed=f.state.failedBundles.a[0];assert.equal(failed.requestId,'request-1');assert.equal(failed.replyToMessageId,'quoted');assert.equal(failed.attachments[0].id,'old');assert.equal(failed.classification,'rejected');assert.equal(f.state.failedText.a,'原文 @角色');
 assert.equal(f.controller.recover('a','request-1'),false,'different quotes are never silently merged');assert.equal(f.state.drafts.a,'新输入');
 delete f.state.replyTo.a;assert.equal(f.controller.recover('a','request-1'),true);assert.equal(f.state.drafts.a,'原文 @角色\n新输入');assert.deepEqual(f.state.attachments.a.map(item=>item.id),['old','new']);assert.equal(f.state.replyTo.a,'quoted');
});
test('attachment-only input is allowed and persisted model failure never becomes an unsent bundle',async()=>{
 const f=fixture();f.state.attachments.a=[attachment('image')];const results=[];
 const sending=f.controller.send('a',{onResult:(result,context)=>results.push({result,context})});assert.equal(f.calls[0].body.text,'');assert.deepEqual(f.calls[0].body.attachmentIds,['image']);
 f.calls[0].resolve(receipt(f.calls[0],{runs:[{status:'failed',error:'模型失败'}]}));assert.equal(await sending,false);
 assert.equal(f.state.drafts.a,'');assert.deepEqual(f.state.attachments.a,[]);assert.equal(f.state.failedBundles.a,undefined);assert.equal(f.state.failedText.a,undefined);assert.equal(results[0].context.bundle.attachments[0].id,'image');assert.equal(f.controller.errorFor('a'),'模型失败');
});
test('quoted targets must be same-conversation visible delivered messages, with Channel external identity',async()=>{
 for(const target of [null,message('quoted','b'),message('quoted','a',{status:'pending'}),message('quoted','a',{status:'failed'}),message('quoted','a',{sender:{type:'system'}}),message('quoted','a',{source:{type:'system-error'}}),message('quoted','a',{hidden:true})]){
  const f=fixture();f.source.messages=target?[target]:[];f.state.drafts.a='保持草稿';f.state.attachments.a=[attachment('image')];f.state.replyTo.a='quoted';assert.equal(await f.controller.send('a'),false);assert.equal(f.calls.length,0);assert.equal(f.state.drafts.a,'保持草稿');assert.equal(f.state.replyTo.a,'quoted');assert.equal(f.state.attachments.a.length,1);
 }
 const f=fixture({channel:true});f.state.drafts.a='渠道引用';f.state.replyTo.a='quoted';assert.equal(await f.controller.send('a'),false);assert.equal(f.calls.length,0);
 f.source.messages[0].externalId='external-9';const sent=f.controller.send('a');assert.equal(f.calls[0].body.replyToMessageId,'quoted');assert.equal(f.calls[0].body.characterId,'role');f.calls[0].resolve(receipt(f.calls[0]));assert.equal(await sent,true);
});
test('unknown network outcome performs a read-only receipt lookup and adopts persistence without resending',async()=>{
 const f=fixture(),hooks=[];f.state.drafts.a='提交原文';const sending=f.controller.send('a',{onResult:(result,context)=>hooks.push(['result',context]),onRejected:()=>hooks.push(['rejected'])});
 f.calls[0].reject(new Error('网络中断'));await until(()=>f.calls.length===2);assert.equal(f.calls[1].url,'/conversations/a/send-requests/request-1');assert.equal(f.calls[1].body,undefined);
 f.state.drafts.a='查询期间的新输入';f.calls[1].resolve(receipt(f.calls[0]));assert.equal(await sending,true);assert.equal(f.calls.length,2);assert.equal(f.state.drafts.a,'查询期间的新输入');assert.equal(f.state.failedBundles.a,undefined);assert.equal(hooks.length,1);assert.equal(hooks[0][0],'result');assert.equal(hooks[0][1].reconciled,true);
});
test('missing receipt keeps the original identity and only explicit retry may POST after another lookup',async()=>{
 const f=fixture();f.state.drafts.a='重试原文';f.state.attachments.a=[attachment('img')];f.state.replyTo.a='quoted';
 const first=f.controller.send('a');f.calls[0].reject(new Error('timeout'));await until(()=>f.calls.length===2);f.calls[1].resolve(null);assert.equal(await first,false);
 assert.equal(f.state.drafts.a,'重试原文');assert.deepEqual(f.state.attachments.a.map(item=>item.id),['img']);assert.equal(f.state.replyTo.a,'quoted');assert.equal(f.state.failedBundles.a[0].classification,'unknown');assert.equal(f.calls.length,2);
 f.state.drafts.a='另一个草稿';f.state.attachments.a=[attachment('new')];f.state.replyTo.a='quoted-2';
 const retry=f.controller.retry('a','request-1');assert.equal(f.calls.length,3);assert.equal(f.calls[2].body,undefined);f.calls[2].resolve(null);await until(()=>f.calls.length===4);
 assert.equal(f.calls[3].body.requestId,'request-1');assert.deepEqual(f.calls[3].body,f.calls[0].body);assert.equal(f.state.drafts.a,'另一个草稿');f.calls[3].resolve(receipt(f.calls[3]));assert.equal(await retry,true);assert.equal(f.state.replyTo.a,'quoted-2');assert.deepEqual(f.state.attachments.a.map(item=>item.id),['new']);
});
test('a persisted failed Channel send stays failed and requires an explicit new attempt',async()=>{
 const f=fixture({channel:true});f.state.drafts.a='渠道内容';const first=f.controller.send('a');f.calls[0].resolve(receipt(f.calls[0],{status:'failed',error:'外部投递失败'}));assert.equal(await first,false);
 assert.equal(f.state.drafts.a,'');assert.equal(f.state.failedText.a,undefined);assert.equal(f.state.failedBundles.a[0].persisted,true);assert.equal(f.state.failedBundles.a[0].classification,'delivery-failed');
 assert.equal(await f.controller.retry('a','request-1'),false);assert.equal(f.calls.length,1);
 const retry=f.controller.retry('a','request-1',{newAttempt:true});assert.equal(f.calls[1].body,undefined);f.calls[1].resolve(null);await until(()=>f.calls.length===3);assert.equal(f.calls[2].body.requestId,'request-2');f.calls[2].resolve(receipt(f.calls[2]));assert.equal(await retry,true);
});
test('readonly reconciliation clears only an unchanged restored draft and never posts',async()=>{
 const f=fixture();f.state.drafts.a='原文';const first=f.controller.send('a');f.calls[0].reject(new Error('offline'));await until(()=>f.calls.length===2);f.calls[1].resolve(null);await first;
 const reconciling=f.controller.reconcileSend('a','request-1');assert.equal(f.calls[2].body,undefined);f.calls[2].resolve(receipt(f.calls[0]));assert.ok(await reconciling);assert.equal(f.state.drafts.a,'');assert.equal(f.state.failedBundles.a,undefined);assert.equal(f.calls.filter(call=>call.body).length,1);
});
test('full bundle fingerprint changes for ordered attachments, mentions, quote or sender',async()=>{
 const f=fixture();f.state.drafts.a='@角色';f.state.attachments.a=[attachment('one'),attachment('two')];f.state.replyTo.a='quoted';
 const first=f.controller.send('a');f.calls[0].reject(new Error('offline'));await until(()=>f.calls.length===2);f.calls[1].resolve(null);await first;
 f.state.attachments.a=[attachment('two'),attachment('one')];f.state.replyTo.a='quoted-2';const next=f.controller.send('a');assert.equal(f.calls.length,3,'a different explicit bundle is a new request, not the old unknown retry');assert.equal(f.calls[2].body.requestId,'request-2');assert.deepEqual(f.calls[2].body.attachmentIds,['two','one']);assert.equal(f.calls[2].body.replyToMessageId,'quoted-2');f.calls[2].resolve(receipt(f.calls[2]));assert.equal(await next,true);
 assert.equal(f.state.failedBundles.a[0].requestId,'request-1','the earlier unknown bundle remains inspectable');
});
test('lookup failure does not blind resend and presentation hook failure cannot lose accepted input',async()=>{
 const f=fixture();f.state.drafts.a='原文';const first=f.controller.send('a',{onPrepared(){throw Error('animation failed')},onResult:async()=>{throw Error('render failed')}});await until(()=>f.calls.length===1);f.calls[0].reject(new Error('offline'));await until(()=>f.calls.length===2);f.calls[1].reject(new Error('lookup offline'));await first;assert.equal(f.calls.length,2);
 const retry=f.controller.retry('a','request-1');f.calls[2].reject(new Error('lookup still offline'));assert.equal(await retry,false);assert.equal(f.calls.length,3);assert.equal(f.state.failedBundles.a[0].requestId,'request-1');
});
test('valid persisted receipts prevent restoration even before a refreshed capability snapshot arrives',async()=>{
 const f=fixture({channel:true,capabilities:{}});f.state.drafts.a='已受理';const sending=f.controller.send('a');f.calls[0].resolve(receipt(f.calls[0],{status:'failed',error:'投递失败'}));assert.equal(await sending,false);assert.equal(f.state.drafts.a,'');assert.equal(f.state.failedBundles.a[0].persisted,true);assert.equal(f.calls.length,1);
});

test('malformed or foreign receipt identities are never adopted as persistence',async()=>{
 for(const invalid of [extra=>({...extra,conversationId:'foreign'}),extra=>({...extra,requestId:'another-request'}),extra=>({...extra,messageIds:[]}),extra=>({...extra,messages:[message('accepted','other')]})]){
  const f=fixture();f.state.drafts.a='不可丢失';const send=f.controller.send('a');f.calls[0].resolve(invalid(receipt(f.calls[0])));await until(()=>f.calls.length===2);f.calls[1].resolve(null);assert.equal(await send,false);assert.equal(f.state.drafts.a,'不可丢失');assert.equal(f.state.failedBundles.a[0].classification,'unknown');assert.equal(f.calls.length,2);
 }
});
test('a capability-less server is never probed for receipts and unsupported quotes do not clear draft input',async()=>{
 const f=fixture({capabilities:{}});f.state.drafts.a='不应丢失';f.state.replyTo.a='quoted';assert.equal(await f.controller.send('a'),false);assert.equal(f.calls.length,0);assert.equal(f.state.drafts.a,'不应丢失');
 delete f.state.replyTo.a;const sending=f.controller.send('a');f.calls[0].reject(new Error('offline'));await sending;assert.equal(f.calls.length,1);assert.equal(await f.controller.reconcileSend('a','request-1'),null);assert.equal(f.calls.length,1);
});
test('foreign attachment descriptors are rejected before clearing the conversation bundle',async()=>{
 const f=fixture();f.state.attachments.a=[attachment('foreign','b')];f.state.drafts.a='保留';assert.equal(await f.controller.send('a'),false);assert.equal(f.calls.length,0);assert.equal(f.state.drafts.a,'保留');assert.equal(f.state.attachments.a.length,1);
});
test('refresh and asynchronous presentation failure after persistence do not restore accepted input',async()=>{
 const state=reactive(initialConversationState()),source={capabilities:{messageSendReceiptsV1:true},characters:[],conversations:[{id:'a',channel:'desktop',participantIds:[],kind:'direct'}]},calls=[];
 const controller=createConversationController({state,getSnapshot:()=>source,request:(url,body)=>new Promise(resolve=>calls.push({url,body,resolve})),refresh:async()=>{throw Error('refresh failed')},requestId:()=> 'req'});
 state.drafts.a='已提交';const sending=controller.send('a',{onPrepared:async()=>{throw Error('prepare failed')},onResult:async()=>{throw Error('render failed')}});await until(()=>calls.length===1);calls[0].resolve(receipt(calls[0]));assert.equal(await sending,true);assert.equal(state.drafts.a,'');assert.equal(state.failedBundles.a,undefined);assert.equal(calls.length,1);
});

test('opaque attachment IDs survive failure even without UI descriptors and cannot be dropped by recovery',async()=>{
 const f=fixture();const sending=f.controller.send('a',{attachmentIds:['opaque-image']});f.calls[0].reject(new Error('offline'));await until(()=>f.calls.length===2);f.calls[1].resolve(null);await sending;
 assert.deepEqual(f.state.failedBundles.a[0].attachmentIds,['opaque-image']);assert.equal(f.state.failedBundles.a[0].restoredToDraft,false);assert.equal(f.controller.recover('a','request-1'),false);assert.equal(f.state.failedBundles.a.length,1);
 const retry=f.controller.retry('a','request-1');f.calls[2].resolve(null);await until(()=>f.calls.length===4);assert.deepEqual(f.calls[3].body.attachmentIds,['opaque-image']);assert.equal(f.calls[3].body.requestId,'request-1');f.calls[3].resolve(receipt(f.calls[3]));assert.equal(await retry,true);
});

test('SSE authority arriving while a failed receipt lookup is pending prevents restoring accepted input',async()=>{
 const f=fixture(),hooks=[];f.state.drafts.a='同一请求';const send=f.controller.send('a',{onResult:(receipt,context)=>hooks.push({receipt,context}),onRejected:()=>hooks.push({rejected:true})});
 f.calls[0].reject(new Error('POST connection lost'));await until(()=>f.calls.length===2);
 f.source.messages.push(message('from-sse','a',{requestId:f.calls[0].body.requestId}));f.calls[1].reject(new Error('receipt lookup lost'));
 assert.equal(await send,true);assert.equal(f.state.drafts.a,'');assert.equal(f.state.failedBundles.a,undefined);assert.equal(f.calls.length,2);assert.equal(hooks.length,1);assert.deepEqual(hooks[0].receipt.messageIds,['from-sse']);assert.equal(hooks[0].receipt.status,'delivered');assert.equal(hooks[0].context.reconciled,true);
});
test('SSE before the HTTP failure is accepted directly, with current typing preserved and no transport retry',async()=>{
 const f=fixture();f.state.drafts.a='原始内容';const send=f.controller.send('a');f.state.drafts.a='后续内容';f.state.attachments.a=[attachment('new')];f.state.replyTo.a='quoted-2';
 f.source.messages.push(message('from-sse','a',{requestId:f.calls[0].body.requestId}));f.calls[0].reject(new Error('HTTP lost'));assert.equal(await send,true);
 assert.equal(f.calls.length,1);assert.equal(f.state.drafts.a,'后续内容');assert.deepEqual(f.state.attachments.a.map(item=>item.id),['new']);assert.equal(f.state.replyTo.a,'quoted-2');assert.equal(f.state.failedBundles.a,undefined);
});
test('a failed or unconfirmed Channel SSE message keeps its actual delivery state rather than becoming delivered',async()=>{
 for(const status of ['failed','sending','accepted']){
  const f=fixture({channel:true}),results=[];f.state.drafts.a='渠道请求';const send=f.controller.send('a',{onResult:result=>results.push(result)});
  f.calls[0].reject(new Error('HTTP lost'));await until(()=>f.calls.length===2);f.source.messages.push(message('channel-sse','a',{requestId:f.calls[0].body.requestId,status,error:status==='failed'?'平台拒绝':undefined,sender:{type:'character',id:'role',name:'角色'}}));f.calls[1].reject(new Error('GET lost'));
  assert.equal(await send,status!=='failed');assert.equal(f.state.drafts.a,'');assert.equal(results[0].status,status);assert.equal(results[0].messages[0].status,status);assert.equal(f.calls.length,2);
  if(status==='failed'){assert.equal(f.state.failedBundles.a[0].classification,'delivery-failed');assert.equal(f.state.failedBundles.a[0].persisted,true);assert.equal(f.state.failedText.a,undefined);}else assert.equal(f.state.failedBundles.a,undefined);
 }
});
test('foreign request identities, local echoes and text matching in snapshot cannot prove persistence',async()=>{
 for(const extra of [{requestId:'different'}, {requestId:'request-1',conversationId:'b'}, {requestId:'request-1',localPending:true}, {requestId:'request-1',id:'client:request-1'}]){
  const f=fixture();f.state.drafts.a='相同文本';const send=f.controller.send('a');f.source.messages.push(message('looks-same','a',{text:'相同文本',...extra}));f.calls[0].reject(new Error('offline'));await until(()=>f.calls.length===2);f.calls[1].reject(new Error('lookup offline'));assert.equal(await send,false);assert.equal(f.state.drafts.a,'相同文本');assert.equal(f.state.failedBundles.a[0].classification,'unknown');
 }
});
test('a matching persisted receipt attached to an HTTP error overrides transport failure without unsent restoration',async()=>{
 const f=fixture({channel:true}),results=[];f.state.drafts.a='已受理的内容';const send=f.controller.send('a',{onResult:result=>results.push(result)});
 f.calls[0].reject(Object.assign(new Error('external delivery failed'),{status:502,receipt:receipt(f.calls[0],{status:'failed',error:'平台拒绝'})}));assert.equal(await send,false);assert.equal(f.calls.length,1);assert.equal(f.state.drafts.a,'');assert.equal(results[0].acceptance,'persisted');assert.equal(f.state.failedBundles.a[0].persisted,true);assert.equal(f.state.failedText.a,undefined);
});
test('not-persisted and malformed error receipts do not masquerade as accepted messages',async()=>{
 for(const bad of [result=>({...result,acceptance:'not-persisted'}),result=>({...result,requestId:'wrong'}),result=>({...result,conversationId:'wrong'}),result=>({...result,messages:{}})]){
  const f=fixture();f.state.drafts.a='仍未受理';const send=f.controller.send('a');f.calls[0].reject(Object.assign(new Error('rejected'),{status:400,receipt:bad(receipt(f.calls[0]))}));assert.equal(await send,false);assert.equal(f.calls.length,1);assert.equal(f.state.drafts.a,'仍未受理');assert.equal(f.state.failedBundles.a[0].classification,'rejected');assert.equal(f.state.failedBundles.a[0].persisted,false);
 }
});

test('receipt reconciliation never clears a new draft intent even when editing returns to the same bundle values',async()=>{
 const f=fixture();f.state.drafts.a='同一正文';f.state.attachments.a=[attachment('same')];f.state.replyTo.a='quoted';const send=f.controller.send('a');f.calls[0].reject(new Error('offline'));await until(()=>f.calls.length===2);f.calls[1].resolve(null);await send;
 assert.equal(f.state.failedBundles.a[0].restorationRevision,0);f.controller.touchDraft('a');f.state.drafts.a='修改过';f.controller.touchDraft('a');f.state.drafts.a='同一正文';
 const checking=f.controller.reconcileSend('a','request-1');f.calls[2].resolve(receipt(f.calls[0]));await checking;
 assert.equal(f.state.drafts.a,'同一正文');assert.deepEqual(f.state.attachments.a.map(item=>item.id),['same']);assert.equal(f.state.replyTo.a,'quoted');assert.equal(f.state.failedBundles.a,undefined);
});
test('a sender selection change counts as new intent without requiring different text',async()=>{
 const f=fixture({channel:true});f.state.drafts.a='保持';const send=f.controller.send('a');f.calls[0].reject(new Error('offline'));await until(()=>f.calls.length===2);f.calls[1].resolve(null);await send;
 f.controller.touchDraft('a');const retry=f.controller.retry('a','request-1');f.calls[2].resolve(receipt(f.calls[0]));assert.equal(await retry,true);assert.equal(f.state.drafts.a,'保持');assert.equal(f.calls.length,3);
});
test('clearing the composer while a request is unknown is respected rather than overwritten by failure recovery',async()=>{
 const f=fixture();f.state.drafts.a='原始输入';const send=f.controller.send('a');f.controller.touchDraft('a');f.state.drafts.a='';f.calls[0].reject(new Error('offline'));await until(()=>f.calls.length===2);f.calls[1].resolve(null);await send;
 assert.equal(f.state.drafts.a,'');assert.equal(f.state.failedBundles.a[0].restoredToDraft,false);assert.equal(f.state.failedText.a,'原始输入');
});
test('default recovery never combines failed bundles from different channel sender identities',async()=>{
 const f=fixture({channel:true});f.source.characters.push({id:'other',name:'其他角色'});f.source.conversations[0].participantIds=['role','other'];
 f.state.drafts.a='角色一内容';const one=f.controller.send('a',{characterId:'role'});f.state.drafts.a='角色二内容';f.calls[0].reject(Object.assign(new Error('rejected'),{status:400}));await one;
 const two=f.controller.send('a',{characterId:'other'});f.state.drafts.a='当前新输入';f.calls[1].reject(Object.assign(new Error('rejected'),{status:400}));await two;
 assert.equal(f.state.failedBundles.a.length,2);assert.equal(f.controller.recover('a'),false);assert.equal(f.state.drafts.a,'当前新输入');assert.equal(f.state.failedBundles.a.length,2);assert.match(f.controller.errorFor('a'),/不同发送角色/);
});

test('persisted input with a dispatch error reports the model failure without restoring an unsent draft',async()=>{
 const f=fixture();f.state.drafts.a='已经保存的用户输入';const sending=f.controller.send('a');f.calls[0].resolve(receipt(f.calls[0],{dispatchError:{code:'PREPARE_FAILED',message:'角色处理准备失败'}}));
 assert.equal(await sending,false);assert.equal(f.state.drafts.a,'');assert.equal(f.state.failedBundles.a,undefined);assert.equal(f.controller.errorFor('a'),'角色处理准备失败');
});
