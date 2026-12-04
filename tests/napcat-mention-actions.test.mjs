import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ChannelHost} from '../src/channels/core.mjs';
import {packageChannels} from '../scripts/package-channels.mjs';
import { createAdapter } from '../plugins/channels/napcat/index.mjs';
function fixture(t, transport = 'webui-action') {
  const calls = [], state = { online: true, selfId: '10001', hold: null, voiceErrors: [] };
  const adapter = createAdapter({ config: { transport, httpUrl: 'http://127.0.0.1:3000', webhookToken: 'fixture', webuiUrl: 'http://127.0.0.1:6099', webuiToken: 'fixture', expectedSelfId: '10001' }, emit() {}, fetch: async (url, options) => {
    const route = new URL(url).pathname, body = JSON.parse(options.body); calls.push({ route, body });
    const voice=()=>state.voiceErrors.length?{status:'failed',retcode:200,wording:state.voiceErrors.shift()}:{status:'ok',retcode:0,data:{text:'语音文字'}};
    if (transport === 'http') return Response.json(route === '/fetch_ptt_text' ? voice() : { status: 'ok', retcode: 0, data: route === '/get_status' ? { online: true } : route === '/get_login_info' ? { user_id: state.selfId } : [] });
    let data;
    if (route === '/api/auth/login') data = { Credential: 'fixture' };
    else if (route === '/api/QQLogin/CheckLoginStatus') data = { isLogin: true };
    else if (route === '/api/QQLogin/GetQQLoginInfo') { await state.hold?.(); data = { online: state.online, uin: state.selfId }; }
    else if (route === '/api/Debug/call') data = body.action==='fetch_ptt_text'?voice():body.action==='send_msg'?{status:'ok',retcode:0,data:{message_id:'9001'}}:{ status: 'ok', retcode: 0, data: [{ user_id: '12345', card: '昵称' }] };
    else assert.fail('unexpected fixture route');
    return Response.json({ code: 0, data });
  } }); t.after(() => adapter.stop()); return { adapter, calls, state };
}
test('member lookup rechecks identity with only an exact group ID and no send action', async t => {
  const s = fixture(t); await s.adapter.start(); await s.adapter.execute('get_group_member_list', { group_id: '12345' });
  assert.equal(s.calls.filter(c => c.route === '/api/QQLogin/GetQQLoginInfo').length, 2);
  assert.deepEqual(s.calls.filter(c => c.route === '/api/Debug/call').map(c => c.body), [{ action: 'get_group_member_list', params: { group_id: '12345' } }]);
  s.state.selfId = 'other'; await assert.rejects(s.adapter.execute('get_group_member_list', { group_id: '12345' }), /ACCOUNT_MISMATCH/);
  s.state.selfId = '10001'; s.state.online = false; await assert.rejects(s.adapter.execute('get_group_member_list', { group_id: '12345' }), /NOT_LOGGED_IN/);
  assert.equal(s.calls.filter(c => c.route === '/api/Debug/call').length, 1);
});
test('member params and disconnect during identity check cannot issue a lookup', async t => {
  const s = fixture(t); for (const params of [{}, null, [], { group_id: '123\n45' }, { group_id: 'all' }, { group_id: '12345', user_id: 'other' }, { group_id: Number.MAX_SAFE_INTEGER + 1 }, { group_id: '12345', no_cache: 'true' }]) await assert.rejects(s.adapter.execute('get_group_member_list', params), /MEMBER_PARAMS_INVALID/);
  assert.equal(s.calls.length, 0); await s.adapter.start(); let enter, release;
  const arrived = new Promise(resolve => { enter = resolve; }); s.state.hold = () => new Promise(resolve => { release = resolve; enter(); });
  const pending = s.adapter.execute('get_group_member_list', { group_id: '12345' }); await arrived; await s.adapter.stop(); release(); await assert.rejects(pending, /NOT_CONNECTED/);
  assert.equal(s.calls.filter(c => c.route === '/api/Debug/call').length, 0);
});
test('HTTP member names cannot be read through an endpoint whose QQ identity switched', async t => {
  const s = fixture(t, 'http'); await s.adapter.start(); s.state.selfId = '20002'; await assert.rejects(s.adapter.execute('get_group_member_list', { group_id: '12345' }), /ACCOUNT_MISMATCH/);
  assert.equal(s.calls.some(c => c.route === '/get_group_member_list'), false);
  s.state.selfId = '10001'; await s.adapter.execute('get_group_member_list', { group_id: 12345, no_cache: true });
  assert.deepEqual(s.calls.at(-1), { route: '/get_group_member_list', body: { group_id: '12345', no_cache: true } });
});

for (const transport of ['http', 'webui-action']) {
  test(transport+' retries when the QQ transcript is not visible immediately, with the same message ID',async t=>{
    const {adapter,calls,state}=fixture(t,transport);
    await adapter.start();
    state.voiceErrors=['获取语音转文字结果失败'];
    const params={message_id:'769'};
    const voice=()=>calls.filter(c=>c.route==='/fetch_ptt_text'||c.body.action==='fetch_ptt_text');
    assert.equal((await adapter.execute('fetch_ptt_text',params)).data.text,'语音文字');
    assert.deepEqual(voice().map(c=>c.body.params??c.body),[params,params]);
    state.voiceErrors=['消息中不包含语音'];
    await assert.rejects(adapter.execute('fetch_ptt_text',params),/NAPCAT_ACTION_FAILED_200/);
    assert.equal(voice().length,3);
  });
  test(transport+' binds official voice conversion to one verified inbound ID',async t=>{
    const {adapter,calls,state}=fixture(t,transport);
    await adapter.start();
    const params={message_id:'-9007199254740999'};
    await adapter.execute('fetch_ptt_text',params);
    const voice=()=>calls.filter(c=>c.route==='/fetch_ptt_text'||c.body.action==='fetch_ptt_text');
    assert.deepEqual(voice().map(c=>c.body.params??c.body),[params]);
    for(const input of [{message_id:'0'},{message_id:'not-an-id'},{message_id:Number.MAX_SAFE_INTEGER+1},{...params,file:'/tmp/any'}])
      await assert.rejects(adapter.execute('fetch_ptt_text',input),/PTT_PARAMS_INVALID/);
    state.selfId='43210';
    await assert.rejects(adapter.execute('fetch_ptt_text',params),/ACCOUNT_MISMATCH/);
    assert.equal(voice().length,1);
  });
  test(transport + ' checks QQ identity and emits private typing without a message receipt', async t => {
    const {adapter, calls, state} = fixture(t, transport);
    await adapter.start();
    const payload = {user_id:'67890', event_type:1};
    await adapter.execute('set_input_status', payload);
    const types = () => calls.filter(c => c.route === '/set_input_status' || c.body.action === 'set_input_status');
    assert.deepEqual(types().map(c => c.body.params ?? c.body), [payload]);
    state.selfId = '43210';
    await assert.rejects(adapter.execute('set_input_status', payload), /ACCOUNT_MISMATCH/);
    await assert.rejects(adapter.execute('set_input_status', {...payload,group_id:'12345'}), /PARAMS_INVALID/);
    assert.equal(types().length, 1);
  });
}

test('disconnect cancels a pending QQ voice retry without a later request',async t=>{
  const {adapter,calls,state}=fixture(t);
  await adapter.start();
  state.voiceErrors=['获取语音转文字结果失败'];
  const pending=adapter.execute('fetch_ptt_text',{message_id:'574'});
  const voice=()=>calls.filter(c=>c.body.action==='fetch_ptt_text');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(voice().length,1);
  await adapter.stop();
  await assert.rejects(pending,/NAPCAT_NOT_CONNECTED/);
  assert.equal(voice().length,1);
});

for(const transport of ['http','webui-action']){
  test(transport+' authorizes an exact uncached group member lookup through the authenticated bot',async t=>{
    const {adapter,calls,state}=fixture(t,transport);
    await adapter.start();
    const params={group_id:'20001',user_id:'30001',no_cache:true};
    for(const invalid of [{...params,no_cache:false},{...params,user_id:['30001']},{...params,group_id:'elsewhere'}])
      await assert.rejects(adapter.execute('get_group_member_info',invalid),/MEMBER_PARAMS_INVALID/);
    await adapter.execute('get_group_member_info',params);
    const requests=()=>calls.filter(x=>x.route==='/get_group_member_info'||x.body.action==='get_group_member_info');
    assert.deepEqual(requests().map(x=>x.body.params??x.body),[params]);
    state.selfId='10002';
    await assert.rejects(adapter.execute('get_group_member_info',params),/ACCOUNT_MISMATCH/);
    assert.equal(requests().length,1);
  });
}


test('ChannelHost installs and executes the new NapCat package member and voice actions',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'suna-napcat-host-action-'));
  const observed=[];
  const host=new ChannelHost({pluginRoot:path.join(root,'installed'),fetch:async(url,options)=>{
    const route=new URL(url).pathname;
    if(route==='/get_status')return Response.json({status:'ok',retcode:0,data:{online:true}});
    if(route==='/get_login_info')return Response.json({status:'ok',retcode:0,data:{user_id:'10001'}});
    observed.push({route,params:JSON.parse(options.body)});
    if(route==='/fetch_ptt_text')return Response.json({status:'ok',retcode:0,data:{text:'语音原文'}});
    if(route==='/send_msg')return Response.json({status:'ok',retcode:0,data:{message_id:'9001'}});
    assert.equal(route,'/get_group_member_info');
    return Response.json({status:'ok',retcode:0,data:{group_id:'20001',user_id:'30001',role:'admin'}});
  }});
  t.after(async()=>{await host.close();await rm(root,{recursive:true,force:true});});
  const archive=(await packageChannels(path.join(root,'archives'))).find(row=>row.id==='suna-napcat');
  assert.equal(archive.version,'0.3.15');
  await host.init();
  await host.importPlugin(archive.path);
  await host.createConnection({pluginId:'suna-napcat',accountId:'bound',config:{
    transport:'http',httpUrl:'http://127.0.0.1:3000',webhookToken:'fixture',expectedSelfId:'10001',
  }});
  await host.connect('bound');
  const params={group_id:'20001',user_id:'30001',no_cache:true};
  const result=await host.execute('bound','get_group_member_info',params);
  assert.equal(result.data.role,'admin');
  assert.equal((await host.execute('bound','fetch_ptt_text',{message_id:'77'})).data.text,'语音原文');
  assert(host.listPlugins()[0].capabilities.includes('structured-citation-v1'));
  const message=[{type:'at',data:{qq:'30001'}},{type:'text',data:{text:'真实正文'}}];
  await host.execute('bound','send_msg',{message_type:'group',group_id:'20001',message,citation:{messageId:'-7654'}});
  assert.deepEqual(observed,[{route:'/get_group_member_info',params},{route:'/fetch_ptt_text',params:{message_id:'77'}},{route:'/send_msg',params:{message_type:'group',group_id:'20001',message:[{type:'reply',data:{id:'-7654'}},...message],reply_to:'-7654'}}]);
});


test('WebUI adapter converts structured cites and rejects mixed or injected metadata before network calls',async t=>{
 const {adapter,calls}=fixture(t);
 await adapter.start();
 const message=[{type:'at',data:{qq:'30001'}},{type:'text',data:{text:'只发送正文'}}];
 const params={message_type:'group',group_id:'20001',message};
 const sent=()=>calls.filter(call=>call.body?.action==='send_msg');
 for(const bad of [{messageId:'123 <cite>'},{messageId:'-23',text:'私人引文'},{messageId:'-23',status:'visible'},[],null])
  await assert.rejects(adapter.execute('send_msg',{...params,citation:bad}),{code:'NAPCAT_CITATION_INVALID'});
 await assert.rejects(adapter.execute('send_msg',{...params,reply_to:'32',citation:{messageId:'-23'}}),{code:'NAPCAT_CITATION_INVALID'});
 assert.equal(sent().length,0);
 await adapter.execute('send_msg',{...params,citation:{messageId:'-23'}});
 assert.deepEqual(sent()[0].body.params,{...params,message:[{type:'reply',data:{id:'-23'}},...message],reply_to:'-23'});
});
