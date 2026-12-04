import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {nextTick} from 'vue';
import {createBookServer} from '../src/server.mjs';
import {componentFixture} from './vue-setup-fixture.mjs';

class Host extends EventEmitter {
  rows=new Map();sent=[];
  async init(){}
  listPlugins(){return [{id:'suna-napcat',platform:'qq',administratorProtocol:{version:1,field:'administratorUid',scope:'character-account',managedBy:'host'},configSchema:{autoReply:{type:'boolean',default:false}}}];}
  listConnections(){return [...this.rows.values()];}
  async createConnection({accountId}){this.rows.set(accountId,{accountId,status:'connected'});}
  async close(){this.rows.clear();}
  async execute(accountId,action,args){
    if(['get_group_list','get_friend_list'].includes(action))return {status:'ok',retcode:0,data:[]};
    assert.equal(action,'send_msg');this.sent.push({accountId,args});
    return {status:'ok',retcode:0,data:{message_id:'fixture-'+this.sent.length}};
  }
}

test('the private reply control persists through HTTP and ordinary members dispatch only after enabling their conversation',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'suna-channel-private-settings-'));
  const host=new Host(),calls=[];
  let app,csrf,requestSequence=0;
  const runtime={health:async()=>({status:'stopped'}),stop:async()=>{},run:async request=>{
    calls.push({conversationId:request.conversation.id,route:request.route});
    await request.tools.send_message({content:'Isolated private reply'});
    return {};
  }};
  t.after(async()=>{await app?.close();await rm(root,{recursive:true,force:true});});
  app=await createBookServer({projectRoot:root,dataDir:root,port:0,runtime,channelHost:host,workerClient:{request:async()=>assert.fail('Unexpected Worker')}});
  app.book.setSettings({toneEnabled:false,background:{enabled:false}});
  await app.channelRouter.create({accountId:'fixture-account',characterId:'aiko',pluginId:'suna-napcat',config:{autoReply:false}});
  ({csrfToken:csrf}=await fetch(app.url+'/api/bootstrap').then(r=>r.json()));
  async function request(url,body,method){
    const res=await fetch(app.url+'/api'+url,{method:method??(body===undefined?'GET':'POST'),
      headers:{'content-type':'application/json','x-sandbook-csrf':csrf},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const data=await res.json();
    if(!res.ok)throw Object.assign(Error(data.error),{status:res.status,code:data.code});
    return data;
  }
  function incoming(user=2001){
    return app.channelRouter.incoming({accountId:'fixture-account',pluginId:'suna-napcat',
      event:{post_type:'message',message_type:'private',self_id:1001,user_id:user,message_id:String(++requestSequence),
        sender:{nickname:'Fixture member'},message:[{type:'text',data:{text:'Fixture ordinary member'}}]}});
  }
  await incoming();
  const target=app.book.snapshot().conversations.find(c=>c.channel==='onebot');
  assert.equal(target.replyEnabled,false);
  assert.equal(calls.length,0);
  const control=await componentFixture(t,'components/ChannelReplyControls.vue',
    {conversation:target,active:true,schedulerEnabled:false},{request});
  assert.equal(await control.ui.save('replyEnabled',true),true);
  assert.equal(control.ui.replyEnabled.value,true);
  const enabled=app.book.snapshot().conversations.find(c=>c.id===target.id);
  assert.equal(enabled.replyEnabled,true);
  assert.equal(app.channelRouter.list().connections[0].config.autoReply,false);
  assert.equal(app.channelRouter.isAdministrator({conversation:enabled,character:{id:'aiko'},sender:{id:'2001',type:'human'}}),false);
  await incoming();assert.equal(calls.length,1);assert.equal(calls[0].route,'direct');
  assert.equal(host.sent.length,1);assert.equal(host.sent[0].args.user_id,'2001');
  await incoming(2002);assert.equal(calls.length,1,'another peer stays off');
  control.props.conversation=app.book.snapshot().conversations.find(c=>c.id===target.id);await nextTick();
  assert.equal(await control.ui.save('replyEnabled',false),true);
  await incoming();assert.equal(calls.length,1,'disabling stops new dispatch');
  assert.equal(host.sent.length,1);

  const stale=app.book.snapshot().conversations.find(c=>c.id===target.id);
  control.props.conversation=stale;
  app.book.updateConversation(target.id,{replyEnabled:false,expectedVersion:stale.version});
  assert.equal(await control.ui.save('replyEnabled',true),false);
  assert.match(control.ui.operation.value.error,/更新|版本|刷新/);
  assert.equal(app.book.snapshot().conversations.find(c=>c.id===target.id).replyEnabled,false);
});

test('scoped private permission updates use the native endpoint and preserve unrelated role/account scopes',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'suna-channel-private-permission-'));
  let app;
  t.after(async()=>{await app?.close();await rm(root,{recursive:true,force:true});});
  app=await createBookServer({projectRoot:root,dataDir:root,port:0,channelHost:new Host(),
    runtime:{health:async()=>({status:'stopped'}),stop:async()=>{},run:async()=>assert.fail('No model needed')}});
  app.book.setSettings({background:{enabled:false}});
  const scoped=app.book.createConversation({title:'Fixture private',channel:'onebot',kind:'direct',participantIds:['aiko'],
    channelTarget:{accountId:'fixture-account',platform:'qq',kind:'private',targetId:'fixture-private'}});
  const second=app.book.createConversation({title:'Other peer',channel:'onebot',kind:'direct',participantIds:['aiko'],
    channelTarget:{accountId:'fixture-account',platform:'qq',kind:'private',targetId:'fixture-other'}});
  async function request(url,body,method){
    const res=await fetch(app.url+'/api'+url,{method:method??(body===undefined?'GET':'POST'),
      headers:{'content-type':'application/json',...app.nativeHeaders},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const value=await res.json();if(!res.ok)throw Object.assign(Error(value.error),{code:value.code,status:res.status});return value;
  }
  await assert.rejects(request('/permissions',{characterId:'aiko',tool:'recall_memory',scope:'conversation',conversationId:scoped.id,field:'direct',value:'everyone',expectedVersion:app.book.getPermissions().version},'POST'),{code:'CHANNEL_PERMISSION_UNAVAILABLE'});
  await app.channelRouter.create({accountId:'fixture-account',characterId:'aiko',pluginId:'suna-napcat'});
  await app.channelRouter.setAdministrator('fixture-account',{characterId:'aiko',administratorUid:'90001'});
  app.book.setPermission({characterId:'aiko',tool:'recall_memory',scope:'role',field:'direct',value:'admins',expectedVersion:app.book.getPermissions().version});
  const before=app.book.getPermissions().records;
  const snapshot=app.channelRouter.decorateSnapshot(app.book.snapshot());
  const editor=await componentFixture(t,'components/PermissionSettings.vue',
    {state:snapshot,characterId:'aiko',conversationId:scoped.id,active:true},
    {request,window:{sandbook:{setToolPermission:body=>request('/permissions',body,'POST')}}});
  for(let n=0;n<50&&!editor.ui.status.value;n++)await new Promise(resolve=>setTimeout(resolve,5));
  await nextTick();
  assert.equal(editor.ui.conversationId.value,scoped.id);
  assert.equal(editor.ui.accountId.value,'fixture-account');
  assert.equal(await editor.ui.change('conversation','recall_memory','direct','everyone'),true);
  const after=app.book.getPermissions().records;
  assert.deepEqual(after.filter(row=>row.scope!=='conversation'),before);
  const changed=after.find(row=>row.scope==='conversation');
  assert.equal(changed.conversationId,scoped.id);
  assert.deepEqual(changed.policy,{direct:'everyone'});
  assert.equal(after.some(row=>row.conversationId===second.id),false);
  assert.equal(await editor.ui.change('role','recall_memory','direct','everyone'),false);
});
