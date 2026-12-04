import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {createAdapter} from '../plugins/channels/napcat/index.mjs';

const bundle=()=>({message_type:'private',user_id:'123456',message:[{type:'reply',data:{id:'987'}},{type:'text',data:{text:'caption'}},{type:'file',data:{file:'file:///fixture/archive.bin',name:'report.txt'}}]});
function adapterFixture(t,transport='webui-action',remote=false){
 const calls=[],state={online:true,uin:'1001',result:{status:'ok',retcode:0,data:{message_id:'18446744073709551615'}}};
 const adapter=createAdapter({config:transport==='http'?{httpUrl:remote?'https://remote.invalid':'http://127.0.0.1:3000',webhookToken:'fixture',expectedSelfId:'1001'}:{transport,webuiUrl:remote?'https://remote.invalid':'http://127.0.0.1:6099',webuiToken:'fixture',expectedSelfId:'1001'},emit(){},fetch:async(url,options)=>{
  const route=new URL(url).pathname,body=JSON.parse(options.body);calls.push({route,body});let data;
  if(route==='/api/auth/login')data={Credential:'fixture'};
  else if(route==='/api/QQLogin/CheckLoginStatus')data={isLogin:true};
  else if(route==='/api/QQLogin/GetQQLoginInfo'){await state.beforeIdentity?.();data={online:state.online,uin:state.uin};}
  else if(route==='/get_status')return Response.json({status:'ok',retcode:0,data:{online:state.online,good:true}});
  else if(route==='/get_login_info'){await state.beforeIdentity?.();return Response.json({status:'ok',retcode:0,data:{user_id:state.uin}});}
  else if(route==='/api/Debug/call'||route==='/send_msg'){await state.beforeSend?.();if(state.sendError)throw Error('sensitive transport error');return Response.json(route==='/send_msg'?state.result:{code:0,data:state.result});}
  else throw Error('unexpected route');
  return Response.json({code:0,data});
 }});t.after(()=>adapter.stop());return{adapter,calls,state,sends:()=>calls.filter(c=>c.route==='/api/Debug/call'||c.route==='/send_msg')};
}
for(const transport of ['http','webui-action']){
 test(`${transport} native file sends one ordered bundle and preserves the platform message ID`,async t=>{
  const f=adapterFixture(t,transport);await f.adapter.start();const params=bundle();assert.equal((await f.adapter.execute('send_msg',params)).data.message_id,'18446744073709551615');assert.equal(f.sends().length,1);assert.deepEqual(f.sends()[0].body.params??f.sends()[0].body,params);
 });
 test(`${transport} invalid file shapes and remote endpoints fail before dispatch`,async t=>{
  const f=adapterFixture(t,transport);await f.adapter.start();
  for(const data of [{file:'/tmp/a',name:'a'},{file:'https://public.invalid/a',name:'a'},{file:'base64://YQ==',name:'a'},{file:'file:///tmp/../a',name:'a'},{file:'file:///tmp/a?secret=1',name:'a'},{file:'file://localhost/tmp/a',name:'a'},{file:'file:///tmp/a',name:'../a'},{file:'file:///tmp/a',name:'a',url:'https://secret.invalid'}]){const p=bundle();p.message[2].data=data;await assert.rejects(f.adapter.execute('send_msg',p),/FILE_PARAMS_INVALID/);}
  assert.equal(f.sends().length,0);const remote=adapterFixture(t,transport,true);await remote.adapter.start();await assert.rejects(remote.adapter.execute('send_msg',bundle()),/FILE_TRANSPORT_UNSUPPORTED/);assert.equal(remote.sends().length,0);
 });
 test(`${transport} offline, account switch and stop during identity do not send`,async t=>{
  const f=adapterFixture(t,transport);await f.adapter.start();f.state.online=false;await assert.rejects(f.adapter.execute('send_msg',bundle()),/NOT_LOGGED_IN/);f.state.online=true;f.state.uin='2002';await assert.rejects(f.adapter.execute('send_msg',bundle()),/ACCOUNT_MISMATCH/);f.state.uin='1001';
  let release,arrive;const arrived=new Promise(r=>arrive=r);f.state.beforeIdentity=()=>new Promise(r=>{release=r;arrive()});const pending=f.adapter.execute('send_msg',bundle());await arrived;await f.adapter.stop();release();await assert.rejects(pending,/NOT_CONNECTED/);assert.equal(f.sends().length,0);
 });
 test(`${transport} dispatch timeout and malformed or missing receipt stay uncertain without retry`,async t=>{
  const f=adapterFixture(t,transport);await f.adapter.start();
  for(const result of [{status:'ok',retcode:0,data:{file_id:'not-message-id'}},{status:'ok',retcode:0,data:{message_id:1.5}},{}]){f.state.result=result;await assert.rejects(f.adapter.execute('send_msg',bundle()),e=>e.deliveryUncertain===true&&e.code==='NAPCAT_FILE_DELIVERY_UNCERTAIN');}
  f.state.sendError=true;await assert.rejects(f.adapter.execute('send_msg',bundle()),e=>e.deliveryUncertain===true&&!e.message.includes('sensitive'));assert.equal(f.sends().length,4);
 });
 test(`${transport} explicit failure is sanitized and a stop after dispatch is uncertain`,async t=>{
  const f=adapterFixture(t,transport);await f.adapter.start();f.state.result={status:'failed',retcode:1200,message:'private filename'};await assert.rejects(f.adapter.execute('send_msg',bundle()),e=>e.code==='NAPCAT_ACTION_FAILED_1200'&&!e.deliveryUncertain);
  f.state.result={status:'ok',retcode:0,data:{message_id:'123'}};f.state.beforeSend=()=>f.adapter.stop();await assert.rejects(f.adapter.execute('send_msg',bundle()),e=>e.deliveryUncertain===true);assert.equal(f.sends().length,2);
 });
 test(`${transport} snapshots the complete bundle before asynchronous preflight`,async t=>{
  const f=adapterFixture(t,transport);await f.adapter.start();const params=bundle();f.state.beforeIdentity=()=>{params.user_id='999';params.message[2].data.file='file:///other.bin';};await f.adapter.execute('send_msg',params);const sent=f.sends()[0].body.params??f.sends()[0].body;assert.equal(sent.user_id,'123456');assert.equal(sent.message[2].data.file,'file:///fixture/archive.bin');
 });
}

// Execute the provisioned vendor's actual conversion/controller methods against
// local stubs. This is a source-contract check, never a live QQ send or proof
// that QQ accepts every file/text/reply combination.
let vendor;
try{vendor=await readFile(new URL('../runtime/napcat/shell/napcat.mjs',import.meta.url),'utf8');}catch(error){if(error.code!=='ENOENT')throw error;}
function section(start,end){const a=vendor.indexOf(start),b=vendor.indexOf(end,a+start.length);assert(a>=0&&b>a,'Provisioned NapCat contract changed');return vendor.slice(a,b).trim();}
function vendorFixture(){
 const calls=[],qa=value=>value;
 const context={qa,e1e:(segments,type)=>segments.filter(s=>s.type===type).length,ze:{node:'node',file:'file'},Dw:segment=>segment.type==='node',
  J2:async(_core,target,kind)=>({kind,...target}),Wr:async(_temp,file)=>({success:true,path:file.slice('file://'.length),fileName:'archive.bin',isLocal:true}),
  _e:{FILE:3,PTT:4,VIDEO:5,PIC:2},$A:()=>1000,oae:()=>1000,nt:{createUniqueMsgId:()=> '18446744073709551615'},zye:{addFiles(){}}};
 const controller=vm.runInNewContext('({'+section('  async base_handle(e, n = 0) {','  async uploadForwardedNodesPacket(')+'})',context);
 const checker=vm.runInNewContext('({'+section('  async check(e) {\n    const n = qa(e.message)','  async _handle(e) {\n    return this.base_handle(e);')+'})',context);
 const helper=vm.runInNewContext('({'+section('  async handleOb11FileLikeMessage({ data: e }','  async handleObfuckName(')+'})',context);
 const fileFactory=vm.runInNewContext('(function(){return({'+section('    [ze.file]: async (e, n) => {','    [ze.video]: async (e, n) => {')+'})})',context);
 const send=vm.runInNewContext('({'+section('  async sendMsgWithOb11UniqueId(e, n, r, i) {','  async handleOb11FileLikeMessage(')+'})',context);
 const target={core:{NapCatTempPath:'/fixture/temp',context:{logger:{logError(){}}},apis:{FileApi:{createValidSendFileElement:async(_context,path,name)=>({elementType:3,fileElement:{filePath:path,fileName:name,fileSize:'7'}})},MsgApi:{sendMsg:async(peer,elements)=>{calls.push({peer,elements});return {msgId:'native-only'};}}}},obContext:{configLoader:{configData:{timeout:{}}},apis:{MsgApi:{}}},handleObfuckName:async()=>undefined,...helper};
 const file=fileFactory.call(target);
 target.obContext.apis.FileApi=target.core.apis.FileApi;
 target.obContext.apis.MsgApi.createSendElements=async(segments,peer)=>({sendElements:await Promise.all(segments.map(segment=>segment.type==='file'?file.file.call(target,segment,{peer,deleteAfterSentFiles:[]}):{fixtureSegment:segment})),deleteAfterSentFiles:[]});
 target.obContext.apis.MsgApi.sendMsgWithOb11UniqueId=(...args)=>send.sendMsgWithOb11UniqueId.call(target,...args);
 return {calls,target,controller,checker};
}
for(const kind of ['group','private'])test(`provisioned NapCat source routes native file through ${kind} send_msg with a message ID`,{skip:!vendor},async()=>{
 const f=vendorFixture(),segments=[{type:'reply',data:{id:'12345'}},{type:'text',data:{text:'fixture caption'}},{type:'file',data:{file:'file:///fixture/archive.bin',name:'report.txt'}}],params={message_type:kind,[kind==='group'?'group_id':'user_id']:'123456',message:segments};
 assert.equal((await f.checker.check(params)).valid,true);
 const result=await f.controller.base_handle.call(f.target,params);
 assert.equal(result.message_id,'18446744073709551615');assert.equal(f.calls.length,1);
 assert.equal(f.calls[0].peer.kind,kind==='group'?2:1);assert.equal(f.calls[0].peer[kind==='group'?'group_id':'user_id'],'123456');
 assert.equal(f.calls[0].elements[2].fileElement.fileName,'report.txt');assert.equal(f.calls[0].elements[2].fileElement.filePath,'/fixture/archive.bin');
 assert.equal(f.calls[0].elements[0].fixtureSegment.type,'reply');assert.equal(f.calls[0].elements[1].fixtureSegment.type,'text');
});
