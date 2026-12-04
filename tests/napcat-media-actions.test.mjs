import test from 'node:test';import assert from 'node:assert/strict';
import {createAdapter} from '../plugins/channels/napcat/index.mjs';
function fixture(t){const calls=[],state={online:true,uin:'1001',result:{status:'ok',retcode:0,data:{url:'https://multimedia.nt.qq.com.cn/download?fixture=refreshed'}}};
 const fetch=async(url,options)=>{const route=new URL(url).pathname,body=JSON.parse(options.body);calls.push({route,body});let data;
 if(route==='/api/auth/login')data={Credential:'fixture-credential'};
 else if(route==='/api/QQLogin/CheckLoginStatus')data={isLogin:true};
 else if(route==='/api/QQLogin/GetQQLoginInfo'){if(state.beforeIdentity)await state.beforeIdentity();data={online:state.online,uin:state.uin};}
 else if(route==='/api/Debug/call')data=state.result;
 else throw Error('unexpected fixture route');return Response.json({code:0,data});};
 const adapter=createAdapter({config:{transport:'webui-action',webuiUrl:'http://127.0.0.1:6099',webuiToken:'fixture',expectedSelfId:'1001'},emit(){throw Error('no events expected')},fetch});t.after(()=>adapter.stop());return{adapter,calls,state};}
test('media actions resolve recorded file identifiers through the current authenticated WebUI account',async t=>{
 const {adapter,calls}=fixture(t);await adapter.start();
 const token='B4-encoded/QQ+file=value';const image=await adapter.execute('get_image',{file:token});assert.equal(image.data.url,'https://multimedia.nt.qq.com.cn/download?fixture=refreshed');
 await adapter.execute('get_file',{file_id:token});
 assert.deepEqual(calls.filter(c=>c.route==='/api/Debug/call').map(c=>c.body),[{action:'get_image',params:{file:token}},{action:'get_file',params:{file_id:token}}]);
 assert.equal(calls.filter(c=>c.route==='/api/QQLogin/GetQQLoginInfo').length,3,'start plus one identity check per media action');
 assert.equal(calls.some(c=>c.body.action?.startsWith('send_')),false);
});
test('media actions reject malformed parameters before authentication or network access',async t=>{
 const {adapter,calls}=fixture(t);
 for(const params of [{},null,[],{file:''},{file:' '},{file:3},{file:'a\0b'},{file:'a\nb'},{file:'a'.repeat(8193)},{file:'a',user_id:'other'},Object.create({file:'inherited'})])await assert.rejects(adapter.execute('get_image',params),/MEDIA_PARAMS_INVALID/);
 await assert.rejects(adapter.execute('get_file',{file:'id'}),/NOT_CONNECTED/);assert.equal(calls.length,0);
});
test('offline, switched identity and stop during lookup cannot issue a media request',async t=>{
 const {adapter,calls,state}=fixture(t);await adapter.start();state.online=false;await assert.rejects(adapter.execute('get_image',{file:'id'}),/NOT_LOGGED_IN/);
 state.online=true;state.uin='other';await assert.rejects(adapter.execute('get_file',{file_id:'id'}),/ACCOUNT_MISMATCH/);state.uin='1001';
 let arrive,release;const arrived=new Promise(r=>arrive=r);state.beforeIdentity=()=>new Promise(r=>{release=r;arrive()});const pending=adapter.execute('get_image',{file:'id'});await arrived;await adapter.stop();release();await assert.rejects(pending,/NOT_CONNECTED/);
 assert.equal(calls.filter(c=>c.route==='/api/Debug/call').length,0);
});
test('media failures preserve sanitized action errors and do not retry or emit sends',async t=>{
 const {adapter,calls,state}=fixture(t);await adapter.start();state.result={status:'failed',retcode:1200,message:'https://private.invalid/secret'};
 await assert.rejects(adapter.execute('get_image',{file:'id'}),e=>e.message==='NAPCAT_ACTION_FAILED_1200');
 assert.equal(calls.filter(c=>c.route==='/api/Debug/call').length,1);
 await assert.rejects(adapter.execute('get_video',{file:'id'}),/ACTION_UNSUPPORTED/);
});
test('OneBot HTTP supports the same read-only media identifiers on the configured endpoint',async t=>{
 const calls=[];const adapter=createAdapter({config:{httpUrl:'http://127.0.0.1:3000',webhookToken:'fixture'},emit(){},fetch:async(url,options)=>{calls.push({path:new URL(url).pathname,body:JSON.parse(options.body)});return Response.json({status:'ok',retcode:0,data:new URL(url).pathname==='/get_status'?{online:true}:{url:'https://gchat.qpic.cn/fixture'}})}});t.after(()=>adapter.stop());await adapter.start();await adapter.execute('get_file',{file_id:'file-id'});assert.deepEqual(calls.at(-1),{path:'/get_file',body:{file_id:'file-id'}});
});

test('message lookup distinguishes exact missing-message replies from transport or timeout failures',async t=>{
 const {adapter,state}=fixture(t);
 await adapter.start();
 state.result={status:'failed',retcode:1200,message:'消息不存在或已被撤回'};
 await assert.rejects(adapter.execute('get_msg',{message_id:'101'}),{code:'NAPCAT_MESSAGE_NOT_FOUND'});
 state.result={status:'failed',retcode:1200,message:'消息不存在或已被撤回: PromiseTimer: timed out'};
 await assert.rejects(adapter.execute('get_msg',{message_id:'101'}),{message:'NAPCAT_ACTION_FAILED_1200'});
});

test('private history readback checks the logged-in account and limits its lookup to one peer',async t=>{
 const {adapter,calls,state}=fixture(t);
 await assert.rejects(adapter.execute('get_friend_msg_history',{user_id:'300001',count:5}),/PRIVATE_HISTORY_PARAMS_INVALID/);
 assert.equal(calls.length,0);
 await adapter.start();
 await adapter.execute('get_friend_msg_history',{user_id:'300001',count:4});
 assert.deepEqual(calls.filter(call=>call.route==='/api/Debug/call').map(call=>call.body),[
   {action:'get_friend_msg_history',params:{user_id:300001,count:4,disable_get_url:true,parse_mult_msg:false}},
 ]);
 state.uin='not-the-bound-account';
 await assert.rejects(adapter.execute('get_friend_msg_history',{user_id:'300001',count:1}),/ACCOUNT_MISMATCH/);
 assert.equal(calls.filter(call=>call.route==='/api/Debug/call').length,1);
});
