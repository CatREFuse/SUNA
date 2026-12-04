import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createBookServer} from '../src/server.mjs';

class FixtureChannelHost extends EventEmitter {
  rows=new Map();
  async init(){}
  listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{enabled:{type:'boolean',default:true}}}];}
  listConnections(){return [...this.rows.values()];}
  async createConnection({accountId}){this.rows.set(accountId,{accountId,status:'connected'});}
  async disconnect(accountId){this.rows.get(accountId).status='disconnected';}
  async close(){this.rows.clear();}
  async execute(_account,action){
    assert.ok(['get_friend_list','get_group_list'].includes(action),`Unexpected Channel action: ${action}`);
    return {status:'ok',retcode:0,data:[]};
  }
}

async function fixture(t) {
  const root=await mkdtemp(path.join(tmpdir(),'suna-group-schedule-'));
  const bookDir=path.join(root,'book'), dbFile=path.join(bookDir,'book.sqlite');
  const runtime={health:async()=>({status:'stopped'}),stop:async()=>{},run:async()=>assert.fail('Schedule views and toggles must not run a model')};
  const workerClient={request:async()=>assert.fail('Schedule views and toggles must not start a Worker')};
  const host=new FixtureChannelHost();
  let app;
  t.after(async()=>{await app?.close();await rm(root,{recursive:true,force:true});});

  const seed=createBookService({dataDir:bookDir,runtime,workerClient});
  seed.setSettings({timeZone:'Asia/Shanghai',background:{enabled:false,diaryEnabled:false,dreamCron:''}});
  const peer=seed.createCharacter({name:'同群角色'}), removed=seed.createCharacter({name:'已移出角色'});
  for(const role of ['aiko',peer.id,removed.id]){
    const {version}=seed.getMomentSettings(role);
    seed.updateMomentSettings(role,{enabled:false,expectedVersion:version});
  }
  const createLocal=(title,participantIds)=>seed.createConversation({title,kind:'group',participantIds});
  const local=createLocal('本地测试群',['aiko',peer.id]), other=createLocal('另一个群',['aiko']);
  const groupTarget={accountId:'primary',platform:'qq',kind:'group',targetId:'qq:group:1001',externalTargetId:'1001'};
  const channel=seed.createConversation({title:'频道测试群',channel:'onebot',kind:'group',participantIds:['aiko',peer.id],
    replyEnabled:false,scheduler:{enabled:false},channelTarget:groupTarget});
  const privateChannel=seed.createConversation({title:'频道私聊',channel:'onebot',kind:'direct',participantIds:['aiko'],
    channelTarget:{...groupTarget,kind:'private',targetId:'qq:private:1002',externalTargetId:'1002'}});
  await seed.close();

  function withDB(fn) {
    const db=new DatabaseSync(dbFile);
    try{return fn(db);}finally{db.close();}
  }
  const future=new Date(Date.now()+86400000).toISOString();
  function addTask(id,conversationId,characterId,extra={}) {
    const task={id,conversationId,characterId,content:id,enable:true,version:1,timezone:'Asia/Shanghai',
      scheduleType:'cron',cron:'@daily',next_run_at:future,...extra};
    withDB(db=>db.prepare("INSERT INTO entities(kind,id,version,payload) VALUES('cron',?,1,?)").run(id,JSON.stringify(task)));
  }
  addTask('local-a',local.id,'aiko');
  addTask('local-b-paused',local.id,peer.id,{enable:false,next_run_at:null,scheduleType:'once',runAt:future});
  addTask('local-removed',local.id,removed.id);
  addTask('local-unknown-role',local.id,'missing-role');
  addTask('other-a',other.id,'aiko');
  addTask('private-a','welcome','aiko');
  addTask('channel-a',channel.id,'aiko',{timezone:'UTC'});
  addTask('channel-b',channel.id,peer.id);
  addTask('channel-private',privateChannel.id,'aiko');

  let csrfToken;
  async function start(){
    app=await createBookServer({projectRoot:root,dataDir:root,port:0,runtime,workerClient,channelHost:host});
    ({csrfToken}=await fetch(app.url+'/api/bootstrap').then(res=>res.json()));
  }
  await start();
  async function call(route,{method='GET',body,csrf=true,origin}={}) {
    const res=await fetch(app.url+'/api'+route,{method,headers:{
      'content-type':'application/json',...(csrf?{'x-sandbook-csrf':csrfToken}:{}),...(origin?{origin}:{}),
    },...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:res.status,body:await res.json(),allow:res.headers.get('allow')};
  }
  function dropParticipant(group,characterId) {
    withDB(db=>{
      const row=db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id=?").get(group.id);
      const stored=JSON.parse(row.payload);
      stored.participantIds=stored.participantIds.filter(id=>id!==characterId);
      db.prepare("UPDATE entities SET payload=? WHERE kind='conversation' AND id=?").run(JSON.stringify(stored),group.id);
    });
  }
  return {get app(){return app;},host,local,other,channel,privateChannel,peer,future,call,dropParticipant,addTask,
    async restart(){await app.close();app=undefined;await start();}};
}

const route=(conversationId,taskId)=>'/conversations/'+encodeURIComponent(conversationId)+'/schedule'+(taskId?'/'+encodeURIComponent(taskId):'');
const post=(enabled,expectedVersion,options={})=>({method:'POST',body:{enabled,expectedVersion},...options});
const settings=enabled=>({method:'PATCH',body:{background:{enabled}}});
function error(result,status,code){
  assert.equal(result.status,status,JSON.stringify(result.body));
  assert.equal(result.body.code,code);
}

test('group schedules scope reads and writes by the current local group, participants and unexpired tasks',async t=>{
  const f=await fixture(t);
  f.addTask('local-expired',f.local.id,'aiko',{scheduleType:'once',runAt:'2001-01-01T00:00:00Z'});
  const local=route(f.local.id), other=route(f.other.id);
  const page=await f.call(local);
  assert.equal(page.status,200);
  assert.equal(page.body.timeZone,'Asia/Shanghai');
  assert.deepEqual(page.body.items.map(row=>[row.id,row.characterId,row.enabled,row.effectiveEnabled]),[
    ['local-a','aiko',true,false],['local-b-paused',f.peer.id,false,false],
  ]);
  assert.equal(page.body.items[1].nextRunAt,null);
  assert.equal(page.body.items[1].runAt,f.future);
  assert.deepEqual((await f.call(other)).body.items.map(row=>row.id),['other-a']);
  assert.deepEqual((await f.call(local)).body,page.body,'switching groups cannot change the query scope');
  for(const id of ['welcome',f.privateChannel.id]){
    error(await f.call(route(id)),400,'GROUP_CONVERSATION_REQUIRED');
    error(await f.call(route(id,'private-a'),post(true,1)),400,'GROUP_CONVERSATION_REQUIRED');
  }
  error(await f.call(route('missing')),404,'CONVERSATION_NOT_FOUND');
  for(const id of ['moments','dream','diary','private-a','other-a','channel-a','local-removed','local-unknown-role','local-expired']){
    error(await f.call(route(f.local.id,id),post(true,1)),404,'TASK_NOT_FOUND');
  }
  error(await f.call(route(f.other.id,'local-b-paused'),post(true,1)),404,'TASK_NOT_FOUND');
  const oldRoleView=await f.call('/characters/aiko/schedule');
  assert.equal(oldRoleView.status,200);
  assert.deepEqual(oldRoleView.body.items.slice(0,3).map(row=>row.id),['moments','dream','diary']);
  assert.ok(oldRoleView.body.items.some(row=>row.id==='private-a'));

  const rowURL=route(f.local.id,'local-b-paused');
  error(await f.call(local,{origin:'https://example.invalid'}),403,'ORIGIN_REJECTED');
  error(await f.call(rowURL,post(true,1,{origin:'https://example.invalid'})),403,'ORIGIN_REJECTED');
  error(await f.call(rowURL,post(true,1,{csrf:false,origin:f.app.url})),403,'CSRF_REQUIRED');
  const wrongVerb=await f.call(rowURL);
  error(wrongVerb,405,'METHOD_NOT_ALLOWED');
  assert.equal(wrongVerb.allow,'POST');
  error(await f.call(rowURL,post(true,undefined)),400,'INVALID_ARGUMENT');
  error(await f.call(rowURL,post('true',1)),400,'INVALID_ARGUMENT');
  error(await f.call(rowURL,post(true,1,{body:{enabled:true,expectedVersion:1,characterId:'aiko'}})),400,'INVALID_ARGUMENT');
  const replies=await Promise.all([f.call(rowURL,post(true,1)),f.call(rowURL,post(true,1))]);
  assert.deepEqual(replies.map(result=>result.status).sort(),[200,409]);
  error(replies.find(result=>result.status===409),409,'VERSION_CONFLICT');
  const enabled=replies.find(result=>result.status===200).body;
  assert.equal(enabled.enabled,true);
  assert.equal(enabled.effectiveEnabled,false,'global background is off');
  assert.equal(enabled.version,2);
  assert.equal((await f.call('/settings',settings(true))).status,200);
  const active=(await f.call(local)).body.items.find(row=>row.id===enabled.id);
  assert.equal(active.effectiveEnabled,true);
  assert.equal(active.nextRunAt,f.future);

  const paused=await f.call(rowURL,post(false,active.version));
  assert.equal(paused.status,200);
  assert.equal(paused.body.enabled,false);
  await f.restart();
  assert.deepEqual((await f.call(local)).body.items.find(row=>row.id===enabled.id),paused.body);
  f.dropParticipant(f.local,f.peer.id);
  error(await f.call(rowURL,post(true,paused.body.version)),404,'TASK_NOT_FOUND');
  assert.deepEqual((await f.call(local)).body.items.map(row=>row.id),['local-a']);
  assert.deepEqual((await f.call(other)).body.items.map(row=>row.id),['other-a']);
});

test('channel group schedules use each role delivery account and keep unavailable schedules editable',async t=>{
  const f=await fixture(t);
  const router=f.app.channelRouter;
  for(const [accountId,characterId] of [['primary','aiko'],['secondary',f.peer.id],['aiko-other','aiko']]){
    await router.create({accountId,characterId,pluginId:'suna-napcat'});
  }
  assert.equal((await f.call('/settings',settings(true))).status,200);
  const url=route(f.channel.id), peerURL=route(f.channel.id,'channel-b');
  async function read(){
    const result=await f.call(url);
    assert.equal(result.status,200);
    assert.deepEqual(result.body.items.map(row=>row.id),['channel-a','channel-b']);
    return result.body.items;
  }
  const initial=await read();
  assert.deepEqual(initial.map(row=>[row.characterId,row.enabled,row.effectiveEnabled,row.timeZone]),[
    ['aiko',true,true,'UTC'],[f.peer.id,true,true,'Asia/Shanghai'],
  ],'exact/unique account routes are usable independently of conversational reply switches');
  f.host.rows.get('secondary').status='disconnected';
  assert.deepEqual((await read()).map(row=>row.effectiveEnabled),[true,false]);
  const disabled=await f.call(peerURL,post(false,1));
  assert.equal(disabled.status,200);
  const enabled=await f.call(peerURL,post(true,disabled.body.version));
  assert.equal(enabled.status,200);
  assert.equal(enabled.body.enabled,true);
  assert.equal(enabled.body.effectiveEnabled,false);
  assert.equal(enabled.body.nextRunAt,null);
  f.host.rows.get('secondary').status='waiting-webhook';
  assert.deepEqual((await read()).map(row=>row.effectiveEnabled),[true,true]);
  await router.saveConfig('secondary',{enabled:false});
  assert.deepEqual((await read()).map(row=>row.effectiveEnabled),[true,false]);
  await router.saveConfig('secondary',{enabled:true});
  await router.create({accountId:'secondary-extra',characterId:f.peer.id,pluginId:'suna-napcat'});
  assert.deepEqual((await read()).map(row=>row.effectiveEnabled),[true,false],'ambiguous peer cannot borrow the origin account');
  f.host.rows.get('primary').status='disconnected';
  assert.deepEqual((await read()).map(row=>row.effectiveEnabled),[false,false],'exact origin binding cannot fall through to another account');
  error(await f.call(route(f.channel.id,'local-a'),post(false,1)),404,'TASK_NOT_FOUND');
  error(await f.call(route(f.local.id,'channel-a'),post(false,1)),404,'TASK_NOT_FOUND');
});
