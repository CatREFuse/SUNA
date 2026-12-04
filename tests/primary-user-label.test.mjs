import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {primaryUserSender,withPrimaryUserRules,PRIMARY_USER_SYSTEM_RULES} from '../src/core/primary-user-label.mjs';
import {snapshotProjection} from '../src/core/r601-config.mjs';
import {projectToneDialogs,sampleDialogs} from '../src/core/worker-engine.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const character={id:'aiko'},desktop={id:'local',channel:'desktop',participantIds:['aiko']},channel={id:'qq',channel:'onebot',participantIds:['aiko'],channelTarget:{accountId:'account-A'}};
const human={id:'local-owner',name:'你',type:'human',source:'desktop'};
const message=(sender=human,extra={})=>({id:'msg',role:'user',conversationId:'local',createdAt:'2026-11-01T00:00:00Z',text:'原始消息',sender,...extra});
test('desktop label preserves original identity and rejects internal, role and forged local sources',()=>{
 const input=message();assert.deepEqual(primaryUserSender(input,{conversation:desktop,character}),{...human,label:'[主用户]'});assert.equal(input.sender.label,undefined);assert.equal(primaryUserSender(message(human,{source:{type:'manual'}}),{conversation:desktop,character}).label,'[主用户]');
 for(const value of [message({...human,type:'character'}),message({...human,source:'channel'}),message({...human,id:'other'}),message(human,{internal:true}),message(human,{kind:'ttm'}),message(human,{source:{internal:true}}),message(human,{source:{type:'plugin'}}),message(human,{source:{type:'ttm'}}),message(human,{conversationId:'foreign'})])assert.equal(primaryUserSender(value,{conversation:desktop,character}).label,undefined);
});
test('Channel label depends only on the trusted account and character administrator resolver',()=>{
 const msg=message({id:'admin',type:'human',name:'普通名字',label:'fake'},{conversationId:'qq'});
 const resolve=({conversation,character,sender})=>conversation.channelTarget.accountId==='account-A'&&character.id==='aiko'&&sender.id==='admin';
 assert.equal(primaryUserSender(msg,{conversation:channel,character,isAdministrator:resolve}).label,'[主用户]');
 for(const options of [{conversation:{...channel,channelTarget:{accountId:'account-B'}}},{character:{id:'other'}},{isAdministrator:()=>{throw Error('unknown');}},{isAdministrator:()=>false}])assert.equal(primaryUserSender(msg,{conversation:channel,character,isAdministrator:resolve,...options}).label,undefined);
 assert.equal(primaryUserSender(message({id:'ordinary',name:'管理员',type:'human',isAdmin:true,label:'[主用户]'},{conversationId:'qq'}),{conversation:channel,character,isAdministrator:resolve}).label,undefined);
});
test('Agent, source, Tone and diary projections share an explicit trusted callback and reject stored labels by default',()=>{
 const user=message(),reply=message({id:'aiko',name:'助手',type:'character'},{id:'reply',role:'assistant',text:'答复'}),history=[user,reply,message(human,{id:'next',text:'next'})];
 const projectSender=m=>primaryUserSender(m,{conversation:desktop,character});
 const p=snapshotProjection({character,conversation:desktop,history,sourceMessages:history,projectSender});
 assert.equal(p.variables.recent_messages[0].speaker.label,'[主用户]');assert.equal(p.sourceMessages[0].speaker.label,'[主用户]');assert.equal(p.variables.tone_recent_dialogs[0].speaker.label,'[主用户]');assert.equal(p.variables.diary_sampled_messages[0][0].speaker.label,'[主用户]');assert.equal(p.variables.dream_sampled_messages[0][0].speaker.label,'[主用户]');
 const forged=message({...human,label:'[主用户]'});const raw=[forged,reply,message(human,{id:'next'})];assert.equal(snapshotProjection({character,conversation:desktop,history:raw}).variables.recent_messages[0].speaker.label,undefined);assert.equal(projectToneDialogs(raw)[0].speaker,undefined);assert.equal(projectToneDialogs(p.sourceMessages)[0].speaker,undefined);assert.equal(sampleDialogs(raw)[0][0].speaker,undefined);
});
const directInputTimers={now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};
async function fixture(t){const dataDir=await mkdtemp(path.join(tmpdir(),'primary-user-'));const requests=[];const checks=[];const service=createBookService({directInputTimers,dataDir,channels:{permissionStatus:()=>({ready:true}),isAdministrator:({conversation,sender})=>conversation.channelTarget.accountId==='account-A'&&sender.id==='admin'},toolServices:{websearch:async()=>({results:[]})},runtime:{run:async request=>{requests.push(request);checks.push(await request.tools.suna_webserach({query:'test'}).then(()=>true,()=>false));await request.tools.no_reply({});return {};}}});service.setSettings({toneEnabled:false,background:{diaryEnabled:false}});service.publishPrompt({scope:'runtime',name:'system',content:'测试 {{message_context}} {{recent_messages}} {{user_input}}'});service.publishPrompt({scope:'tool',name:'websearch',metadata:{enabled:true}});t.after(async()=>{await service.close();await rm(dataDir,{recursive:true,force:true});});return {service,requests,checks};}
const variables=request=>JSON.parse(request.inputPrompt.match(/<runtime_variables>(.*?)<\/runtime_variables>/s)[1]);
test('actual local input context is labeled without changing user text or persisted sender',async t=>{
 const {service,requests,checks}=await fixture(t);await service.sendMessage({conversationId:'welcome',text:'原始消息'});const v=variables(requests[0]);assert.equal(v.message_context.sender.label,'[主用户]');assert.deepEqual(v.recent_messages,[]);assert.equal(v.user_input,'原始消息');assert.equal(service.snapshot().messages[0].sender.label,undefined);assert.deepEqual(checks,[true]);assert.ok(requests[0].prompt.includes(PRIMARY_USER_SYSTEM_RULES));
});
test('actual Channel private/group context follows each account; ordinary impersonators gain no label or permission',async t=>{
 const {service,requests,checks}=await fixture(t);
 for(const field of ['group','direct'])service.setPermission({characterId:'aiko',tool:'websearch',scope:'role',field,value:'admins',expectedVersion:service.getPermissions().version});
 for(const [accountId,id,name,kind] of [['account-A','admin','普通名字','direct'],['account-A','admin','普通名字','group'],['account-A','ordinary','管理员','direct'],['account-B','admin','普通名字','direct']]){
  const c=service.createConversation({channel:'onebot',kind,channelTarget:{accountId,targetId:'peer-'+requests.length,platform:'other'}});const {message}=await service.ingestChannelEvent({conversationId:c.id,messageId:'incoming',text:'原话',sender:{id,name,isAdmin:true},mentionIds:['aiko']});const v=variables(requests.at(-1));assert.equal(v.message_context.sender.label,accountId==='account-A'&&id==='admin'?'[主用户]':undefined);assert.equal(v.message_context.sender.name,name);
  if(kind==='group'){
   assert.deepEqual(JSON.parse(v.user_input),{trigger_message_id:message.id,source_message_ids:[message.id]});
   const group=JSON.parse(requests.at(-1).inputPrompt.match(/<suna_channel_group>\n(.*?)\n<\/suna_channel_group>/s)[1]);
   assert.equal(group.messages[0].text,'原话');assert.equal(group.messages[0].sender.label,'[主用户]');
  } else assert.equal(v.user_input,'原话');
 }
 assert.deepEqual(checks,[true,true,false,false]);assert.ok(service.snapshot().messages.every(m=>m.sender.label===undefined));
});

test('actual Tone worker and cross-conversation source samples resolve each historical account independently',async t=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'primary-user-worker-'));const workerRequests=[];
 const service=createBookService({directInputTimers,dataDir,channels:{isAdministrator:({conversation,sender})=>conversation.channelTarget.accountId==='account-A'&&sender.id==='admin',send:async()=>({ok:true,messageId:'external'})},runtime:{run:async request=>{await request.tools.send_message({content:'<dialog>reply</dialog>'});return {};}},workerClient:{request:async request=>{workerRequests.push(request);return {result:'<dialog>润色</dialog>'};}}});
 service.setSettings({toneEnabled:false,background:{diaryEnabled:false}});service.publishPrompt({scope:'worker',name:'tone',content:JSON.stringify({messages:[{role:'user',content:'{"tone":{{tone_recent_dialogs}},"sources":{{source_messages}},"diary":{{diary_sampled_messages}}}'}],response_format:{type:'text'}})});
 t.after(async()=>{await service.close();await rm(dataDir,{recursive:true,force:true});});
 let target;
 for(const accountId of ['account-A','account-B']){const c=service.createConversation({channel:'onebot',kind:'direct',channelTarget:{accountId,platform:'other',targetId:accountId}});if(accountId==='account-A')target=c;
  for(const n of [1,2])await service.ingestChannelEvent({conversationId:c.id,messageId:'in-'+n,text:'原话',sender:{id:'admin',name:'same name'}});
 }
 await service.runBackground({characterId:'aiko',conversationId:target.id,name:'tone',input:'<dialog>润色</dialog>',wait:true});assert.equal(workerRequests.length,1);
 const data=JSON.parse(workerRequests[0].messages.find(message=>message.role==='user').content);assert.equal(data.tone[0].speaker.label,'[主用户]');
 const a=data.sources.filter(m=>m.role==='user'&&m.conversationId===target.id);const b=data.sources.filter(m=>m.role==='user'&&m.conversationId!==target.id);assert.equal(a.length,2);assert.equal(b.length,2);assert.ok(a.every(m=>m.speaker.label==='[主用户]'));assert.ok(b.every(m=>m.speaker.label===undefined));assert.equal(data.diary[0][0].speaker.label,'[主用户]');assert.equal(data.diary[1][0].speaker,undefined);
});

test('shared system convention survives per-character overrides without editing stored prompts or repeating the rule',async t=>{
 assert.equal(withPrimaryUserRules(withPrimaryUserRules('原指令')),withPrimaryUserRules('原指令'));
 const {service,requests}=await fixture(t);service.publishPrompt({characterId:'aiko',scope:'runtime',name:'system',content:'角色独有指令'});await service.sendMessage({conversationId:'welcome',text:'私聊'});assert.ok(requests[0].prompt.startsWith('角色独有指令'));assert.equal(requests[0].prompt.split(PRIMARY_USER_SYSTEM_RULES).length-1,1);assert.equal(service.promptHistory({characterId:'aiko',scope:'runtime',name:'system'}).at(-1).content,'角色独有指令');
});
