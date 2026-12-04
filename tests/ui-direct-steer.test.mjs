import test from 'node:test';
import assert from 'node:assert/strict';
import {initialConversationState,createConversationController} from '../src/ui/conversation-state.mjs';
import {directInputPolicy,mergeDirectInputs,receiptDirectInput,directInputForMessage,directInputLabel,isPrimaryDirect} from '../src/ui/direct-input-state.mjs';
const later=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return{promise,resolve,reject}};
const tick=async()=>{for(let i=0;i<10;i++)await Promise.resolve()};
const date='2026-11-07T01:00:00Z';
const input=(requestId='req1',status='queued',extra={})=>({id:'input-'+requestId,conversationId:'a',requestId,messageId:'message-'+requestId,characterId:'role',strategy:'steer',status,createdAt:date,updatedAt:date,...extra});
function fixture({active=true,cap=true,refresh=async()=>{}}={}){
 const state=initialConversationState(),calls=[];let seq=0;
 const snapshot={capabilities:{directChatSteerV1:cap,messageSendReceiptsV1:true,messageReferencesV1:true},characters:[{id:'role',name:'角色'}],conversations:[{id:'a',channel:'desktop',kind:'direct',participantIds:['role']},{id:'b',channel:'desktop',kind:'direct',participantIds:['other']}],messages:[{id:'quote',conversationId:'a',status:'delivered',sender:{type:'character'}}],activity:active?[{conversationId:'a',characterId:'role',runId:'run'}]:[],pending:[]};
 const controller=createConversationController({state,getSnapshot:()=>snapshot,request:(url,body)=>{const task=later();calls.push({url,body,...task});return task.promise},refresh,requestId:()=>`req${++seq}`});
 const receipt=(call,status='queued')=>({conversationId:'a',requestId:call.body.requestId,acceptance:'persisted',messageIds:['message-'+call.body.requestId],messages:[],status:'accepted',directInput:input(call.body.requestId,status)});
 return{state,snapshot,calls,controller,receipt};
}
test('busy main private text uses steer and a visual preparation promise never gates HTTP',async()=>{
 const f=fixture();f.state.drafts.a='补充';let prepared;const send=f.controller.send('a',{onPrepared:value=>{prepared=value;return new Promise(()=>{})}});
 assert.equal(f.calls.length,1);assert.equal(prepared.payload.strategy,'steer');assert.equal(f.calls[0].body.strategy,'steer');assert.equal(f.state.sending.a,true);f.calls[0].resolve(f.receipt(f.calls[0]));assert.equal(await send,true);assert.equal(f.state.sending.a,false);
});
test('persisted fast receipt releases HTTP before refresh; old finally cannot unlock next HTTP',async()=>{
 const gate=later(),f=fixture({refresh:()=>gate.promise});f.state.drafts.a='第一条';const first=f.controller.send('a');f.calls[0].resolve(f.receipt(f.calls[0]));await tick();assert.equal(f.state.sending.a,false);
 f.state.drafts.a='第二条';const second=f.controller.send('a');assert.equal(f.calls.length,2);assert.equal(f.state.sending.a,true);gate.resolve();await first;assert.equal(f.state.sending.a,true,'first finally does not release second');f.calls[1].resolve(f.receipt(f.calls[1]));await second;assert.equal(f.state.sending.a,false);
});
test('only one concurrent HTTP per conversation, other conversation remains independent',async()=>{
 const f=fixture();f.state.drafts.a='A';const one=f.controller.send('a');f.state.drafts.a='A2';assert.equal(await f.controller.send('a'),false);f.state.drafts.b='B';const two=f.controller.send('b');assert.equal(f.calls.length,2);f.calls[0].resolve(f.receipt(f.calls[0]));f.calls[1].reject(Object.assign(Error('rejected'),{status:400}));await Promise.all([one,two]);assert.equal(f.state.drafts.a,'A2');assert.equal(f.state.drafts.b,'B');
});
test('idle main direct still uses steer; groups and Channel never do',async()=>{
 for(const variant of ['idle','group','channel']){const f=fixture({active:false});if(variant==='group')f.snapshot.conversations[0].kind='group';if(variant==='channel')f.snapshot.conversations[0].channel='qq';f.state.drafts.a='正文';const promise=f.controller.send('a');assert.equal(f.calls[0].body.strategy,variant==='idle'?'steer':undefined);f.calls[0].resolve(f.receipt(f.calls[0]));await promise;}
});
test('unsupported busy server and history are rejected before clearing or POST',async()=>{
 const f=fixture({cap:false});f.state.drafts.a='保留';assert.equal(await f.controller.send('a'),false);assert.equal(f.calls.length,0);assert.equal(f.state.drafts.a,'保留');assert.match(f.controller.errorFor('a'),/不支持/);f.snapshot.capabilities.directChatSteerV1=true;f.snapshot.conversations[0].active=false;assert.equal(await f.controller.send('a'),false);assert.equal(f.calls.length,0);
});
test('busy attachment rejection preserves exact text, descriptors and quote before animation',async()=>{
 const f=fixture();f.state.drafts.a='原文';const media={id:'file1',conversationId:'a',name:'photo.png',kind:'image'};f.state.attachments.a=[media];f.state.replyTo.a='quote';let prepared=false;assert.equal(await f.controller.send('a',{onPrepared:()=>prepared=true}),false);assert.equal(prepared,false);assert.equal(f.calls.length,0);assert.equal(f.state.drafts.a,'原文');assert.deepEqual(f.state.attachments.a,[media]);assert.equal(f.state.replyTo.a,'quote');assert.match(f.controller.errorFor('a'),/附件/);
});
test('a busy server advertising private batching accepts attachments and their quote immediately',async()=>{
 const f=fixture();f.snapshot.capabilities.privateInputBatchV1=true;f.state.drafts.a='附图';
 f.state.attachments.a=[{id:'file1',conversationId:'a',name:'photo.png',kind:'image'}];f.state.replyTo.a='quote';
 const sent=f.controller.send('a');assert.deepEqual(f.calls[0].body.attachmentIds,['file1']);assert.equal(f.calls[0].body.replyToMessageId,'quote');
 f.calls[0].resolve(f.receipt(f.calls[0]));assert.equal(await sent,true);
});
test('idle attachments use normal steer envelope; server busy race restores full bundle',async()=>{
 const f=fixture({active:false});f.state.drafts.a='正文';f.state.attachments.a=[{id:'file1',conversationId:'a',name:'photo.png',kind:'image'}];f.state.replyTo.a='quote';const promise=f.controller.send('a');assert.deepEqual(f.calls[0].body.attachmentIds,['file1']);assert.equal(f.calls[0].body.replyToMessageId,'quote');f.calls[0].reject(Object.assign(Error('运行中暂不支持附件'),{status:400,code:'DIRECT_STEER_ATTACHMENTS_UNSUPPORTED'}));await promise;assert.equal(f.state.drafts.a,'正文');assert.equal(f.state.attachments.a[0].id,'file1');assert.equal(f.state.replyTo.a,'quote');assert.equal(f.calls.length,1);
});
test('receipt queue closes the stale-snapshot busy attachment gap',async()=>{
 const f=fixture({active:false});f.state.drafts.a='first';const first=f.controller.send('a');f.calls[0].resolve(f.receipt(f.calls[0]));await first;f.state.drafts.a='with file';f.state.attachments.a=[{id:'x',conversationId:'a'}];assert.equal(await f.controller.send('a'),false);assert.equal(f.calls.length,1);assert.equal(f.state.drafts.a,'with file');
});
test('unknown does not resend from restored draft or retry; query uses original request ID',async()=>{
 const f=fixture();f.state.drafts.a='结果未知';const promise=f.controller.send('a');f.calls[0].reject(Error('network lost'));await tick();assert.equal(f.calls.length,2);assert.match(f.calls[1].url,/send-requests\/req1$/);f.calls[1].resolve(null);await promise;assert.equal(f.state.failedBundles.a[0].classification,'unknown');assert.equal(await f.controller.send('a'),false);assert.equal(await f.controller.retry('a','req1'),false);assert.equal(f.calls.length,2);const query=f.controller.reconcileSend('a','req1');assert.match(f.calls[2].url,/send-requests\/req1$/);f.calls[2].resolve(f.receipt(f.calls[0],'unknown'));await query;assert.equal(f.state.failedBundles.a,undefined);assert.equal(f.calls.filter(call=>call.body).length,1);
});
test('failed response preserves newly edited quote/text/media instead of overwriting them',async()=>{
 const f=fixture();f.state.drafts.a='old';const promise=f.controller.send('a');f.controller.touchDraft('a');f.state.drafts.a='new';f.state.replyTo.a='new-quote';f.state.attachments.a=[{id:'new-file'}];f.calls[0].reject(Object.assign(Error('too large'),{status:400}));await promise;assert.equal(f.state.drafts.a,'new');assert.equal(f.state.replyTo.a,'new-quote');assert.equal(f.state.attachments.a[0].id,'new-file');assert.equal(f.state.failedBundles.a[0].text,'old');
});
test('policy excludes ambiguous duplicates and account/group identities; capability must be true',()=>{
 const f=fixture();assert.equal(isPrimaryDirect(f.snapshot,'a'),true);f.snapshot.conversations.push({...f.snapshot.conversations[0],id:'duplicate'});assert.equal(isPrimaryDirect(f.snapshot,'a'),false);f.snapshot.conversations[2].active=false;assert.equal(isPrimaryDirect(f.snapshot,'a'),true);f.snapshot.capabilities.directChatSteerV1='true';assert.equal(directInputPolicy(f.snapshot,'a').supported,false);
});
test('all queue states retain distinct labels; no state claims a bot reply',()=>{
 const states=['queued','sending','accepted','admitted','unconsumed','failed','unknown','cancelled'];assert.equal(new Set(states.map(status=>directInputLabel(input('r',status)))).size,8);for(const status of states)assert.doesNotMatch(directInputLabel(input('r',status)),/已回复|回复完成/);
});
test('stale snapshot cannot roll back queried state, different conversations stay isolated',()=>{
 const newer=input('r','admitted',{updatedAt:'2026-11-07T01:00:01Z'}),old=input('r');const merged=mergeDirectInputs([newer],[old]);assert.equal(merged[0].status,'admitted');assert.equal(directInputForMessage(merged,{id:old.messageId,conversationId:'other',requestId:'r'}),undefined);assert.equal(directInputForMessage(merged,{id:old.messageId,conversationId:'a',requestId:'wrong'}),undefined);assert.equal(directInputForMessage(merged,{id:'local','conversationId':'a',requestId:'r'}).status,'admitted');
});
test('malformed/cross-conversation receipts do not create queue status',()=>{
 for(const patch of [{conversationId:'other'},{requestId:'foreign'},{messageId:'foreign'},{strategy:'bad'},{status:'replied'},{updatedAt:'bad'}]){const receipt={acceptance:'persisted',conversationId:'a',requestId:'r',messageIds:['message-r'],directInput:input('r','queued',patch)};assert.equal(receiptDirectInput(receipt),null);}assert.equal(receiptDirectInput({acceptance:'not-persisted',directInput:input()}),null);
});

test('same-millisecond admitted evidence survives stale progress in either merge order',()=>{
 for(const status of ['queued','sending','accepted','unknown']){const admitted=input('r','admitted');assert.equal(mergeDirectInputs([admitted],[input('r',status)])[0].status,'admitted');assert.equal(mergeDirectInputs([input('r',status)],[admitted])[0].status,'admitted');}
});
test('same-millisecond terminal/unknown evidence survives stale snapshots, without ranking new run phases',()=>{
 for(const status of ['failed','unconsumed','cancelled','unknown'])assert.equal(mergeDirectInputs([input('r',status)],[input('r','accepted')])[0].status,status);
 const later=input('r','queued',{updatedAt:'2026-11-07T01:00:01Z',runId:'next-run'});assert.equal(mergeDirectInputs([input('r','sending')],[later])[0].status,'queued');
 assert.equal(mergeDirectInputs([input('r','unknown')],[input('r','admitted')])[0].status,'admitted');
});

test('SSE persistence and queue admission before a lost HTTP response reconcile together',async()=>{
 const f=fixture();f.state.drafts.a='snapshot confirmed';const promise=f.controller.send('a');f.snapshot.messages.push({id:'message-req1',conversationId:'a',requestId:'req1',status:'delivered',sender:{type:'human'}});f.snapshot.directInputs=[input('req1','admitted')];f.calls[0].reject(Error('lost HTTP'));assert.equal(await promise,true);assert.equal(f.calls.length,1);assert.equal(f.state.drafts.a,'');assert.equal(f.state.failedBundles.a,undefined);assert.equal(f.controller.errorFor('a'),'');
});
