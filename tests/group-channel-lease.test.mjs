import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';

// Every transport, identity and message in this suite is an isolated fixture.
// Nothing here proves a real account is online, and no network message is sent.
class LeaseHost extends EventEmitter {
  rows=new Map();sent=[];identities=new Map([['a','1001'],['b','1002'],['b-extra','1003']]);
  listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{enabled:{type:'boolean',default:true},disabled:{type:'boolean',default:false},autoReply:{type:'boolean',default:false},accessToken:{type:'secret'},transport:{type:'string'},webuiUrl:{type:'string'}}}];}
  listConnections(){return [...this.rows.values()];}
  async createConnection({accountId}){this.rows.set(accountId,{accountId,status:'disconnected'});}
  setStatus(accountId,status){const row=this.rows.get(accountId);row.status=status;this.emit('status',{accountId,status});return row;}
  async connect(accountId){return this.setStatus(accountId,'connected');}
  async disconnect(accountId){this.setStatus(accountId,'disconnected');}
  async removeConnection(accountId){this.rows.delete(accountId);}
  async close(){this.rows.clear();}
  async execute(accountId,action,args){
    if(action==='get_login_info')return {status:'ok',retcode:0,data:{user_id:this.identities.get(accountId)??'1009'}};
    if(action==='get_friend_list'||action==='get_group_list')return {status:'ok',retcode:0,data:[]};
    assert.equal(action,'send_msg');this.sent.push({accountId,args});return {status:'ok',retcode:0,data:{message_id:`lease-fixture-${this.sent.length}`}};
  }
}
async function fixture(t){
  const dataDir=await mkdtemp(path.join(tmpdir(),'group-channel-lease-')),host=new LeaseHost(),admissions=[];
  const book=createBookService({dataDir:path.join(dataDir,'book')});
  // Observe the new routing contract independently of book-service integration.
  book.ingestChannelEvent=async input=>{admissions.push(structuredClone(input));return {runs:[]};};
  const router=await createChannelRouter({dataDir,host,book,changed(){},log(){}});
  t.after(async()=>{await router.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
  const b=book.createCharacter({name:'Lease fixture B'});
  for(const [accountId,characterId] of [['a','aiko'],['b',b.id]]){
    await router.create({accountId,characterId,pluginId:'suna-napcat',config:{accessToken:`fixture-private-${accountId}-token`}});await router.connect(accountId);
  }
  const a=book.snapshot().characters.find(character=>character.id==='aiko');
  const conversation=book.createConversation({title:'Lease fixture group',channel:'onebot',kind:'group',participantIds:[a.id,b.id],replyEnabled:true,scheduler:{enabled:false},channelTarget:{accountId:'a',platform:'qq',kind:'group',targetId:'qq:group:2001',externalTargetId:'2001'}});
  const request=(character=a,conv=conversation)=>({conversation:conv,character});
  const incoming=(accountId='a',extra={})=>router.incoming({accountId,pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',self_id:Number(host.identities.get(accountId)),group_id:2001,user_id:3001,message_id:'fixture-source',message:[{type:'text',data:{text:'fixture input'}}],...extra}});
  const send=(character=a,lease=router.replyLease(request(character)),extra={})=>router.send({...request(character),message:{text:'fixture output'},replyLease:lease,automatic:true,...extra});
  return {dataDir,book,router,host,a,b,conversation,admissions,request,incoming,send};
}
const expired={code:'CHANNEL_LEASE_EXPIRED'};

test('origin account disconnection preserves a healthy second role run in the shared group',async t=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'group-origin-run-')),host=new LeaseHost();let router,entered,release,runSignal;
  const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);
  const book=createBookService({dataDir:path.join(dataDir,'book'),runtime:{run:async args=>{runSignal=args.signal;entered();await held;await args.tools.no_reply({});}},channels:{canReply:args=>router.canReply(args),replyLease:args=>router.replyLease(args),send:args=>router.send(args)}});
  router=await createChannelRouter({dataDir,book,host,changed(){},log(){},onPermissionsChanged:change=>book.revokeToolPermissions(change)});
  t.after(async()=>{release();await router.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
  const b=book.createCharacter({name:'Independent B'});
  for(const [accountId,characterId] of [['a','aiko'],['b',b.id]]){await router.create({accountId,characterId,pluginId:'suna-napcat'});await router.connect(accountId);}
  const conversation=book.createConversation({channel:'onebot',kind:'group',participantIds:['aiko',b.id],replyEnabled:true,scheduler:{enabled:false},channelTarget:{accountId:'a',platform:'qq',kind:'group',targetId:'qq:group:2001',externalTargetId:'2001'}});
  const running=router.incoming({accountId:'b',pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',self_id:1002,group_id:2001,user_id:3001,message_id:'independent-b',message:[{type:'text',data:{text:'B only'}},{type:'at',data:{qq:'1002'}}]}});
  await started;await router.disconnect('a');await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(runSignal.aborted,false);assert.equal(router.canReply({conversation,character:b}),true);
  release();await running;assert.equal(host.sent.length,0);
});

test('an ineligible A receipt cannot poison B or revive A when the same real source arrives through B',async t=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'group-source-roles-')),host=new LeaseHost(),calls=[];let router;
  const book=createBookService({dataDir:path.join(dataDir,'book'),runtime:{run:async args=>{calls.push(args.character.id);await args.tools.no_reply({});}},channels:{canReply:args=>router.canReply(args),replyLease:args=>router.replyLease(args),send:args=>router.send(args)}});
  router=await createChannelRouter({dataDir,book,host,changed(){},log(){}});
  t.after(async()=>{await router.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
  const b=book.createCharacter({name:'Healthy B'});
  for(const [accountId,characterId] of [['a','aiko'],['b',b.id]]){await router.create({accountId,characterId,pluginId:'suna-napcat'});await router.connect(accountId);}
  book.createConversation({channel:'onebot',kind:'group',participantIds:['aiko',b.id],replyEnabled:true,scheduler:{enabled:false},channelTarget:{accountId:'a',platform:'qq',kind:'group',targetId:'qq:group:2001',externalTargetId:'2001'}});
  const incoming=accountId=>router.incoming({accountId,pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',self_id:accountId==='a'?1001:1002,group_id:2001,user_id:3001,message_id:'one-source',message:[{type:'text',data:{text:'source'}},{type:'at',data:{qq:'1002'}}]}});
  await router.saveConfig('a',{enabled:false});await incoming('a');assert.deepEqual(calls,[]);
  await incoming('b');assert.deepEqual(calls,[b.id]);
  await router.saveConfig('a',{enabled:true});await incoming('a');await incoming('b');
  assert.deepEqual(calls,[b.id]);assert.equal(book.snapshot().messages.filter(message=>message.externalId==='one-source').length,1);
});

test('disconnect and reconnect never revive an old lease while a new lease can send',async t=>{
  const {router,host,request,send}=await fixture(t),old=router.replyLease(request());
  assert.equal(router.canReply({...request(),replyLease:old}),true);
  await router.disconnect('a');assert.equal(router.replyLease(request()),null);
  await router.connect('a');assert.equal(router.canReply({...request(),replyLease:old}),false);
  await assert.rejects(()=>send(undefined,old),expired);assert.equal(host.sent.length,0);
  const fresh=router.replyLease(request());assert.notEqual(fresh.generation,old.generation);
  assert.equal((await send(undefined,fresh)).ok,true);assert.equal(host.sent.length,1);
});

test('host status transitions invalidate leases even without an explicit disconnect action',async t=>{
  const {router,host,request}=await fixture(t),old=router.replyLease(request());
  host.setStatus('a','disconnected');host.setStatus('a','connected');
  assert.equal(router.canReply({...request(),replyLease:old}),false);
  const fresh=router.replyLease(request());assert(fresh);assert.notEqual(fresh.generation,old.generation);
});

test('rebind, plugin reload and account removal permanently invalidate the prior binding lease',async t=>{
  const {router,host,request,a,b,conversation}=await fixture(t);
  const old=router.replyLease(request(b));await router.update('b',{characterId:a.id});await router.connect('b');
  await router.update('b',{characterId:b.id});await router.connect('b');
  assert.equal(router.canReply({...request(b),replyLease:old}),false);
  let fresh=router.replyLease(request(b));assert(fresh);
  await router.reloadPlugin('suna-napcat');await router.connect('a');await router.connect('b');
  assert.equal(router.canReply({...request(b),replyLease:fresh}),false);fresh=router.replyLease(request(b));
  await router.remove('b');await router.create({accountId:'b',characterId:b.id,pluginId:'suna-napcat'});await router.connect('b');
  assert.equal(router.canReply({...request(b),replyLease:fresh}),false);
  assert(router.replyLease({conversation,character:b}));assert.equal(host.sent.length,0);
});

test('self identity changes and disable-enable cycles invalidate leases rather than restoring them',async t=>{
  const {router,host,request,incoming}=await fixture(t);
  const first=router.replyLease(request());host.identities.set('a','1011');await incoming('a');
  assert.equal(router.canReply({...request(),replyLease:first}),false);
  const next=router.replyLease(request());assert.equal(next.selfId,'1011');
  await router.saveConfig('a',{enabled:false});assert.equal(router.replyLease(request()),null);
  await router.saveConfig('a',{enabled:true});assert.equal(router.canReply({...request(),replyLease:next}),false);
  const enabled=router.replyLease(request());await router.saveConfig('a',{disabled:true});await router.saveConfig('a',{disabled:false});
  assert.equal(router.canReply({...request(),replyLease:enabled}),false);assert(router.replyLease(request()));
});

test('leases reject cross-role, cross-conversation and destination tampering before transport',async t=>{
  const {router,host,request,a,b,conversation,send}=await fixture(t),lease=router.replyLease(request());
  const altered=[
    {...request(),character:b},
    request(a,{...conversation,id:'other-conversation'}),
    ...Object.entries({platform:'foreign',targetId:'qq:group:other',externalTargetId:'9999',kind:'private'}).map(([key,value])=>request(a,{...conversation,channelTarget:{...conversation.channelTarget,[key]:value}}))
  ];
  for(const changed of altered){
    assert.equal(router.canReply({...changed,replyLease:lease}),false);
    await assert.rejects(()=>router.send({...changed,message:{text:'must not escape'},replyLease:lease,automatic:true}),expired);
  }
  for(const key of ['accountId','generation','characterId','conversationId','platform','targetId','externalTargetId','kind','selfId']){
    const tampered={...lease,[key]:'tampered'};
    assert.equal(router.canReply({...request(),replyLease:tampered}),false);await assert.rejects(()=>send(a,tampered),expired);
  }
  assert.equal(host.sent.length,0);
});

test('ambiguous same-role group fallback fails closed while an exact account remains usable',async t=>{
  const {router,host,request,a,b,conversation}=await fixture(t);
  assert(router.replyLease(request(b)));
  await router.create({accountId:'b-extra',characterId:b.id,pluginId:'suna-napcat'});await router.connect('b-extra');
  assert.equal(router.replyLease(request(b)),null);assert.equal(router.canReply(request(b)),false);
  await assert.rejects(()=>router.send({...request(b),message:{text:'ambiguous'}}),{code:'CHANNEL_ROUTE_UNAVAILABLE'});
  assert(router.replyLease(request(a)));assert.equal(router.canReply(request(a)),true);
  const exact={...conversation,channelTarget:{...conversation.channelTarget,accountId:'b'}};
  const exactRequest=request(b,exact),lease=router.replyLease(exactRequest);assert.equal(lease.accountId,'b');
  await router.send({...exactRequest,message:{text:'exact'},automatic:true,replyLease:lease});
  assert.equal(host.sent.length,1);assert.equal(host.sent[0].accountId,'b');
});

test('media resolution cannot send after disconnect and reconnect, even through the same account record',async t=>{
  const {book,router,host,b,request}=await fixture(t);
  await router.saveConfig('b',{transport:'webui-action',webuiUrl:'http://127.0.0.1:6100'});
  const lease=router.replyLease(request(b));let entered,release;
  const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);
  book.resolveMedia=async()=>{entered();await held;return '/tmp/fixture-only-lease-image.png';};
  const sending=router.send({...request(b),message:{blocks:[{type:'image',relativePath:'fixture-only.png'}]},automatic:true,replyLease:lease});
  await started;await router.disconnect('b');await router.connect('b');release();
  await assert.rejects(()=>sending,{code:'CHANNEL_ROUTE_UNAVAILABLE'});assert.equal(host.sent.length,0);
});

test('automatic sends require a lease and do not silently fall back to the current account',async t=>{
  const {router,host,request}=await fixture(t);
  for(const replyLease of [undefined,null,{}])await assert.rejects(()=>router.send({...request(),message:{text:'no lease'},automatic:true,...(replyLease===undefined?{}:{replyLease})}),expired);
  assert.equal(host.sent.length,0);
});

test('healthy ingress supplies per-role eligibility and credential-free leases for the canonical group',async t=>{
  const {router,a,b,conversation,admissions,incoming,request}=await fixture(t);
  await incoming('a');assert.equal(admissions.length,1);const event=admissions[0];
  assert.equal(event.dispatch,true);assert.equal(event.conversationId,conversation.id);assert.equal(event.admissionAccountId,'a');assert.equal(event.admissionCharacterId,a.id);
  assert.deepEqual(event.roleEligibility,{[a.id]:true,[b.id]:true});
  assert.deepEqual(Object.keys(event.replyLeases).sort(),[a.id,b.id].sort());
  const allowed=['accountId','generation','characterId','conversationId','platform','targetId','externalTargetId','kind','selfId'].sort();
  for(const character of [a,b]){
    const lease=event.replyLeases[character.id];assert.deepEqual(Object.keys(lease).sort(),allowed);
    assert.equal(router.canReply({...request(character),replyLease:lease}),true);
  }
  assert.doesNotMatch(JSON.stringify(event),/fixture-private-|accessToken|administratorUid|password|credential/i);
});

test('disabled ingress tombstones only its own role and does not poison healthy B admission of the same source',async t=>{
  const {router,a,b,conversation,admissions,incoming}=await fixture(t);
  await router.saveConfig('a',{enabled:false});await incoming('a');
  assert.equal(admissions.length,1);const unavailable=admissions[0];
  assert.equal(unavailable.dispatch,false);assert.equal(unavailable.admissionAccountId,'a');
  assert.deepEqual(unavailable.roleEligibility,{[a.id]:false});assert.deepEqual(unavailable.replyLeases,{});
  assert.equal(Object.hasOwn(unavailable.roleEligibility,b.id),false);
  await incoming('b');const healthy=admissions[1];
  assert.equal(healthy.messageId,unavailable.messageId);assert.equal(healthy.conversationId,conversation.id);
  assert.equal(healthy.admissionAccountId,'b');assert.equal(healthy.admissionCharacterId,b.id);assert.equal(healthy.dispatch,true);
  assert.deepEqual(healthy.roleEligibility,{[a.id]:false,[b.id]:true});
  assert.deepEqual(Object.keys(healthy.replyLeases),[b.id]);assert.equal(healthy.replyLeases[b.id].accountId,'b');
  assert.doesNotMatch(JSON.stringify(admissions),/fixture-private-|accessToken|administratorUid|password|credential/i);
});

test('QQ direct input announces typing once on runtime admission; a broken indicator cannot block the reply', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'qq-private-typing-'));
  const host = new LeaseHost(), notices = [], finished = [];
  let instant = 0, alarm;
  const timers = {now:()=>instant, setTimeout:(fn,delay)=>(alarm={fn,due:instant+delay}), clearTimeout:handle=>{if(handle===alarm)alarm=null;}};
  const until = async check => {
    for (let i=0; i<200 && !check(); i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.ok(check(), 'fixture reached expected processing stage');
  };
  const advance = ms => {instant+=ms;if(alarm && alarm.due<=instant){const {fn}=alarm;alarm=null;fn();}};
  const gate = Promise.withResolvers();
  const execute = host.execute.bind(host);
  let router;
  host.execute = async (accountId, action, params) => {
    if (action !== 'set_input_status') return execute(accountId, action, params);
    notices.push({accountId, params});
    throw new Error('fixture transport does not support typing');
  };
  const book = createBookService({
    dataDir:path.join(dataDir,'book'),
    directInputTimers:timers, runtime:{run:async args => { await gate.promise; await args.tools.send_message({text:'fixture reply'}); finished.push(args.runId); }},
    channels:{
      typing:request => router.typing(request),
      replyLease:request => router.replyLease(request),
      canReply:request => router.canReply(request),
      send:request => router.send(request)
    }
  });
  router = await createChannelRouter({dataDir, book, host, changed(){}, log(){}});
  t.after(async () => {gate.resolve(); await router.close(); await book.close(); await rm(dataDir,{recursive:true,force:true});});
  book.setSettings({toneEnabled:false});
  await router.create({accountId:'a',characterId:'aiko',pluginId:'suna-napcat',config:{autoReply:true}});
  await router.connect('a');
  book.createConversation({channel:'onebot',kind:'direct',participantIds:['aiko'],replyEnabled:true,channelTarget:{
    accountId:'a',platform:'qq',kind:'private',targetId:'qq:private:a:3001',externalTargetId:'3001'
  }});
  const incoming = messageId => router.incoming({accountId:'a',pluginId:'suna-napcat',event:{
    post_type:'message',message_type:'private',self_id:1001,user_id:3001,message_id:messageId,
    message:[{type:'text',data:{text:'fixture hello'}}]
  }});
  const first=incoming('11');
  await until(()=>alarm?.due===5000);
  advance(4500);
  const second=incoming('12');
  await until(()=>alarm?.due===9500);
  advance(4999);
  assert.equal(notices.length,0);
  advance(1);
  await until(()=>notices.length===1);
  const duplicate=incoming('12'), third=incoming('13');
  await until(()=>alarm?.due===14500);
  advance(5000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(notices.length,1,'the next batch is waiting for the active turn');
  gate.resolve();
  await Promise.all([first,second,duplicate,third]);
  await until(()=>finished.length===2);
  const expected={accountId:'a',params:{user_id:'3001',event_type:1}};
  assert.deepEqual(notices,[expected,expected]);
  assert.equal(host.sent.length,2);
  const conversation = book.snapshot().conversations.find(x => x.channelTarget?.externalTargetId === '3001');
  const character = {id:'aiko'}, replyLease = router.replyLease({conversation,character});
  const trigger = {externalId:'11',role:'user',sender:{type:'human',id:'3001'},admissionAccountId:'a'};
  await router.typing({conversation,character,trigger:{...trigger,admissionAccountId:'b'},replyLease});
  await router.typing({conversation,character,trigger:{...trigger,sender:{type:'human',id:'3002'}},replyLease});
  await router.typing({conversation:{...conversation,channelTarget:{...conversation.channelTarget,kind:'group'}},character,trigger,replyLease});
  await router.disconnect('a');
  await router.typing({conversation,character,trigger,replyLease});
  assert.equal(notices.length,2);
});
