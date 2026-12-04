import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';

const record=()=>({type:'record',data:{file:'fixture-voice-id'}});
const text=value=>({type:'text',data:{text:value}});
const qaGroup='263712';
const pttAccountIds={a:'20001',b:'20002'};
const human='30001';
const ok=data=>({status:'ok',retcode:0,data});

async function fixture(t,{maxAutoTurns=4,ambientRoleMessages=false,ambient=false,beforeReply}={}){
  const directory=await mkdtemp(path.join(tmpdir(),'suna-role-voice-wake-')),dataDir=path.join(directory,'book');
  const calls=[],deliveries=[],decisions=[],ptt=new Map(),transcriptCalls=[];
  class Host extends EventEmitter{
    rows=new Map();
    listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{autoReply:{type:'boolean',default:true}}}];}
    listConnections(){return [...this.rows.values()];}
    async createConnection({accountId}){this.rows.set(accountId,{accountId,status:'disconnected'});}
    async connect(accountId){const row=this.rows.get(accountId);row.status='connected';return row;}
    async close(){this.rows.clear();}
    async execute(accountId,action,params){
      if(action==='get_login_info')return ok({user_id:pttAccountIds[accountId]});
      if(action==='get_friend_list'||action==='get_group_list')return ok([]);
      if(action==='get_forward_msg')return ok({messages:[{sender:{user_id:pttAccountIds.a,nickname:'同行者B'},content:[text('同行者A'),record()]}]});
      if(action==='fetch_ptt_text'){
        const key=[accountId,params.message_id].join(':');transcriptCalls.push(key);
        return ptt.has(key)?ok({text:ptt.get(key)}):{status:'failed',retcode:200};
      }
      return ok(null);
    }
  }
  const host=new Host();
  let router;
  const book=createBookService({
    dataDir,
    workerClient:{request:async cfg=>{decisions.push(cfg);assert.fail('no participation Worker on direct voice fixtures');}},
    runtime:{run:async request=>{calls.push(request);await beforeReply?.(request);await request.tools.send_message({content:'<dialog>收到测试</dialog>',terminate:true});}},
    channels:{
      replyLease:args=>router.replyLease(args),
      canReply:args=>router.canReply(args),
      send:async request=>{deliveries.push(request);return {ok:true,status:'completed',messageId:String(800000+deliveries.length),accountId:request.replyLease?.accountId};},
    }
  });
  router=await createChannelRouter({dataDir:directory,host,book,changed(){},log(){}});
  t.after(async()=>{await router.close();await book.close();await rm(directory,{recursive:true,force:true});});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},channelGroupScheduler:{enabled:ambient,characterMessages:ambientRoleMessages,idleMs:30000,followupBatches:3,maxAutoTurns}});
  const a=book.updateCharacter('aiko',{name:'同行者B'}),b=book.createCharacter({name:'同行者A'});
  for(const [accountId,characterId] of [['a',a.id],['b',b.id]]){
    await router.create({accountId,characterId,pluginId:'suna-napcat'});
    await router.connect(accountId);
  }
  const conv=book.createConversation({title:'Fixture group',kind:'group',channel:'onebot',participantIds:[a.id,b.id],replyEnabled:true,
    scheduler:{enabled:ambient,maxAutoTurns},channelTarget:{accountId:'a',platform:'qq',kind:'group',targetId:'qq:group:'+qaGroup,externalTargetId:qaGroup}});
  async function incoming({accountId,sender,externalId,sequence,body=[record()],official,overrides={}}){
    const userId=pttAccountIds[sender]??sender;
    if(official!==undefined)ptt.set(accountId+':'+externalId,official);
    await router.incoming({accountId,pluginId:'suna-napcat',event:{
      post_type:'message',message_type:'group',self_id:pttAccountIds[accountId],user_id:userId,group_id:qaGroup,
      message_id:externalId,real_seq:sequence,sender:{user_id:userId,nickname:'fixture'},message:body,...overrides}});
    const message=book.snapshot().messages.find(m=>m.conversationId===conv.id&&(m.externalId===externalId||m.channelExternalIds?.[accountId]===externalId));
    return {message,runs:book.snapshot().runs.filter(r=>r.triggerId===message?.id)};
  }
  function rows(sql,...args){const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});try{return db.prepare(sql).all(...args);}finally{db.close();}}
  return {book,calls,deliveries,decisions,transcriptCalls,a,b,conv,incoming,rows};
}

test('native top-level voice homophones wake the other bound role in both directions and spend the existing automatic-turn budget',async t=>{
  const f=await fixture(t,{maxAutoTurns:2});
  const fromA=await f.incoming({accountId:'b',sender:'a',externalId:'4101',sequence:'100',official:'阿罗纳，测试一'});
  const fromB=await f.incoming({accountId:'a',sender:'b',externalId:'4102',sequence:'101',official:'普拉那，测试二'});
  assert.deepEqual([fromA.message.sender.id,fromB.message.sender.id],[f.a.id,f.b.id]);
  assert.deepEqual([fromA.message.wakeCharacterIds,fromB.message.wakeCharacterIds],[[f.b.id],[f.a.id]]);
  assert.deepEqual([fromA.message.blocks[0].transcript,fromB.message.blocks[0].transcript],['阿罗纳，测试一','普拉那，测试二']);
  assert.deepEqual([fromA.runs[0].triggerId,fromB.runs[0].triggerId],[fromA.message.id,fromB.message.id]);
  assert.deepEqual([fromA.runs[0].route,fromB.runs[0].route],['direct','direct']);
  assert.deepEqual([fromA.runs[0].status,fromB.runs[0].status],['completed','completed']);
  assert.equal(fromA.runs[0].groupDecisionId,undefined);
  assert.deepEqual(f.calls.map(x=>[x.character.id,x.authority.sender.type,!!x.runtimeReviewInstruction]),[[f.b.id,'character',false],[f.a.id,'character',false]]);
  assert.deepEqual(f.deliveries.map(x=>[x.replyLease.accountId,x.message.replyToMessageId]),[['b',fromA.message.id],['a',fromB.message.id]]);
  const third=await f.incoming({accountId:'b',sender:'a',externalId:'4103',sequence:'102',official:'同行者A，不能无限接力'});
  assert.deepEqual(third.runs.map(x=>[x.status,x.code]),[['skipped','GROUP_AUTO_LIMIT']]);
  assert.equal(f.calls.length,2);
  assert.equal(f.decisions.length,0);
  assert.equal(f.rows('SELECT COUNT(*) AS n FROM group_auto_turns WHERE conversation_id=?',f.conv.id)[0].n,2);
});

test('an initial self-view does not wake; a later verified receiver view recovers the same native voice and dispatches once',async t=>{
  const f=await fixture(t);
  const first=await f.incoming({accountId:'a',sender:'a',externalId:'4201',sequence:'210'});
  assert.deepEqual(first.runs,[]);
  assert.equal(first.message.blocks[0].transcriptionStatus,'unavailable');
  const next=await f.incoming({accountId:'b',sender:'a',externalId:'4202',sequence:'210',official:'阿罗纳，补齐首条语音'});
  assert.equal(next.message.id,first.message.id);
  assert.equal(next.message.externalId,'4201');
  assert.equal(next.message.channelExternalIds.b,'4202');
  assert.equal(next.message.roleVoiceWakeVerified,true);
  assert.equal(next.message.blocks[0].transcript,'阿罗纳，补齐首条语音');
  assert.match(next.message.text,/补齐首条语音/);
  assert.equal(next.runs[0].characterId,f.b.id);
  assert.equal(f.deliveries[0].message.replyToMessageId,first.message.id);
  const replay=await f.incoming({accountId:'b',sender:'a',externalId:'4202',sequence:'210',official:'同行者B，重复事件'});
  assert.equal(replay.message.id,first.message.id);
  assert.equal(replay.runs.length,1);
  assert.deepEqual(replay.message.wakeCharacterIds,[f.b.id]);
  assert.equal(f.book.snapshot().messages.filter(x=>x.groupSequence==='210').length,1);
  assert.equal(f.calls.length,1);
});

test('pending role ambient admission can switch to verified speech wake without two runs or lending a text watcher',async t=>{
  const f=await fixture(t,{ambient:true,ambientRoleMessages:true});
  const input={accountId:'b',sender:'a',externalId:'4301',sequence:'310'};
  const first=await f.incoming(input);
  const pending=f.rows('SELECT state,route FROM group_dispatch WHERE source_id=? AND character_id=?',first.message.id,f.b.id);
  assert.deepEqual(pending.map(x=>[x.state,x.route]),[['pending','ambient']]);
  const verified=await f.incoming({...input,official:'同行者A，转写就绪'});
  assert.equal(verified.message.id,first.message.id);
  assert.deepEqual(verified.runs.map(x=>[x.route,x.status]),[['direct','completed']]);
  const state=f.book.snapshot().channelScheduler.find(s=>s.conversationId===f.conv.id&&s.characterId===f.b.id);
  assert.deepEqual(state?.watchers??[],[]);
  assert.equal(f.decisions.length,0);
});

test('a verified peer view can use the stored official transcript when its own lookup is unavailable',async t=>{
  const f=await fixture(t);
  const first=await f.incoming({accountId:'a',sender:'a',externalId:'4351',sequence:'351',official:'同行者A，原平台成功转写'});
  assert.deepEqual(first.runs,[]);
  assert.equal(first.message.blocks[0].transcriptionStatus,'completed');
  const second=await f.incoming({accountId:'b',sender:'a',externalId:'4352',sequence:'351'});
  assert.equal(second.message.id,first.message.id);
  assert.equal(second.message.blocks[0].transcript,first.message.blocks[0].transcript);
  assert.deepEqual(second.runs.map(x=>[x.characterId,x.route]),[[f.b.id,'direct']]);
});

test('role voice does not cancel the human direct delivery proof that starts a normal follow-up watcher',async t=>{
  let started,release;
  const entered=new Promise(resolve=>{started=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  const f=await fixture(t,{ambient:true,beforeReply:async request=>{
    if(request.authority.sender.type==='human'){started();await gate;}
  }});
  const humanTask=f.incoming({accountId:'b',sender:human,externalId:'4361',sequence:'361',official:'同行者A，真人先开口'});
  let botTask;
  try{
    await entered;
    botTask=f.incoming({accountId:'b',sender:'a',externalId:'4362',sequence:'362',official:'同行者A，角色在后'});
    for(let i=0;i<100&&!f.book.snapshot().runs.some(run=>run.status==='queued');i++)await new Promise(resolve=>setImmediate(resolve));
    assert.ok(f.book.snapshot().runs.some(run=>run.status==='queued'));
  }finally{release();}
  const [person,bot]=await Promise.all([humanTask,botTask]);
  assert.deepEqual([person.runs[0].status,bot.runs[0].status],['completed','completed']);
  const state=f.book.snapshot().channelScheduler.find(s=>s.conversationId===f.conv.id&&s.characterId===f.b.id);
  assert.deepEqual(state.watchers.map(x=>[x.senderType,x.startedByTriggerId]),[['human',person.message.id]]);
});

test('self names, role text, forwarded voice and unverified or unavailable peer accounts do not get the new voice wake',async t=>{
  const f=await fixture(t);
  const outsider=f.book.createCharacter({name:'Fixture stale binding'});
  f.book.updateCharacter(outsider.id,{accounts:[{accountId:'not-connected',channel:'onebot',platform:'qq',userId:'20003'}]});
  f.book.addParticipants(f.conv.id,[outsider.id]);
  const tests=[
    {accountId:'b',sender:'a',official:'同行者B，自己的名字'},
    {accountId:'b',sender:'a',body:[text('同行者A，普通文字；a luo na 也仍然是角色普通文字')]},
    {accountId:'b',sender:'a',body:[{type:'forward',data:{id:'opaque-forward'}}],official:'同行者A，不能把转发作为顶层语音'},
    {accountId:'a',sender:'a',official:'同行者A，同账号回声'},
    {accountId:'b',sender:'20003',official:'同行者A，陈旧绑定'},
    {accountId:'b',sender:'a',official:'同行者A，来源不一致',overrides:{sender:{user_id:'91234'}}},
    {accountId:'b',sender:'a',official:'同行者A，匿名不可确认',overrides:{anonymous:{id:4}}},
  ];
  for(const [index,input] of tests.entries()){
    const r=await f.incoming({...input,externalId:String(4400+index),sequence:String(410+index)});
    assert.deepEqual(r.runs,[],JSON.stringify(input));
    assert.deepEqual(r.message.wakeCharacterIds,[]);
  }
  assert.ok(!f.transcriptCalls.includes('b:4402'));
  assert.equal(f.calls.length,0);
  const untrusted=await f.incoming({accountId:'b',sender:human,externalId:'4409',sequence:'419',official:'阿罗纳，匿名转写',overrides:{anonymous:{id:5}}});
  assert.equal(untrusted.message.blocks[0].transcriptionStatus,'completed');
  assert.deepEqual(untrusted.message.wakeCharacterIds,[]);
  const actualHuman=await f.incoming({accountId:'b',sender:human,externalId:'4410',sequence:'420',official:'阿罗纳，真人普通唤醒'});
  assert.deepEqual(actualHuman.message.wakeCharacterIds,[f.b.id]);
  assert.equal(actualHuman.message.sender.type,'human');
  assert.equal(actualHuman.runs[0]?.route,'direct');
});

test('group reply disable is applied to a supported role voice without routing around it',async t=>{
  const f=await fixture(t);
  f.book.updateConversation(f.conv.id,{replyEnabled:false});
  const blocked=await f.incoming({accountId:'b',sender:'a',externalId:'4500',sequence:'510',official:'同行者A，回复策略关闭'});
  assert.equal(blocked.message.blocks[0].transcriptionStatus,'completed');
  assert.deepEqual(blocked.message.wakeCharacterIds,[f.b.id]);
  assert.deepEqual(blocked.runs,[]);
  assert.equal(f.calls.length,0);
});
