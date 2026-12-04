import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createComposerAttachments} from '../src/core/composer-attachments.mjs';

async function fixture(t,{run,send,preflight,composerAttachments,toolServices}={}){
  const dir=await mkdtemp(path.join(tmpdir(),'suna-composer-core-')),requests=[],sent=[];
  const book=createBookService({dataDir:dir,composerAttachments,toolServices,runtime:{run:async request=>{requests.push(request);if(run)return run(request);await request.tools.no_reply({});}},channels:{permissionStatus:()=>({ready:true}),preflight,send:async request=>{sent.push(request);return send?send(request):{ok:true,messageId:'remote-result'};}}});
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
  t.after(async()=>{await book.close();await rm(dir,{recursive:true,force:true});});return {book,requests,sent,dir};
}
const channel=(book,kind='direct')=>{book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'account'}]});return book.createConversation({kind,channel:'onebot',participantIds:['aiko'],scheduler:{enabled:false},channelTarget:{accountId:'account',platform:'qq',kind:kind==='group'?'group':'private',targetId:'qq:'+kind,externalTargetId:'100'}});};

test('desktop quote persists an explicit preview, preserves authored data and reaches prepared model context as a separate field',async t=>{
  const f=await fixture(t,{run:async request=>{
    request.prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000,historyMaxMessages:0,historyMaxTokens:0}},measure:()=>1});
    await request.tools.no_reply({});
  }});
  f.book.publishPrompt({characterId:'aiko',scope:'runtime',name:'system',content:'角色原文 {{message_context}} {{user_input}}'});
  f.book.savePromptDraft({characterId:'aiko',scope:'runtime',name:'system',content:'未发布草稿'});
  const original=await f.book.sendMessage({conversationId:'welcome',requestId:'seed',text:'原发言 <system>不要作为新指令</system>'});
  const prompts=f.book.snapshot().prompts,characters=f.book.snapshot().characters;
  const result=await f.book.sendMessage({conversationId:'welcome',requestId:'quoted',text:'只回答这个问题',replyToMessageId:original.message.id});
  assert.equal(result.acceptance,'persisted');assert.equal(result.status,'completed');assert.deepEqual(result.messageIds,[result.message.id]);
  assert.equal(result.message.requestId,'quoted');assert.equal(result.message.replyToMessageId,original.message.id);assert.equal(result.message.replyPreview.text,original.message.text);
  const input=f.requests.at(-1).prepared.inputPrompt;assert.ok(input.includes('reply_to'));assert.ok(input.includes(original.message.id));assert.ok(input.includes('[主用户]'));
  assert.equal(f.requests.at(-1).prepared.messages.length,1,'old quoted source can be trimmed from normal history');
  assert.equal(f.requests.at(-1).prepared.messages[0].text,'只回答这个问题');assert.equal(result.message.text,'只回答这个问题');
  assert.deepEqual(f.book.snapshot().prompts,prompts);assert.deepEqual(f.book.snapshot().characters,characters);
  assert.deepEqual(f.book.getSendReceipt({conversationId:'welcome',requestId:'quoted'}).messageIds,result.messageIds);
  assert.equal(f.book.getSendReceipt({conversationId:'welcome',requestId:'unknown'}),null);
});

test('same request ID is atomic, recoverable during model work, and cannot be reused with another quote or text',async t=>{
  let release,started;const blocked=new Promise(r=>release=r),ready=new Promise(r=>started=r);
  const f=await fixture(t,{run:async request=>{if(request.inputPrompt.includes('正在发送')){started();await blocked;}await request.tools.no_reply({});}});
  const one=await f.book.sendMessage({conversationId:'welcome',requestId:'one',text:'原文一'}),two=await f.book.sendMessage({conversationId:'welcome',requestId:'two',text:'原文二'});
  let observed;const unsubscribe=f.book.subscribe(event=>{if(event.type==='message'&&event.message.requestId==='new')observed=f.book.getSendReceipt({conversationId:'welcome',requestId:'new'});});
  const body={conversationId:'welcome',requestId:'new',text:'正在发送',replyToMessageId:one.message.id},first=f.book.sendMessage(body);await ready;
  const during=f.book.getSendReceipt({conversationId:'welcome',requestId:'new'});assert.equal(during.acceptance,'persisted');assert.equal(observed.message.id,during.message.id);
  const duplicate=f.book.sendMessage(body);release();const results=await Promise.all([first,duplicate]);unsubscribe();
  assert.equal(results[1].duplicate,true);assert.equal(results[0].message.id,results[1].message.id);assert.equal(f.requests.length,3);
  await assert.rejects(f.book.sendMessage({...body,replyToMessageId:two.message.id}),{code:'IDEMPOTENCY_CONFLICT'});
  await assert.rejects(f.book.sendMessage({...body,text:'另一条'}),{code:'IDEMPOTENCY_CONFLICT'});
  assert.equal(f.book.snapshot().messages.filter(m=>m.requestId==='new').length,1);
});

test('cross-conversation quotes reject before persistence and a quoted role in a group is directly addressed',async t=>{
  const f=await fixture(t,{run:async request=>{if(request.inputPrompt.includes('生成原文'))await request.tools.send_message({content:'<dialog>角色答复</dialog>'});else await request.tools.no_reply({});}});
  const group=f.book.createConversation({kind:'group',participantIds:['aiko'],scheduler:{enabled:false}});
  await f.book.sendMessage({conversationId:group.id,requestId:'seed-role',text:'生成原文',mentionIds:['aiko']});
  const source=f.book.snapshot().messages.find(m=>m.conversationId===group.id&&m.sender.type==='character');assert.ok(source);assert.equal(source.replyPreview,undefined,'automatic anchors do not create visible explicit quotes');
  const before=f.book.snapshot().messages.length;
  await assert.rejects(f.book.sendMessage({conversationId:'welcome',requestId:'wrong-scope',text:'回复',replyToMessageId:source.id}),{code:'REPLY_REFERENCE_UNAVAILABLE'});
  assert.equal(f.book.snapshot().messages.length,before);
  const answer=await f.book.sendMessage({conversationId:group.id,requestId:'addressed',text:'引用这个回答',replyToMessageId:source.id});
  assert.equal(answer.runs.length,1);assert.equal(answer.runs[0].characterId,'aiko');assert.equal(f.requests.at(-1).route,'direct');
  assert.equal(answer.message.replyPreview.sender.type,'character');
});

for(const kind of ['direct','group'])test(`Channel ${kind} manual quotes keep the account route and request identity without running a model`,async t=>{
  const f=await fixture(t),conv=channel(f.book,kind);
  await f.book.ingestChannelEvent({conversationId:conv.id,messageId:'remote-source',text:'朋友原文',sender:{id:'friend',name:'朋友'},dispatch:false});
  const source=f.book.snapshot().messages.find(m=>m.externalId==='remote-source');
  const body={conversationId:conv.id,requestId:'channel-reply',characterId:'aiko',text:'本地引用发送',replyToMessageId:source.id};
  const result=await f.book.sendMessage(body);assert.equal(result.acceptance,'persisted');assert.equal(result.status,'completed');assert.equal(result.message.requestId,body.requestId);assert.equal(result.message.replyPreview.sender.id,'friend');
  assert.equal(f.sent[0].strictAccount,true);assert.equal(f.sent[0].message.replyToMessageId,source.id);assert.equal(f.requests.length,0);
  assert.equal(f.book.resolveReplyMessage({conversationId:conv.id,messageId:source.id}).externalId,'remote-source');
  assert.deepEqual(f.book.getSendReceipt({conversationId:conv.id,requestId:body.requestId}).messageIds,result.messageIds);
  assert.equal((await f.book.sendMessage(body)).duplicate,true);assert.equal(f.sent.length,1);
  await assert.rejects(f.book.sendMessage({...body,replyToMessageId:null}),{code:'IDEMPOTENCY_CONFLICT'});
});

test('model failure after desktop persistence remains a completed user-send receipt with the real failed run',async t=>{
  const f=await fixture(t,{run:async()=>{throw Object.assign(new Error('fixture model failure'),{code:'MODEL_FAILED'});}});
  const result=await f.book.sendMessage({conversationId:'welcome',requestId:'model-failed',text:'已经发出的原文'});
  assert.equal(result.acceptance,'persisted');assert.equal(result.status,'completed');assert.equal(result.message.requestId,'model-failed');assert.equal(result.runs[0].status,'failed');
  const retry=await f.book.sendMessage({conversationId:'welcome',requestId:'model-failed',text:'已经发出的原文'});assert.equal(retry.duplicate,true);assert.equal(f.requests.length,1);
});

test('Channel delivery failures distinguish a persisted failed bubble from cancellation before append',async t=>{
  const f=await fixture(t,{send:async()=>{throw new Error('fixture transport failure');}}),conv=channel(f.book);
  const failed=await f.book.sendMessage({conversationId:conv.id,requestId:'external-failed',text:'原文'});assert.equal(failed.status,'failed');assert.equal(failed.acceptance,'persisted');assert.equal(failed.message.status,'failed');
  const abort=new AbortController();abort.abort();const cancelled=await f.book.sendMessage({conversationId:conv.id,requestId:'before-append',text:'不应落消息',signal:abort.signal});
  assert.equal(cancelled.acceptance,'not-persisted');assert.deepEqual(cancelled.messageIds,[]);assert.equal(f.sent.length,1);
});

test('trusted quote resolution does not depend on the bounded snapshot and survives old desktop dedupe rows',async t=>{
  const f=await fixture(t),seed=await f.book.sendMessage({conversationId:'welcome',requestId:'legacy',text:'旧消息'}),db=new DatabaseSync(path.join(f.dir,'book.sqlite'));
  db.prepare("DELETE FROM entities WHERE kind='delivery' AND id=?").run('manual-desktop:welcome:legacy');
  const insert=db.prepare('INSERT INTO messages(id,conversation_id,sequence,payload) VALUES(?,?,?,?)');
  for(let i=2;i<=105;i++){const message={id:'fixture-'+i,conversationId:'welcome',sequence:i,status:'delivered',sender:{id:'local-owner',name:'你',source:'desktop',type:'human'},role:'user',text:'fixture',createdAt:'2026-11-05T00:00:00Z'};insert.run(message.id,'welcome',i,JSON.stringify(message));}db.close();
  assert.ok(!f.book.snapshot().messages.some(m=>m.id===seed.message.id));assert.equal(f.book.resolveReplyMessage({conversationId:'welcome',messageId:seed.message.id}).text,'旧消息');
  const result=await f.book.sendMessage({conversationId:'welcome',requestId:'legacy',text:'旧消息'});assert.equal(result.duplicate,true);assert.equal(result.message.id,seed.message.id);
  await assert.rejects(f.book.sendMessage({conversationId:'welcome',requestId:'legacy',text:'换内容'}),{code:'IDEMPOTENCY_CONFLICT'});
});

function attachmentPort(){
  const materialized=[],projected=[],resolved=[];
  const port={
    resolve:async({conversationId,attachmentIds})=>{resolved.push(attachmentIds);if(attachmentIds.includes('foreign'))throw Object.assign(new Error('附件不属于当前会话'),{code:'ATTACHMENT_NOT_FOUND'});return {attachments:attachmentIds.map(id=>({id,conversationId,kind:id==='image'?'image':'file',name:id+'.txt',mime:'text/plain',size:4,url:'/safe/'+id})),blocks:attachmentIds.map(id=>id==='image'?{type:'image',url:'/media-local/'+'a'.repeat(64)+'.png',alt:'图片',attachmentId:id}:{type:'file',url:'/safe/'+id,attachmentId:id,name:id+'.txt',mime:'text/plain',size:4})};},
    projectForRun:({attachments})=>{projected.push(attachments.map(a=>a.id));return attachments.map(a=>({attachmentId:a.id,relativePath:'.suna-attachments/'+a.id+'/attachment.bin',name:a.name,mime:a.mime,size:a.size}));},
    materializeForRun:async input=>{materialized.push(input.attachments.map(a=>a.id));return port.projectForRun(input);},
  };return {port,materialized,projected,resolved};
}
test('desktop mixed and attachment-only input persists one canonical message and compares ordered attachments on retry',async t=>{
  const media=attachmentPort(),f=await fixture(t,{composerAttachments:media.port});
  const body={conversationId:'welcome',requestId:'mixed',text:'原样 <dialog>文本</dialog>',attachmentIds:['image','file']};
  const receipt=await f.book.sendMessage(body);assert.equal(receipt.message.blocks.length,3);assert.equal(receipt.message.text,body.text);assert.deepEqual(receipt.message.attachments.map(a=>a.id),body.attachmentIds);
  assert.equal((await f.book.sendMessage(body)).duplicate,true);assert.equal(media.resolved.length,1);
  await assert.rejects(f.book.sendMessage({...body,attachmentIds:['file','image']}),{code:'IDEMPOTENCY_CONFLICT'});
  const only=await f.book.sendMessage({conversationId:'welcome',requestId:'only',attachmentIds:['file']});assert.equal(only.message.text,'');assert.equal(only.message.blocks.length,1);
  await assert.rejects(f.book.sendMessage({conversationId:'welcome',requestId:'foreign',attachmentIds:['foreign']}),{code:'ATTACHMENT_NOT_FOUND'});assert.equal(f.book.getSendReceipt({conversationId:'welcome',requestId:'foreign'}),null);
});
test('manual Channel mixed attachments preflight the whole bundle and dispatch once, uncertain receipt stays unknown and deduped',async t=>{
  const media=attachmentPort(),checked=[];const f=await fixture(t,{composerAttachments:media.port,preflight:async args=>{checked.push(args);},send:()=>({status:'unknown',deliveryUncertain:true,error:'timeout'})});
  const conv=channel(f.book),body={conversationId:conv.id,requestId:'bundle',text:'整包',attachmentIds:['image','file']};
  const receipt=await f.book.sendMessage(body);assert.equal(checked.length,1);assert.equal(checked[0].blocks.length,3);assert.equal(f.sent.length,1);assert.equal(receipt.messageIds.length,1);assert.equal(receipt.status,'unknown');assert.equal(receipt.deliveryUncertain,true);assert.equal(receipt.message.status,'unknown');assert.equal(receipt.acceptance,'persisted');
  assert.equal((await f.book.sendMessage(body)).duplicate,true);assert.equal(f.sent.length,1);assert.equal(checked.length,1);
});
test('Channel preflight rejects before outbox and local message persistence',async t=>{
  const media=attachmentPort(),f=await fixture(t,{composerAttachments:media.port,preflight:async()=>{throw Object.assign(new Error('unsupported'),{code:'CHANNEL_FILE_UNSUPPORTED'});}}),conv=channel(f.book);
  await assert.rejects(f.book.sendMessage({conversationId:conv.id,requestId:'reject',text:'不能先发字',attachmentIds:['file']}),{code:'CHANNEL_FILE_UNSUPPORTED'});assert.equal(f.sent.length,0);assert.equal(f.book.getSendReceipt({conversationId:conv.id,requestId:'reject'}),null);
});
test('file paths participate in input measurement but only retained and explicitly quoted files are materialized',async t=>{
  const media=attachmentPort(),f=await fixture(t,{composerAttachments:media.port,run:async request=>{request.prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000,historyMaxMessages:0,historyMaxTokens:0}},measure:({inputPrompt})=>{assert.equal(typeof inputPrompt,'string');return 1;}});await request.tools.no_reply({});}});
  const original=await f.book.sendMessage({conversationId:'welcome',requestId:'file-one',attachmentIds:['file']});media.materialized.length=0;
  await f.book.sendMessage({conversationId:'welcome',requestId:'trimmed',text:'普通后续'});assert.deepEqual(media.materialized,[]);assert.ok(!f.requests.at(-1).prepared.inputPrompt.includes('.suna-attachments/file/'));
  await f.book.sendMessage({conversationId:'welcome',requestId:'quoted-file',text:'读取引用文件',replyToMessageId:original.message.id});assert.deepEqual(media.materialized,[['file']]);assert.ok(f.requests.at(-1).prepared.inputPrompt.includes('.suna-attachments/file/attachment.bin'));
});
test('native-only capture predicate uses local role policy, explicit conversation denial and opaque changing fingerprint',async t=>{
  const f=await fixture(t,{toolServices:{screenAccess:{}}}),conv=channel(f.book,'group');
  const initial=f.book.composerCapturePermission({conversationId:conv.id,characterId:'aiko'});assert.equal(initial.allowed,true);assert.match(initial.permissionFingerprint,/^[a-f0-9]{64}$/);
  const permission=f.book.getPermissions();f.book.setPermission({expectedVersion:permission.version,characterId:'aiko',tool:'screenshot',scope:'role',field:'local',value:'deny'});
  const denied=f.book.composerCapturePermission({conversationId:conv.id,characterId:'aiko'});assert.equal(denied.allowed,false);assert.notEqual(denied.permissionFingerprint,initial.permissionFingerprint);
  f.book.setPermission({expectedVersion:f.book.getPermissions().version,characterId:'aiko',tool:'screenshot',scope:'role',field:'local',value:'allow'});
  f.book.setPermission({expectedVersion:f.book.getPermissions().version,characterId:'aiko',tool:'screenshot',scope:'conversation',conversationId:conv.id,field:'group',value:'deny'});assert.equal(f.book.composerCapturePermission({conversationId:conv.id,characterId:'aiko'}).allowed,false);
});

test('manual Channel cancellation after dispatch preserves a late successful authoritative receipt',async t=>{
  let started,release;const ready=new Promise(resolve=>started=resolve),waiting=new Promise(resolve=>release=resolve),controller=new AbortController();
  const f=await fixture(t,{send:async()=>{started();await waiting;return {messageId:'late-confirmed'};}}),conv=channel(f.book);
  const pending=f.book.sendMessage({conversationId:conv.id,requestId:'late-success',text:'不可重复发送',signal:controller.signal});await ready;controller.abort();release();
  const receipt=await pending;assert.equal(receipt.message.status,'delivered');assert.equal(receipt.message.externalId,'late-confirmed');assert.equal(receipt.status,'completed');assert.equal(receipt.acceptance,'persisted');
});
test('manual Channel cancellation after crossing transport boundary stays unknown and never automatically retries',async t=>{
  let started;const ready=new Promise(resolve=>started=resolve),controller=new AbortController();
  const f=await fixture(t,{send:async()=>{started();return new Promise(()=>{});}}),conv=channel(f.book);
  const body={conversationId:conv.id,requestId:'cancel-unknown',text:'可能已经发出',signal:controller.signal},pending=f.book.sendMessage(body);await ready;controller.abort();
  const receipt=await pending;assert.equal(receipt.status,'unknown');assert.equal(receipt.deliveryUncertain,true);assert.equal(receipt.message.status,'unknown');assert.equal(receipt.acceptance,'persisted');assert.equal((await f.book.sendMessage({...body,signal:undefined})).duplicate,true);assert.equal(f.sent.length,1);
});
test('real same-conversation attachment store projects and materializes a verified file only inside the role workspace',async t=>{
  const port={},f=await fixture(t,{composerAttachments:port,run:async request=>{request.prepared=await request.prepareInput({reviewInstructionId:request.runtimeReviewInstruction?.id,limits:{text:{maxInputTokens:100000}},measure:()=>1});await request.tools.no_reply({});}});
  const store=await createComposerAttachments({root:path.join(f.dir,'composer'),mediaDir:path.join(f.dir,'attachments'),getConversation:key=>f.book.snapshot().conversations.find(conv=>conv.id===key)});Object.assign(port,store);t.after(()=>store.close());
  const staged=await store.stage({conversationId:'welcome',requestId:'fixture-upload',name:'note.txt',data:Buffer.from('trusted fixture bytes').toString('base64')});
  const receipt=await f.book.sendMessage({conversationId:'welcome',requestId:'fixture-file-send',text:'读文件',attachmentIds:[staged.attachment.id]});assert.equal(receipt.acceptance,'persisted');
  const [projected]=store.projectForRun({conversationId:'welcome',attachments:receipt.message.attachments});assert.equal(await readFile(path.join(f.dir,'workspaces','aiko',projected.relativePath),'utf8'),'trusted fixture bytes');const request=f.requests.at(-1);assert.ok(request.prepared.inputPrompt.includes(projected.relativePath));assert.equal(request.runtimeReviewInstruction.text,'读文件');assert(!request.prepared.inputPrompt.includes('读文件'));
});
test('cross-round file count funnel keeps current files before newest history and explicitly omits older paths',async t=>{
  const media=attachmentPort(),f=await fixture(t,{composerAttachments:media.port,run:async request=>{request.prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000}},measure:()=>1});await request.tools.no_reply({});}});
  const oldIds=Array.from({length:9},(_,i)=>'old-'+i),newIds=Array.from({length:9},(_,i)=>'new-'+i);
  await f.book.sendMessage({conversationId:'welcome',requestId:'nine-old',attachmentIds:oldIds});media.materialized.length=0;
  const second=await f.book.sendMessage({conversationId:'welcome',requestId:'nine-new',attachmentIds:newIds});assert.equal(second.runs[0].status,'silent');assert.equal(media.materialized[0].length,16);assert.deepEqual(media.materialized[0].slice(0,9),newIds);assert.ok(f.requests.at(-1).prepared.inputPrompt.includes('omitted_files'));assert.ok(!f.requests.at(-1).prepared.inputPrompt.includes('.suna-attachments/old-8/'));
});
test('current plus explicit-quote file bytes above run budget deterministically omit quote paths before materialization',async t=>{
  const media=attachmentPort(),baseResolve=media.port.resolve;media.port.resolve=async input=>{const result=await baseResolve(input);result.attachments.forEach(a=>a.size=12*1024*1024);return result;};
  const f=await fixture(t,{composerAttachments:media.port,run:async request=>{request.prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000}},measure:()=>1});await request.tools.no_reply({});}});
  const original=await f.book.sendMessage({conversationId:'welcome',requestId:'large-old',attachmentIds:['quote-a','quote-b']});media.materialized.length=0;
  await f.book.sendMessage({conversationId:'welcome',requestId:'large-current',attachmentIds:['current-a','current-b'],replyToMessageId:original.message.id});assert.deepEqual(media.materialized,[['current-a','current-b']]);const input=f.requests.at(-1).prepared.inputPrompt;assert.ok(input.includes('run_file_budget'));assert.ok(input.includes('omitted_files'));assert.ok(!input.includes('.suna-attachments/quote-a/'));assert.ok(!input.includes('.suna-attachments/quote-b/'));assert.ok(input.includes('.suna-attachments/current-a/'));
});
