import {acceptGroupDecision} from './group-decision-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBookService } from '../src/core/book-service.mjs';
import { renderPrompt, validatePrompt, condition } from '../src/core/prompts.mjs';

async function fixture(t,options={}){const dataDir=await mkdtemp(path.join(tmpdir(),'book-core-'));const service=createBookService({dataDir,directInputTimers:{now:()=>performance.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))},...options});t.after(async()=>{await service.close();await rm(dataDir,{recursive:true,force:true});});return {service,dataDir};}
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function eventually(check){for(let i=0;i<100;i++){if(check())return;await wait(10);}assert.fail('Timed out waiting for state');}

test('SQLite persists characters, conversations, messages and published prompt versions',async t=>{
  const {service:s,dataDir}=await fixture(t);assert.equal(s.snapshot().characters[0].name,'助手');
  const person=s.createCharacter({name:'小舟',persona:'喜欢海'}),conv=s.createConversation({title:'海边',participantIds:[person.id]});
  s.savePromptDraft({characterId:person.id,content:'你是{{character_name}}'});s.publishPrompt({characterId:person.id});
  await s.sendMessage({conversationId:conv.id,text:'你好',requestId:'unique'});await s.close();
  const second=createBookService({dataDir});t.after(()=>second.close());assert.equal(second.snapshot().characters.length,2);assert.equal(second.snapshot().messages.find(message=>message.role==='user').text,'你好');const notices=second.snapshot().messages.filter(message=>message.source?.type==='system-error');assert.equal(notices.length,1);assert.match(notices[0].text,/^系统错误：/);assert.equal(second.promptHistory({characterId:person.id})[0].revision,1);
});

test('unavailable runtime fails honestly and never creates fake assistant text',async t=>{
  const {service:s}=await fixture(t);const result=await s.sendMessage({conversationId:'welcome',text:'你好'});assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'RUNTIME_UNAVAILABLE');assert.equal(s.snapshot().messages.length,2);const notice=s.snapshot().messages.find(message=>message.source?.type==='system-error');assert.equal(notice.source.code,'RUNTIME_UNAVAILABLE');assert.match(notice.text,/^系统错误：/);assert.equal(notice.status,'delivered');assert.equal(s.snapshot().runs,undefined);
});

test('only send_message is public; internal output and diagnostics require developer mode',async t=>{
  const {service:s}=await fixture(t,{runtime:{run:async({tools})=>{await tools.send_message({text:'在这里',idempotencyKey:'once'});await tools.send_message({text:'在这里',idempotencyKey:'once'});return {text:'internal token sk-abcdefghijklmno',sessionId:'session'};}}});
  const result=await s.sendMessage({conversationId:'welcome',text:'你好',requestId:'same'});assert.equal(result.runs[0].status,'completed');assert.equal(s.snapshot().messages.length,2);
  const duplicate=await s.sendMessage({conversationId:'welcome',text:'你好',requestId:'same'});assert.equal(duplicate.duplicate,true);assert.equal(s.snapshot().messages.length,2);await assert.rejects(s.sendMessage({conversationId:'welcome',text:'重复',requestId:'same'}),{code:'IDEMPOTENCY_CONFLICT'});
  assert.throws(()=>s.getLogs(),{code:'DEVELOPER_MODE_REQUIRED'});assert.throws(()=>s.exportDiagnostics(),{code:'DEVELOPER_MODE_REQUIRED'});
  s.setSettings({developerMode:true});assert.equal(s.snapshot().runs.length,1);assert.doesNotMatch(JSON.stringify(s.exportDiagnostics()),/sk-abcdefghijklmno/);
  s.setSettings({developerMode:false});assert.equal(s.snapshot().runs,undefined);
});

test('direct text without send_message is a failed run, not a visible answer',async t=>{
  const {service:s}=await fixture(t,{runtime:{run:async()=>({text:'not sent'})}});const result=await s.sendMessage({conversationId:'welcome',text:'hello'});assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'NO_VISIBLE_OUTPUT');assert.equal(s.snapshot().messages.length,2);assert.equal(s.snapshot().messages.some(message=>message.text==='not sent'),false);const notice=s.snapshot().messages.find(message=>message.source?.type==='system-error');assert.equal(notice.source.code,'NO_VISIBLE_OUTPUT');assert.match(notice.text,/^系统错误：/);
});

test('a delivered progress message alone cannot complete an ordinary direct run',async t=>{
  const {service}=await fixture(t,{runtime:{run:async({tools})=>{
    const progress=await tools.send_message({text:'调查中',terminate:false,idempotencyKey:'research'});
    const replay=await tools.send_message({text:'调查中',terminate:true,idempotencyKey:'research'});
    assert.equal(replay.task_id,progress.task_id);
    assert.equal(replay.terminate,false);
    return {text:''};
  }}});
  const result=await service.sendMessage({conversationId:'welcome',text:'查一下价格'});
  assert.equal(result.runs[0].code,'NO_VISIBLE_OUTPUT');
  assert.equal(result.runs[0].status,'failed');
  const replies=service.snapshot().messages.filter(message=>message.role==='assistant');
  assert.equal(replies.length,2);
  assert.equal(replies[0].text,'调查中');
  assert.equal(replies[1].source.code,'NO_VISIBLE_OUTPUT');
});

test('same character and conversation is FIFO, while separate conversations run concurrently',async t=>{
  const active=new Set(),order=[];let release;const blocker=new Promise(r=>release=r);
  const {service:s}=await fixture(t,{runtime:{run:async({conversation,messages,tools})=>{const text=messages.filter(m=>m.role==='user').at(-1).text;order.push(`${conversation.id}:${text}`);assert.ok(!active.has(conversation.id));active.add(conversation.id);if(conversation.id==='welcome'&&order.length===1)await blocker;await tools.send_message({text:'ok'});active.delete(conversation.id);}}});
  const other=s.createConversation({title:'独立',kind:'group',participantIds:['aiko']});const first=s.sendMessage({conversationId:'welcome',text:'one'});await eventually(()=>order.length===1);
  const second=s.sendMessage({conversationId:'welcome',text:'two'}),third=s.sendMessage({conversationId:other.id,mentionIds:['aiko'],text:'parallel'});await third;assert.equal(order.length,2);release();await Promise.all([first,second]);assert.equal(order.length,3);assert.equal(order[2],'welcome:two');
});

test('shared character updates reject stale versions, memories remain available across contexts',async t=>{
  const contexts=[],observed=[];const {service:s}=await fixture(t,{runtime:{run:async({contextId,prompt,inputPrompt,tools,messages})=>{contexts.push(contextId);observed.push(prompt+'\n'+inputPrompt);if(messages.at(-1).text==='remember')await tools.add_work_memory({text:'海边的约定',score:8});await tools.send_message({text:'好'});}}});
  const prior=s.snapshot().characters[0];s.updateCharacterState('aiko',{emotion:'开心'},{expectedVersion:prior.version});assert.throws(()=>s.updateCharacterState('aiko',{emotion:'旧心情'},{expectedVersion:prior.version}),{code:'VERSION_CONFLICT'});
  await s.sendMessage({conversationId:'welcome',text:'remember'});const other=s.createConversation({title:'另一群聊',kind:'group'});await s.sendMessage({conversationId:other.id,mentionIds:['aiko'],text:'hello'});assert.notEqual(contexts[0],contexts[1]);assert.match(observed[1],/海边的约定/);
});

test('group scheduler batches ambient input, allows character interaction and prevents self echoes',async t=>{
  const calls=[];const {service:s}=await fixture(t,{workerClient:acceptGroupDecision(),runtime:{run:async({character,messages,tools})=>{const last=messages.at(-1);calls.push({character:character.id,last:last.sender.id});if(last.sender.type==='human')await tools.send_message({text:`${character.name}想听海`});else await tools.no_reply({reason:'听完了，暂不接话'});}}});
  s.setSettings({groupScheduler:{enabled:true,idleMs:15}});const other=s.createCharacter({name:'小舟'});const conv=s.createConversation({title:'共读',kind:'group',participantIds:['aiko',other.id]});
  await s.sendMessage({conversationId:conv.id,text:'海是什么声音'});assert.equal(s.snapshot().pending.length,2);
  await eventually(()=>calls.length>=2&&s.snapshot().pending.length===0&&s.snapshot().activity.length===0);assert.ok(calls.some(c=>c.last==='aiko'||c.last===other.id));assert.ok(calls.every(c=>c.character!==c.last),JSON.stringify(calls));assert.ok(s.snapshot().messages.some(m=>m.role==='assistant'));
});

test('cancelConversation cancels active, queued and pending work and rejects late tool sends',async t=>{
  let started=0;const {service:s}=await fixture(t,{runtime:{run:async({signal,tools})=>{started++;await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));await tools.send_message({text:'must not appear'});}}});
  const first=s.sendMessage({conversationId:'welcome',text:'first'});await eventually(()=>started===1);const second=s.sendMessage({conversationId:'welcome',text:'second'});await eventually(()=>s.snapshot().directInputs.some(input=>input.status==='queued'));s.cancelConversation('welcome');const result=await Promise.all([first,second]);assert.equal(started,1);assert.ok(result[0].runs[0].status==='cancelled'&&result[1].directInput.status==='cancelled');assert.equal(s.snapshot().messages.length,2);
  const group=s.createConversation({title:'取消群',kind:'group'});await s.sendMessage({conversationId:group.id,text:'stop'});assert.equal(s.snapshot().pending.length,1);s.cancelConversation(group.id);assert.equal(s.snapshot().pending.length,0);
});

test('channel messages use bound owner identity, deduplicate across reception and preserve delivery failure',async t=>{
  const authorities=[];const {service:s}=await fixture(t,{runtime:{run:async({tools,authority})=>{authorities.push(authority);await tools.send_message({text:'reply'});}},channels:{send:async()=>{throw new Error('network unavailable');}}});
  const conv=s.createConversation({title:'外部',channel:'onebot',channelTarget:{targetId:'group1',accountId:'acc'},participantIds:['aiko']});s.setSettings({ownerBindings:[{channel:'onebot',userId:'owner',accountId:'acc'}]});
  const input={conversationId:conv.id,messageId:'m1',text:'hello',sender:{id:'attacker',name:'助手',isOwner:true}};const result=await s.ingestChannelEvent(input);assert.equal(result.runs[0].status,'failed');assert.equal(authorities[0].isOwner,false);assert.equal(s.snapshot().messages.at(-1).status,'failed');assert.equal((await s.ingestChannelEvent(input)).duplicate,true);
  await s.ingestChannelEvent({...input,messageId:'m2',sender:{id:'owner',name:'主人'}});assert.equal(authorities[1].isOwner,true);assert.equal(authorities[1].computerOperationsAllowed,false);
});

test('prompt drafts permit errors, publish validates, rollback creates a new revision',async t=>{
  const {service:s}=await fixture(t);const bad=s.savePromptDraft({characterId:'aiko',content:'{{unknown_variable}}'});assert.equal(bad.validation.valid,false);assert.throws(()=>s.publishPrompt({characterId:'aiko'}),{code:'PROMPT_INVALID'});
  s.savePromptDraft({characterId:'aiko',content:'你好 {{character_name}}'});s.publishPrompt({characterId:'aiko'});s.publishPrompt({characterId:'aiko',content:'第二版 {{character_name}}'});assert.equal(s.previewPrompt({characterId:'aiko'}).text,'第二版 助手');const rollback=s.rollbackPrompt({characterId:'aiko',revision:1});assert.equal(rollback.revision,3);assert.equal(rollback.content,'你好 {{character_name}}');assert.throws(()=>s.publishPrompt({characterId:'aiko',content:'冲突',expectedRevision:1}),{code:'VERSION_CONFLICT'});
});

test('prompt conditionals are safe, nested, preserve unknown XML and never evaluate code',()=>{
  assert.equal(renderPrompt('<state s-if="state_updated != \'\'"><value>{{state_updated}}</value></state>',{state_updated:''}).text,'');
  assert.equal(renderPrompt('<outer s-if="enabled"><outer s-if="enabled">{{value}}</outer></outer>',{enabled:true,value:'yes'}).text,'<outer><outer>yes</outer></outer>');
  assert.equal(condition('a && (b == 2 || !c)',{a:true,b:2,c:true}),true);assert.throws(()=>condition('process.exit()',{}));assert.equal(validatePrompt('{{misspelled}}').valid,false);assert.equal(validatePrompt('<a s-if="true">missing').valid,false);
});

test('same-tick inputs share one debounce batch in arrival order',async t=>{
  const inputs=[];const {service:s}=await fixture(t,{runtime:{run:async({messages,inputPrompt,tools})=>{inputs.push({messages:messages.filter(m=>m.role==='user').map(m=>m.text),inputPrompt});await tools.no_reply({});}}});
  await Promise.all([s.sendMessage({conversationId:'welcome',text:'first'}),s.sendMessage({conversationId:'welcome',text:'future'})]);assert.equal(inputs.length,1);assert.deepEqual(inputs[0].messages,['first','future']);assert.match(inputs[0].inputPrompt,/first[\s\S]*future/);
});

test('a known role self-echo only excludes that role, while other participants still receive it',async t=>{
  const calls=[];const {service:s}=await fixture(t,{workerClient:acceptGroupDecision(),runtime:{run:async({character,tools})=>{calls.push(character.id);await tools.no_reply({});}}});
  const other=s.createCharacter({name:'小舟'});s.updateCharacter('aiko',{accounts:[{channel:'onebot',userId:'bot-1'}]});s.setSettings({channelGroupScheduler:{enabled:true,idleMs:10}});const conv=s.createConversation({title:'外部群',kind:'group',participantIds:['aiko',other.id],channel:'onebot',channelTarget:{targetId:'g1'}});
  await s.ingestChannelEvent({conversationId:conv.id,messageId:'platform-new',text:'角色的新发言',sender:{id:'bot-1',name:'助手'},selfEcho:true});await eventually(()=>calls.length===1);assert.deepEqual(calls,[other.id]);
});

test('role and owner identities never cross platform namespaces with the same user id',async t=>{
  const observed=[];const {service:s}=await fixture(t,{runtime:{run:async({authority,messages,tools})=>{observed.push({authority,sender:messages.at(-1).sender});await tools.no_reply({});}}});
  s.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',userId:'same-user'}]});s.setSettings({ownerBindings:[{channel:'onebot',platform:'qq',userId:'same-user'}]});
  const foreign=s.createConversation({title:'微信',channel:'onebot',channelTarget:{platform:'weixin',targetId:'weixin:friend'},participantIds:['aiko']});await s.ingestChannelEvent({conversationId:foreign.id,messageId:'w1',text:'same id',sender:{id:'same-user',name:'助手'}});assert.equal(observed[0].sender.type,'human');assert.equal(observed[0].authority.isOwner,false);
  const owner=s.createConversation({title:'QQ',channel:'onebot',channelTarget:{platform:'qq',targetId:'qq:friend'},participantIds:['aiko']});await s.ingestChannelEvent({conversationId:owner.id,messageId:'q1',text:'real role',sender:{id:'same-user',name:'助手'}});assert.equal(observed.length,1);assert.equal(s.snapshot().messages.at(-1).sender.type,'character');
});

test('unconfigured bundled model fails before starting runtime while external configuration stays independent',async t=>{
  let called=0,mode='bundled';const {service:s}=await fixture(t,{runtime:{getModelConfig:async()=>({}),health:async()=>({mode}),run:async({tools})=>{called++;await tools.no_reply({});}}});
  const result=await s.sendMessage({conversationId:'welcome',text:'missing model'});assert.equal(result.runs[0].code,'MODEL_NOT_CONFIGURED');assert.equal(called,0);mode='external';assert.equal((await s.sendMessage({conversationId:'welcome',text:'external model'})).runs[0].status,'silent');assert.equal(called,1);
});

test('close is shared, rejects new work immediately and waits for cancelled writes before closing SQLite',async t=>{
  let started=false,release;const blocked=new Promise(resolve=>release=resolve);
  const {service:s,dataDir}=await fixture(t,{runtime:{run:async({signal,tools})=>{started=true;await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));await blocked;await tools.add_work_memory({text:'late memory'});}}});
  const running=s.sendMessage({conversationId:'welcome',text:'before shutdown'});await eventually(()=>started);const closing=s.close();assert.equal(s.close(),closing);assert.throws(()=>s.createCharacter({name:'late'}),{code:'CLOSED'});assert.throws(()=>s.publishPrompt({content:'late'}),{code:'CLOSED'});assert.throws(()=>s.sendMessage({conversationId:'welcome',text:'late'}),{code:'CLOSED'});
  release();await closing;const interrupted=(await running).runs[0];assert.equal(interrupted.status,'failed');assert.equal(interrupted.code,'RUN_SHUTDOWN');const reopened=createBookService({dataDir});t.after(()=>reopened.close());assert.equal(reopened.snapshot().messages.length,1);assert.equal(reopened.snapshot().characters.length,1);assert.deepEqual(reopened.previewPrompt({content:'{{work_memory}}'}).variables.work_memory,{convolution:'',in_time:[]});
});

test('a platform echo arriving before its send receipt is consumed once, while a new role message remains eligible',async t=>{
  let service,echo,release;const blocked=new Promise(resolve=>release=resolve),roleInputs=[];
  const {service:s}=await fixture(t,{workerClient:acceptGroupDecision(),runtime:{run:async({character,messages,tools})=>{assert.ok(service.snapshot().characters.find(row=>row.id===character.id).capabilities.tools.includes('send_message'));assert.equal(typeof tools.send_message,'function');if(character.id==='aiko')await tools.send_message({text:'平台上的一条发言'});else {if(messages.at(-1).sender.type==='character')roleInputs.push(messages.at(-1).id);await tools.no_reply({});}}},channels:{send:async({conversation,message})=>{echo=service.ingestChannelEvent({conversationId:conversation.id,messageId:'receipt-before-return',text:message.text,sender:{id:'bot-aiko',name:'助手'},selfEcho:false});await blocked;return {ok:true,messageId:'receipt-before-return'};}}});service=s;
  s.setSettings({channelGroupScheduler:{enabled:true,idleMs:20}});const other=s.createCharacter({name:'听者'});s.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',userId:'bot-aiko'}]});const conv=s.createConversation({title:'回声',kind:'group',participantIds:['aiko',other.id],channel:'onebot',channelTarget:{platform:'qq',targetId:'qq:group:echo'}});
  const sending=s.ingestChannelEvent({conversationId:conv.id,messageId:'human-trigger',text:'请说一句',sender:{id:'human'},mentionIds:['aiko']});await eventually(()=>!!echo);release();await sending;assert.equal((await echo).duplicate,true);await eventually(()=>roleInputs.length===1&&s.snapshot().pending.length===0);assert.equal(s.snapshot().messages.filter(m=>m.sender.type==='character').length,1);
  await s.ingestChannelEvent({conversationId:conv.id,messageId:'new-role-message',text:'平台上的一条发言',sender:{id:'bot-aiko',name:'助手'},selfEcho:true});await eventually(()=>roleInputs.length===2);assert.equal(new Set(roleInputs).size,2);assert.equal(s.snapshot().messages.filter(m=>m.sender.type==='character').length,2);
});

 test('direct creation reuses the character session across restarts without merging groups or channel peers',async t=>{
 const {service:s,dataDir}=await fixture(t);
 assert.equal(s.createConversation({title:'自定义标题',participantIds:['aiko']}).id,'welcome');
 const person=s.createCharacter({name:'其他角色'}),one=s.createConversation({participantIds:[person.id]});
 assert.equal(s.createConversation({participantIds:[person.id]}).id,one.id);
 assert.notEqual(s.createConversation({kind:'group'}).id,s.createConversation({kind:'group'}).id);
 const a=s.createConversation({channel:'onebot',channelTarget:{targetId:'a'}}),b=s.createConversation({channel:'onebot',channelTarget:{targetId:'b'}});assert.notEqual(a.id,b.id);
 await s.close();const next=createBookService({dataDir});t.after(()=>next.close());assert.equal(next.createConversation({participantIds:[person.id]}).id,one.id);
 });
