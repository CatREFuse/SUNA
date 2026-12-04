import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {request} from 'node:http';
import {createConnection} from 'node:net';
import test from 'node:test';
import {openTaskLoopback} from '../plugins/codex-run/task-loopback.mjs';

async function listener(t,port=0){
  const source=`
    const http=require('node:http');
    const s=http.createServer(async(req,res)=>{
      console.log('received');
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      res.setHeader('connection','x-server-hop');
      res.setHeader('x-server-hop','must-not-forward');
      res.end(JSON.stringify({body:Buffer.concat(chunks).toString(),headers:req.headers,url:req.url}));
    });
    s.on('connection',()=>console.log('socket'));
    s.listen(Number(process.argv[1]),'127.0.0.1',()=>console.log(s.address().port));
  `;
  const child=spawn(process.execPath,['-e',source,String(port)],{stdio:['ignore','pipe','ignore']});
  const exit=once(child,'exit');
  const [line]=await once(child.stdout,'data');
  port=Number(String(line).trim());
  assert(Number.isInteger(port)&&port>0);
  let requests=0,sockets=0;
  child.stdout.on('data',data=>{
    requests+=String(data).match(/received/g)?.length??0;
    sockets+=String(data).match(/socket/g)?.length??0;
  });
  const stop=async()=>{child.kill('SIGTERM');await exit;};
  t.after(stop);
  return {pid:child.pid,port,stop,requests:()=>requests,sockets:()=>sockets};
}
function connect(proxy,target,authenticated=true){
  const url=new URL((typeof authenticated==='object'?authenticated:proxy).shellEnv.HTTP_PROXY);
  const value='Basic '+Buffer.from(url.username+':'+url.password).toString('base64');
  return new Promise((resolve,reject)=>{
    const client=request({host:'127.0.0.1',port:proxy.port,path:target,method:'CONNECT',
      headers:authenticated?{'Proxy-Authorization':value}:{}});
    client.once('error',reject);
    client.once('connect',(response,socket)=>resolve({status:response.statusCode,socket}));
    client.end();
  });
}
const darwin=process.platform==='darwin';

test('task loopback rejects foreign listeners and credentials, hostname and external requests, and closes granted tunnels on revoke',{skip:!darwin},async t=>{
  const a=await listener(t),b=await listener(t);
  const lifeA=new AbortController(),lifeB=new AbortController();
  const proxyA=await openTaskLoopback({signal:lifeA.signal,assertCurrent:()=>true,identifyProcess:pid=>pid===a.pid?'A':undefined});
  const proxyB=await openTaskLoopback({signal:lifeB.signal,assertCurrent:()=>true,identifyProcess:pid=>pid===b.pid?'B':undefined});
  t.after(()=>Promise.all([proxyA.close(),proxyB.close()]));
  const allowed=await connect(proxyA,'127.0.0.1:'+a.port);
  assert.equal(allowed.status,200);
  const alias=await connect(proxyA,'localhost:'+a.port);
  assert.equal(alias.status,200);
  alias.socket.destroy();
  for(const [proxy,target,authenticated] of [
    [proxyA,'127.0.0.1:'+b.port,true],
    [proxyB,'127.0.0.1:'+a.port,true],
    [proxyA,'127.0.0.1:'+a.port,false],
    [proxyB,'127.0.0.1:'+b.port,proxyA],
    [proxyA,'unrelated.invalid:'+a.port,true],
    [proxyA,'203.0.113.1:80',true],
  ]){
    const denied=await connect(proxy,target,authenticated);
    denied.socket.destroy();
    assert.equal(denied.status,403);
  }
  assert.equal(b.requests(),0);
  const closed=once(allowed.socket,'close');
  lifeA.abort();
  await closed;
  await assert.rejects(connect(proxyA,'127.0.0.1:'+a.port));
});

test('a changed port owner never receives client bytes after listener preflight',{skip:!darwin},async t=>{
  const initial=await listener(t);
  let replacement;
  const life=new AbortController();
  const proxy=await openTaskLoopback({signal:life.signal,assertCurrent:()=>true,identifyProcess:async pid=>{
    if(pid!==initial.pid)return;
    if(!replacement){
      await initial.stop();
      replacement=await listener(t,initial.port);
    }
    return 'old-process-identity';
  }});
  t.after(()=>proxy.close());
  const socket=createConnection({host:'127.0.0.1',port:proxy.port});
  await once(socket,'connect');
  const url=new URL(proxy.shellEnv.HTTP_PROXY);
  const token=Buffer.from(url.username+':'+url.password).toString('base64');
  socket.write('CONNECT 127.0.0.1:'+initial.port+' HTTP/1.1\r\nProxy-Authorization: Basic '+token+'\r\n\r\n'+
    'GET /fixture HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
  const [bytes]=await once(socket,'data');
  socket.destroy();
  assert(replacement,'The fixture must replace the old listener after preflight');
  assert.match(String(bytes),/^HTTP\/1.1 403 Forbidden/u);
  assert.equal(replacement.requests(),0);
});

function forward(proxy,target,{credential=proxy,headers={},body='fixture-body'}={}){
  const auth=new URL(credential.shellEnv.HTTP_PROXY);
  const token='Basic '+Buffer.from(auth.username+':'+auth.password).toString('base64');
  return new Promise((resolve,reject)=>{
    const client=request({host:'127.0.0.1',port:proxy.port,path:target,method:'POST',
      headers:{'Proxy-Authorization':token,'Content-Length':Buffer.byteLength(body),...headers}},async response=>{
      try{
        const chunks=[];for await(const chunk of response)chunks.push(chunk);
        resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks).toString()});
      }catch(error){reject(error);}
    });
    client.once('error',reject);
    client.end(body);
  });
}

test('absolute-form HTTP reuses its attested socket and forwards only end-to-end headers and body',{skip:!darwin},async t=>{
  const a=await listener(t),b=await listener(t);
  const life=new AbortController();
  const pa=await openTaskLoopback({signal:life.signal,assertCurrent:()=>true,identifyProcess:pid=>pid===a.pid?'A':undefined});
  const pb=await openTaskLoopback({signal:life.signal,assertCurrent:()=>true,identifyProcess:pid=>pid===b.pid?'B':undefined});
  t.after(()=>Promise.all([pa.close(),pb.close()]));
  const allowed=await forward(pa,'http://localhost:'+a.port+'/?exact=1',{headers:{
    Connection:'x-client-hop','X-Client-Hop':'must-not-forward','Proxy-Connection':'keep-alive','X-End-To-End':'preserved',
  }});
  assert.equal(allowed.status,200);
  assert.equal(allowed.headers['x-server-hop'],undefined);
  const received=JSON.parse(allowed.body);
  assert.equal(received.url,'/?exact=1');
  assert.equal(received.body,'fixture-body');
  assert.equal(received.headers['x-end-to-end'],'preserved');
  for(const key of ['proxy-authorization','proxy-connection','x-client-hop'])assert.equal(received.headers[key],undefined);
  assert.equal(a.sockets(),1);
  for(const [target,settings] of [
    ['http://127.0.0.1:'+b.port+'/',{}],
    ['http://localhost:'+a.port+'/',{credential:pb}],
    ['http://not-authorized.invalid:80/',{}],
    ['https://localhost:'+a.port+'/',{}],
  ])assert.equal((await forward(pa,target,settings)).status,403);
  assert.equal(b.requests(),0);
});

test('absolute-form HTTP port owner replacement blocks buffered request body',{skip:!darwin},async t=>{
  const original=await listener(t);
  let replacement;
  const life=new AbortController();
  const proxy=await openTaskLoopback({signal:life.signal,assertCurrent:()=>true,identifyProcess:async pid=>{
    if(pid!==original.pid)return;
    if(!replacement){await original.stop();replacement=await listener(t,original.port);}
    return 'original-owner';
  }});
  t.after(()=>proxy.close());
  const result=await forward(proxy,'http://127.0.0.1:'+original.port+'/opaque',{body:'unforwarded-fixture-bytes'});
  assert(replacement);
  assert.equal(result.status,403);
  assert.equal(replacement.requests(),0);
});
