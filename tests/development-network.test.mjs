import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as createTlsServer} from 'node:https';
import {createConnection} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {developmentNetworkWith} from '../plugins/suna-dsh/development-network.mjs';

const exec=promisify(execFile);
const address='127.0.0.1';
const curl='/usr/bin/curl';
async function serve(t,server){
 server.listen(0,address);await once(server,'listening');
 t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 return server.address().port;
}
async function clients(t,overrides){
 const controller=new AbortController(),allowed=new Map();let authorized=true;
 const lease=await developmentNetworkWith(overrides)({signal:controller.signal,assertCurrent:()=>authorized,identifyProcess:pid=>allowed.get(pid)});
 t.after(async()=>{controller.abort();await lease.close();});
 function run(file,args,{owned=true,env={}}={}){
  return new Promise((resolve,reject)=>{
   const process=execFile(file,args,{timeout:15000,maxBuffer:65536,env:{PATH:'/usr/bin:/bin',LANG:'C',...lease.shellEnv,...env}},(error,stdout,stderr)=>{
    allowed.delete(process.pid);if(error)reject(Object.assign(error,{stdout,stderr}));else resolve(stdout);
   });
   if(owned)allowed.set(process.pid,`child:${process.pid}`);
  });
 }
 return {lease,run,allowed,controller,revoke(){authorized=false;}};
}
const httpArgs=url=>['--silent','--show-error','--max-time','12','--write-out','|%{http_code}',url];

const mac={skip:process.platform!=='darwin'};
test('real curl and Node request use the checked HTTP destination, not a second DNS lookup',mac,async t=>{
 const hits=[],lookups=[],dials=[];
 const service=await serve(t,createServer((req,res)=>{
  hits.push({host:req.headers.host,path:req.url,proxy:req.headers['proxy-authorization']??null});
  if(req.url==='/redirect')res.writeHead(302,{Location:'http://169.254.169.254/'}).end();
  else if(req.url==='/dns-redirect')res.writeHead(302,{Location:'http://denied.fixture.dev/'}).end();
  else res.end('scoped HTTP');
 }));
 const c=await clients(t,{lookup:async(name,options)=>{
  lookups.push([name,options]);return [{address:name==='denied.fixture.dev.'?'10.0.0.7':'8.8.8.8',family:4}];
 },dial:options=>{dials.push(options);return createConnection({host:address,port:service});}});
 assert.equal(await c.run(curl,httpArgs('http://http.fixture.dev/p?x=1')),'scoped HTTP|200');
 const runNode=()=>c.run(process.execPath,['--input-type=module','-e',"import http from 'node:http';const r=await new Promise((resolve,reject)=>http.get('http://http.fixture.dev/node',resolve).on('error',reject));for await(const b of r)process.stdout.write(b);"]);
 assert.equal(await runNode(),'scoped HTTP');
 assert.deepEqual(hits,[{host:'http.fixture.dev',path:'/p?x=1',proxy:null},{host:'http.fixture.dev',path:'/node',proxy:null}]);
 assert.deepEqual(dials.map(x=>[x.host,x.port,x.family]),[['8.8.8.8',80,4],['8.8.8.8',80,4]]);
 assert(lookups.every(([name,options])=>name==='http.fixture.dev.'&&options.all));
 assert.equal(await c.run(curl,httpArgs('http://http.fixture.dev/redirect')),'|403');
 assert.equal(await c.run(curl,['--location',...httpArgs('http://http.fixture.dev/dns-redirect')]),'|403');
 assert.equal(dials.length,4);
 const before=lookups.length;
 assert.equal(await c.run(curl,httpArgs('http://http.fixture.dev/stolen-credential'),{owned:false}),'|403');
 assert.equal(lookups.length,before,'a copied proxy password does not permit DNS or dial');
 const encoded=Buffer.from(`${new URL(c.lease.shellEnv.HTTP_PROXY).username}:${new URL(c.lease.shellEnv.HTTP_PROXY).password}`).toString('base64');
 assert(c.lease.containsCredential(encoded));
 assert.equal(c.lease.redact('x Basic '+encoded+' y'),'x [REDACTED] y');
});

test('reserve ranges, ambiguous endpoints, unusual ports and mixed DNS never reach the dialer',mac,async t=>{
 const lookupHits=[],dials=[];
 const c=await clients(t,{lookup:async name=>{
  lookupHits.push(name);
  switch(name){
   case 'mixed.fixture.dev.':return [{address:'8.8.8.8'}, {address:'127.0.0.1'}];
   case 'mapped.fixture.dev.':return [{address:'::ffff:127.0.0.1'}];
   case 'failed.fixture.dev.':throw Object.assign(Error('lookup failed'),{code:'ENOTFOUND'});
   default:return [{address:'192.168.10.9'}];
  }
 },dial:options=>{dials.push(options);throw Error('unexpected dial');}});
 const urls=['http://169.254.169.254/','http://168.63.129.16/','http://10.0.0.1/','http://100.64.0.1/',
  'http://172.16.0.1/','http://192.0.2.1/','http://198.18.1.1/','http://224.0.0.2/','http://240.0.0.1/',
  'http://[::1]/','http://[::ffff:7f00:1]/','http://[2001:db8::1]/','http://[fd00:ec2::254]/','http://[2002:7f00:1::]/',
  'http://http.fixture.dev:81/','http://metadata.google.internal/','http://localhost.localdomain/',
  'http://denied.fixture.dev/','http://mixed.fixture.dev/','http://mapped.fixture.dev/'];
 for(const url of urls)assert.equal(await c.run(curl,httpArgs(url)),'|403',url);
 assert.doesNotMatch(lookupHits.join(','),/internal|localdomain/);
 assert.deepEqual(dials,[]);
 const failure=await c.run(curl,['--include',...httpArgs('http://failed.fixture.dev/')]);
 assert.match(failure,/HTTP\/1\.1 502 DNS Resolution Failed/);
 assert.match(failure,/x-suna-network-status: dns-failed/i);
 assert.deepEqual(dials,[]);
});

test('HTTPS tunnel preserves TLS verification in curl and Node fetch',mac,async t=>{
 const temp=await mkdtemp(path.join(tmpdir(),'suna-egress-tls-'));
 t.after(()=>rm(temp,{recursive:true,force:true}));
 const file=path.join(temp,'openssl.cnf'),key=path.join(temp,'key.pem'),cert=path.join(temp,'cert.pem');
 await writeFile(file,'[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=tls.fixture.dev\n[ext]\nsubjectAltName=DNS:tls.fixture.dev\nbasicConstraints=critical,CA:true\nkeyUsage=digitalSignature,keyEncipherment,keyCertSign\n');
 await exec('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',file,'-keyout',key,'-out',cert]);
 const observed=[];
 const server=await serve(t,createTlsServer({key:await readFile(key),cert:await readFile(cert)},(req,res)=>{observed.push(req.url);res.end('TLS verified');}));
 const destinations=[];
 const c=await clients(t,{lookup:async()=>[{address:'2001:4860:4860::8888',family:6}],
   dial:value=>{destinations.push(value);return createConnection({host:address,port:server});}});
 assert.equal(await c.run(curl,['--cacert',cert,...httpArgs('https://tls.fixture.dev/curl')]),'TLS verified|200');
 assert.equal(await c.run(process.execPath,['-e',"fetch('https://tls.fixture.dev/node').then(r=>r.text()).then(t=>process.stdout.write(t));"],{env:{NODE_EXTRA_CA_CERTS:cert}}),'TLS verified');
 await assert.rejects(c.run(curl,['--cacert',cert,...httpArgs('https://wrong.fixture.dev/invalid')]),{code:60});
 assert.deepEqual(observed,['/curl','/node']);
 assert(destinations.every(value=>value.host==='2001:4860:4860::8888'&&value.family===6&&value.port===443));
 const count=destinations.length;
 await assert.rejects(c.run(curl,['--cacert',cert,...httpArgs('https://tls.fixture.dev:444/')]),/403/);
 assert.equal(destinations.length,count);
});

test('only the same task’s exact local listener is reachable and revocation closes active sockets',mac,async t=>{
 const outside=await serve(t,createServer((_req,res)=>res.end('foreign service')));
 const c=await clients(t);
 const spawned=spawn(process.execPath,['-e',`require('http').createServer((req,res)=>{
  if(req.url==='/wait'){res.write('ready');return;}
  res.end('same task');
 }).listen(0,'127.0.0.1',function(){console.log(this.address().port)})`],{stdio:['ignore','pipe','ignore']});
 t.after(()=>spawned.kill());
 c.allowed.set(spawned.pid,`child:${spawned.pid}`);
 const [output]=await once(spawned.stdout,'data'),inside=Number(String(output).trim());
 assert.equal(await c.run(curl,httpArgs(`http://localhost:${inside}/`)),'same task|200');
 assert.equal(await c.run(curl,httpArgs(`http://127.0.0.1:${outside}/`)),'|403');
 assert.equal(await c.run(curl,httpArgs(`http://127.0.0.1:${c.lease.port}/`)),'|403');
 const streaming=spawn(curl,['--silent','--no-buffer',`http://127.0.0.1:${inside}/wait`],{env:{...c.lease.shellEnv},stdio:['ignore','pipe','ignore']});
 c.allowed.set(streaming.pid,`child:${streaming.pid}`);
 const exited=once(streaming,'exit');
 assert.match(String((await once(streaming.stdout,'data'))[0]),/ready/);
 c.revoke();await exited;
 await assert.rejects(c.run(curl,httpArgs(`http://127.0.0.1:${inside}/`)),{code:7});
});


test('connection results expose safe stages and use prevalidated alternate addresses',mac,async t=>{
 const local=await serve(t,createServer((_req,res)=>{res.setHeader('x-suna-network-status','forged');res.end('alternate');}));
 const probes=[];
 const c=await clients(t,{
  lookup:async name=>name==='alternate.fixture.dev.'?[{address:'9.9.9.9'},{address:'8.8.4.4'},{address:'2001:4860:4860::8844'}]:
   [{address:name==='timeout.fixture.dev.'?'1.1.1.1':'9.9.9.9'}],
  dial:options=>{
   probes.push(options.host);
   if(options.host==='2001:4860:4860::8844')return createConnection({host:address,port:local});
   throw Object.assign(Error('private failure details'),{code:options.host==='1.1.1.1'?'ETIMEDOUT':'ECONNREFUSED'});
  },
 });
 const ok=await c.run(curl,['--include',...httpArgs('http://alternate.fixture.dev/')]);
 assert.match(ok,/alternate\|200$/);
 assert.doesNotMatch(ok,/x-suna-network-status/i);
 assert.deepEqual(probes,['9.9.9.9','2001:4860:4860::8844']);
 for(const [failure,status,reason,stage] of [['refused',502,'Connect Failed','connect-failed'],['timeout',504,'Connect Timeout','connect-timeout']]){
  const result=await c.run(curl,['--include',...httpArgs(`http://${failure}.fixture.dev/`)]);
  assert(result.includes(`HTTP/1.1 ${status} ${reason}`));
  assert.match(result,new RegExp('x-suna-network-status: '+stage,'i'));
  assert.doesNotMatch(result,/private failure details|9\.9\.9\.9|1\.1\.1\.1/);
 }
});

test('Fake-IP-only hostname uses checked DoH answers and never redials a name or a mixed answer',mac,async t=>{
 const service=await serve(t,createServer((_req,res)=>res.end('pinned public response')));
 const queries=[],dials=[],system=[];
 const c=await clients(t,{
  lookup:async name=>{
   system.push(name);
   if(name==='mixed-fake.fixture.dev.')return [{address:'198.18.0.1',family:4},{address:'8.8.8.8',family:4}];
   if(name==='private.fixture.dev.')return [{address:'192.168.0.2',family:4}];
   return [{address:'198.18.0.1',family:4},{address:'198.19.0.2',family:4}];
  },
  queryDoh:async({hostname,type,signal})=>{
   signal.throwIfAborted();queries.push({hostname,type});
   const response={Status:0,TC:false,Question:[{name:hostname+'.',type}]};
   if(type===1)response.Answer=[{name:hostname+'.',type,TTL:10,data:hostname==='rebind.fixture.dev'?'169.254.169.254':'8.8.4.4'}];
   return response; // A valid AAAA NODATA response.
  },
  dial:options=>{dials.push(options);return createConnection({host:address,port:service});},
 });
 assert.equal(await c.run(curl,httpArgs('http://fake.fixture.dev/resource?do-not-send=fixture')),'pinned public response|200');
 assert.deepEqual(dials.map(({host,port,family})=>[host,port,family]),[['8.8.4.4',80,4]]);
 assert.deepEqual(queries,[{hostname:'fake.fixture.dev',type:1},{hostname:'fake.fixture.dev',type:28}]);
 assert.equal(await c.run(curl,httpArgs('http://mixed-fake.fixture.dev/')),'|403');
 assert.equal(await c.run(curl,httpArgs('http://198.18.0.1/')),'|403');
 assert.equal(await c.run(curl,httpArgs('http://private.fixture.dev/')),'|403');
 assert.equal(queries.length,2);
 assert.equal(await c.run(curl,httpArgs('http://rebind.fixture.dev/')),'|502');
 assert.deepEqual(system,['fake.fixture.dev.','mixed-fake.fixture.dev.','private.fixture.dev.','rebind.fixture.dev.']);
 assert.equal(dials.length,1);
});

test('one transient fixed DoH failure does not discard the other answer, while invalid replies still fail closed',mac,async t=>{
 const local=await serve(t,createServer((_req,res)=>res.end('valid alternate')));
 const attempts=[];
 const c=await clients(t,{
  lookup:async()=>[{address:'198.18.0.1',family:4}],
  queryDoh:async({hostname,type})=>{
   if(type===28){
    if(hostname==='malformed.fixture.dev')return {Status:0,TC:true,Question:[{name:hostname,type}]};
    if(hostname==='private-answer.fixture.dev')return {Status:0,TC:false,Question:[{name:hostname,type}],
      Answer:[{name:hostname,type,TTL:10,data:'::1'}]};
    if(hostname==='rejected-cert.fixture.dev')throw Object.assign(new Error('certificate rejected'),{code:'CERT_HAS_EXPIRED'});
    throw Object.assign(new Error('DNS transport unavailable'),{code:'ECONNRESET'});
   }
   return {Status:0,TC:false,Question:[{name:hostname,type}],Answer:[{name:hostname,type,TTL:10,data:'8.8.8.8'}]};
  },
  dial:options=>{attempts.push(options.host);return createConnection({host:address,port:local});},
 });
 assert.equal(await c.run(curl,httpArgs('http://transient.fixture.dev/')),'valid alternate|200');
 for(const host of ['malformed','private-answer','rejected-cert']){
  const wire=await c.run(curl,['--include',...httpArgs('http://'+host+'.fixture.dev/')]);
  assert.match(wire,/x-suna-network-status: dns-failed/i);
 }
 assert.deepEqual(attempts,['8.8.8.8']);
});

test('an unavailable IPv6 route does not skip the remaining checked IPv4 destination',mac,async t=>{
 const local=await serve(t,createServer((_req,res)=>res.end('healthy v4')));
 const attempts=[];
 const c=await clients(t,{
  lookup:async()=>[{address:'8.8.8.8'},{address:'8.8.4.4'},{address:'2001:4860:4860::8888'}],
  dial:options=>{
   attempts.push(options.host);
   if(options.host==='8.8.4.4')return createConnection({host:address,port:local});
   throw Object.assign(new Error('unreachable checked address'),{code:'ENETUNREACH'});
  },
 });
 assert.equal(await c.run(curl,httpArgs('http://alternate-v4.fixture.dev/')),'healthy v4|200');
 assert.deepEqual(attempts,['8.8.8.8','2001:4860:4860::8888','8.8.4.4']);
});
