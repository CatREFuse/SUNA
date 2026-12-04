import test from 'node:test';
import assert from 'node:assert/strict';
import {createAdapter} from '../plugins/channels/napcat/index.mjs';
const wait=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(r=>setTimeout(r,5));}throw Error('timed out waiting for fixture');};
function fixture(t,overrides={}){
 const calls=[],statuses=[],events=[],logs=[],sockets=[];let token=0;
 const state={selfId:'1001',online:true,credentialExpired:false};
 class Socket extends EventTarget{
  constructor(url){super();this.url=url;this.closed=false;sockets.push(this);}
  open(){this.dispatchEvent(new Event('open'));}
  message(data){this.dispatchEvent(new MessageEvent('message',{data:typeof data==='string'?data:JSON.stringify(data)}));}
  close(){if(this.closed)return;this.closed=true;this.dispatchEvent(new Event('close'));}
  error(){this.dispatchEvent(new Event('error'));}
 }
 const fetch=async(url,options)=>{
  const route=new URL(url).pathname;calls.push(route);
  let data;if(route==='/api/auth/login')data={Credential:'credential-secret'};
  else if(state.credentialExpired){state.credentialExpired=false;return Response.json({code:1});}
  else if(route==='/api/QQLogin/CheckLoginStatus')data={isLogin:true};
  else if(route==='/api/QQLogin/GetQQLoginInfo')data={uin:state.selfId,online:state.online};
  else if(route==='/api/Debug/create')data={adapterName:'debug-primary',token:`event-secret-${++token}`};
  else throw Error('unexpected route');
  return Response.json({code:0,data});
 };
 const adapter=createAdapter({config:{transport:'webui-action',webuiUrl:'http://127.0.0.1:6099',webuiToken:'login-secret',expectedSelfId:'1001',receiveEvents:true},fetch,WebSocket:Socket,emit:event=>events.push(event),reportStatus:(...value)=>statuses.push(value),log:value=>logs.push(value),connectionTimeoutMs:50,reconnectDelayMs:1,...overrides});
 t.after(()=>adapter.stop());return {adapter,calls,statuses,events,logs,sockets,state};
}
test('WebUI event subscription waits for real open, filters other identity, and preserves uint64 IDs',async t=>{
 const f=fixture(t);const starting=f.adapter.start();await wait(()=>f.sockets.length);
 assert.equal(f.statuses.some(([status])=>status==='connected'),false);
 const socket=f.sockets[0],url=new URL(socket.url);assert.equal(url.pathname,'/api/Debug/ws');assert.equal(url.searchParams.get('token'),'event-secret-1');
 socket.message({post_type:'message',self_id:'1001'});assert.equal(f.events.length,0);
 socket.open();await starting;assert.equal(f.statuses.at(-1)[0],'connected');
 socket.message({post_type:'message',self_id:'2002'});socket.message({post_type:'message'});
 socket.message('{"post_type":"message","self_id":1001,"message_id":18446744073709551615}');
 assert.equal(f.events.length,1);assert.equal(f.events[0].message_id,'18446744073709551615');
 socket.message('broken');assert.deepEqual(f.logs,['invalid_event']);
 await f.adapter.stop();assert.equal(socket.closed,true);assert.equal(f.calls.some(route=>route.includes('/close')),false);
 socket.message({post_type:'message',self_id:'1001'});assert.equal(f.events.length,1);
 assert.equal(JSON.stringify(f.logs.concat(f.statuses)).includes('secret'),false);
});
test('disconnect reacquires identity, credential and event token before reconnect; stop closes only own socket',async t=>{
 const f=fixture(t);const starting=f.adapter.start();await wait(()=>f.sockets.length);f.sockets[0].open();await starting;
 f.state.credentialExpired=true;f.sockets[0].close();await wait(()=>f.sockets.length===2);
 assert.equal(f.statuses.at(-1)[0],'reconnecting');assert.equal(new URL(f.sockets[1].url).searchParams.get('token'),'event-secret-2');
 f.sockets[1].open();assert.equal(f.statuses.at(-1)[0],'connected');
 assert.equal(f.calls.filter(route=>route==='/api/auth/login').length,2);
 await f.adapter.stop();const count=f.sockets.length;await new Promise(r=>setTimeout(r,15));assert.equal(f.sockets.length,count);
 assert.equal(f.calls.some(route=>route.includes('/close')),false);
});
test('connection timeout and explicit cancellation fail without reporting connected',async t=>{
 const timeout=fixture(t,{connectionTimeoutMs:10});await assert.rejects(timeout.adapter.start(),/CONNECT_TIMEOUT/);assert.equal(timeout.statuses.some(([status])=>status==='connected'),false);assert.equal(timeout.sockets[0].closed,true);
 const cancel=fixture(t);const starting=cancel.adapter.start();const rejected=assert.rejects(starting,/NOT_CONNECTED/);await wait(()=>cancel.sockets.length);await cancel.adapter.stop();await rejected;assert.equal(cancel.statuses.at(-1)[0],'disconnected');
 cancel.sockets[0].open();assert.equal(cancel.statuses.some(([status])=>status==='connected'),false);
});
test('socket error before open is sanitized and changed identity cannot create reconnect subscription',async t=>{
 const f=fixture(t);const starting=f.adapter.start(),rejected=assert.rejects(starting,/NAPCAT_EVENT_CONNECT_FAILED/);await wait(()=>f.sockets.length);f.sockets[0].error();await rejected;
 const next=f.adapter.start();await wait(()=>f.sockets.length===2);f.sockets[1].open();await next;
 f.state.selfId='2002';f.sockets[1].close();await new Promise(r=>setTimeout(r,20));assert.equal(f.sockets.length,2);assert.equal(f.statuses.at(-1)[0],'reconnecting');
});

test('decoder distinguishes downstream handler faults and coalesces repeats without logging content',async t=>{
 const logs=[],accepted=[];
 const f=fixture(t,{log:(event,detail)=>logs.push({event,detail}),emit:event=>{
   if(event.post_type==='message')throw Error('sensitive-content');
   accepted.push(event.post_type);
 }});
 const started=f.adapter.start();await wait(()=>f.sockets.length);const ws=f.sockets[0];ws.open();await started;
 ws.message('broken');ws.message('broken');ws.message({self_id:'1001',post_type:'meta_event'});
 ws.message({self_id:'1001',post_type:'message'});ws.message({self_id:'1001',post_type:'message'});
 assert.deepEqual(accepted,['meta_event']);
 assert.deepEqual(logs.map(row=>row.detail.code),['INVALID_JSON','EVENT_HANDLER_FAILED']);
 assert.deepEqual(logs.map(row=>row.detail.stage),['decode','dispatch']);assert.doesNotMatch(JSON.stringify(logs),/sensitive-content/);
});
