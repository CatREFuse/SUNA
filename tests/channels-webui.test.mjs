import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {createAdapter} from '../plugins/channels/napcat/index.mjs';

async function fixture(t, overrides={}){
  const calls=[],state={uin:'1001',online:true,result:{status:'ok',retcode:0,data:{message_id:'18446744073709551615'}},...overrides};
  const server=http.createServer(async(req,res)=>{
    try{
      const parts=[];for await(const part of req)parts.push(part);const body=JSON.parse(Buffer.concat(parts).toString());calls.push({path:req.url,body});
      let data;
      if(req.url==='/api/auth/login'){assert.equal(body.hash,createHash('sha256').update('fixture-webui-secret.napcat').digest('hex'));data={code:0,data:{Credential:'fixture-session'}};}
      else{
        assert.equal(req.headers.authorization,'Bearer fixture-session');
        if(req.url==='/api/QQLogin/CheckLoginStatus')data={code:0,data:{isLogin:true,isOffline:false}};
        else if(req.url==='/api/QQLogin/GetQQLoginInfo'){if(state.beforeIdentity)await state.beforeIdentity();data={code:0,data:{uin:state.uin,online:state.online}};}
        else if(req.url==='/api/Debug/call')data={code:0,data:body.action==='get_login_info'?{status:'ok',retcode:0,data:{user_id:state.uin,nickname:'fixture'}}:state.result};
        else throw Error('UNEXPECTED_ENDPOINT');
      }
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(data));
    }catch{res.writeHead(500,{'content-type':'application/json'});res.end('{}');}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)}));
  const statuses=[],adapter=createAdapter({config:{transport:'webui-action',webuiUrl:`http://127.0.0.1:${server.address().port}`,webuiToken:'fixture-webui-secret',expectedSelfId:'1001'},fetch,emit(){throw Error('No inbound connection expected')},WebSocket:class{constructor(){throw Error('Existing transports must not be changed')}},reportStatus:(...args)=>statuses.push(args)});
  t.after(()=>adapter.stop());return{adapter,calls,state,statuses};
}

test('WebUI transport authenticates existing account and preserves OneBot receipt without changing listeners',async t=>{
  const{adapter,calls,statuses}=await fixture(t);await adapter.start();assert.equal(statuses.at(-1)[0],'connected');
  assert.equal(calls.some(call=>call.path==='/api/Debug/call'),false,'connect only checks current login');
  const identity=await adapter.execute('get_login_info');assert.equal(identity.data.user_id,'1001');
  const result=await adapter.execute('send_private_msg',{user_id:'2002',message:[{type:'text',data:{text:'fixture only'}}]});
  assert.equal(result.status,'ok');assert.equal(result.retcode,0);assert.equal(result.data.message_id,'18446744073709551615');
  assert.equal(calls.filter(call=>call.path==='/api/auth/login').length,1);
  assert.equal(calls.filter(call=>call.body.action==='send_private_msg').length,1);
  assert.ok(calls.every(call=>['/api/auth/login','/api/QQLogin/CheckLoginStatus','/api/QQLogin/GetQQLoginInfo','/api/Debug/call'].includes(call.path)));
  const before=calls.length;await adapter.stop();assert.equal(calls.length,before);assert.equal(statuses.at(-1)[0],'disconnected');
});
test('WebUI action failures and missing send receipts never become success or automatic retries',async t=>{
  const{adapter,calls,state}=await fixture(t);await adapter.start();state.result={status:'failed',retcode:1200,message:'fixture failure'};
  await assert.rejects(adapter.execute('send_private_msg',{user_id:'2002',message:'x'}),/NAPCAT_ACTION_FAILED_1200/);
  state.result={status:'ok',retcode:0,data:{}};await assert.rejects(adapter.execute('send_private_msg',{user_id:'2002',message:'y'}),/NAPCAT_SEND_RECEIPT_MISSING/);
  assert.equal(calls.filter(call=>call.body.action==='send_private_msg').length,2,'one request per explicit attempt');
  const before=calls.length;await assert.rejects(adapter.execute('bot_exit'),/ACTION_UNSUPPORTED/);await assert.rejects(adapter.execute('delete_msg',{message_id:'42'}),/ACTION_UNSUPPORTED/);assert.equal(calls.length,before);
});
test('WebUI account mismatch, offline state and shutdown prevent a send before dispatch',async t=>{
  const{adapter,calls,state}=await fixture(t);state.uin='other';await assert.rejects(adapter.start(),/ACCOUNT_MISMATCH/);state.uin='1001';await adapter.start();state.online=false;
  await assert.rejects(adapter.execute('send_private_msg',{user_id:'2002',message:'x'}),/NOT_LOGGED_IN/);state.online=true;state.uin='other';await assert.rejects(adapter.execute('send_private_msg',{user_id:'2002',message:'x'}),/ACCOUNT_MISMATCH/);
  state.uin='1001';let release,arrive;const arrived=new Promise(resolve=>{arrive=resolve});state.beforeIdentity=()=>new Promise(resolve=>{release=resolve;arrive()});
  const pending=adapter.execute('send_private_msg',{user_id:'2002',message:'x'});await arrived;await adapter.stop();release();await assert.rejects(pending,/NOT_CONNECTED/);
  assert.equal(calls.some(call=>call.path==='/api/Debug/call'),false);
});
test('WebUI transport rejects unknown modes and remote cleartext endpoints before use',()=>{
  assert.throws(()=>createAdapter({config:{transport:'other'}}),/TRANSPORT_INVALID/);
  assert.throws(()=>createAdapter({config:{transport:'webui-action',webuiUrl:'http://example.com',webuiToken:'fixture'}}),/HTTPS_OR_LOOPBACK/);
  assert.throws(()=>createAdapter({config:{transport:'webui-action',webuiUrl:'http://127.0.0.1:1234'}}),/CONFIG_REQUIRED/);
});

test('login status requires actual online identity and QR refresh never interrupts a logged-in account',async t=>{
 const {adapter,calls,state}=await fixture(t);
 const status=await adapter.getLoginQr({refresh:true});assert.equal(status.status,'confirmed');assert.equal(status.selfId,'1001');assert.equal(status.qrContent,null);assert.equal(calls.some(call=>call.path.includes('RefreshQRcode')),false);
 state.online=false;const offline=await adapter.getLoginQr();assert.equal(offline.online,false);assert.equal(offline.status,'offline');
 state.online=true;state.uin='2002';const mismatch=await adapter.getLoginQr();assert.equal(mismatch.online,false);assert.match(mismatch.error,/预期账号/);
});

test('remote WebUI oversized JSON fails explicitly before authentication or delivery',async()=>{
 let calls=0;
 const adapter=createAdapter({config:{transport:'webui-action',webuiUrl:'https://napcat.example.test',webuiToken:'fixture'},fetch:async()=>{calls++;throw Error('must not request')},emit:()=>{}});
 await assert.rejects(adapter.execute('send_msg',{message_type:'private',user_id:'1',message:[{type:'image',data:{file:'base64://'+Buffer.alloc(100000).toString('base64')}}]}),error=>error.code==='NAPCAT_WEBUI_PAYLOAD_TOO_LARGE'&&error.message.includes('100 KiB'));
 await assert.rejects(adapter.execute('send_msg',{message_type:'private',user_id:'1',message:'字'.repeat(40000)}),{code:'NAPCAT_WEBUI_PAYLOAD_TOO_LARGE'});
 assert.equal(calls,0);
});
