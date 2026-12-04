// Public CONNECT transports bytes to an approved TCP/443 destination. Clients own TLS verification.
// Configured SSH identities stay in the separate host SSH tool.
import {execFile} from 'node:child_process';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {lookup as systemLookup} from 'node:dns/promises';
import {createServer,request as sendHttp} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {BlockList,createConnection,isIP} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {isBenchmarkAnswers,parseDohAnswer,publicDnsHostname} from './native-web-doh.mjs';

const exec=promisify(execFile);
const address='127.0.0.1';
const statusHeader='x-suna-network-status';
const denied={status:403,reason:'Forbidden',tag:'policy-denied'};
const dnsFailed={status:502,reason:'DNS Resolution Failed',tag:'dns-failed'};
const connectFailed={status:502,reason:'Connect Failed',tag:'connect-failed'};
const connectTimeout={status:504,reason:'Connect Timeout',tag:'connect-timeout'};
const failures=new Set([dnsFailed,connectFailed,connectTimeout]);
const hopByHop=new Set(['connection','keep-alive','te','trailer','transfer-encoding','upgrade']);
const privateAddress=new BlockList();
for(const [ip,bits] of [
  ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],
  ['192.0.0.0',24],['192.0.2.0',24],['192.31.196.0',24],['192.52.193.0',24],['192.88.99.0',24],
  ['192.168.0.0',16],['192.175.48.0',24],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],
  ['224.0.0.0',4],['240.0.0.0',4],['168.63.129.16',32],
])privateAddress.addSubnet(ip,bits,'ipv4');
for(const [ip,bits] of [['2001::',23],['2001:db8::',32],['2002::',16],['2620:4f:8000::',48],['3ffe::',16],['3fff::',20]])
  privateAddress.addSubnet(ip,bits,'ipv6');
const globalUnicast=new BlockList();
globalUnicast.addSubnet('2000::',3,'ipv6');

function publicAddress(ip){
  const family=isIP(ip);
  if(family===4)return !privateAddress.check(ip,'ipv4');
  return family===6&&globalUnicast.check(ip,'ipv6')&&!privateAddress.check(ip,'ipv6');
}
const mappedAddress=new BlockList();
mappedAddress.addSubnet('::ffff:0:0',96,'ipv6');
const dohDependencies={WebError:Error,isPublicAddress:publicAddress};
const maxDohBytes=16*1024;
const transientDnsTransport=new Set(['ECONNRESET','ECONNREFUSED','EHOSTUNREACH','ENETUNREACH','EAFNOSUPPORT','ETIMEDOUT']);

async function fixedPublicDoh({hostname,type,signal}){
  const host='cloudflare-dns.com';
  const query=new URLSearchParams({name:hostname,type:type===1?'A':'AAAA'});
  return new Promise((resolve,reject)=>{
    const request=httpsRequest({host:'1.1.1.1',port:443,servername:host,
      path:'/dns-query?'+query,agent:false,rejectUnauthorized:true,signal,
      headers:{host,accept:'application/dns-json'}},async response=>{
      try{
        const mime=response.headers['content-type'];
        if(response.statusCode!==200||typeof mime!=='string'||!/^application\/dns-json(?:\s*;|$)/i.test(mime))
          throw new Error('Invalid public DNS response');
        const chunks=[];
        let size=0;
        for await(const chunk of response){
          size+=chunk.length;
          if(size>maxDohBytes)throw new Error('Public DNS response too large');
          chunks.push(chunk);
        }
        signal.throwIfAborted();
        resolve(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));
      }catch(error){response.destroy();reject(error);}
    });
    request.once('error',reject);
    request.end();
  });
}

function destination(raw,{tunnel=false}={}){
  if(typeof raw!=='string'||/[#\\\s\x00-\x1f\x7f]/u.test(raw))return null;
  const absolute=tunnel?null:/^http:\/\/([^/?]+)([/?].*)?$/iu.exec(raw);
  const authority=tunnel?raw:absolute?.[1];
  const fields=authority&&/^(\[[0-9a-f.:]+\]|[a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/iu.exec(authority);
  if(!fields||tunnel&&!fields[2])return null;
  const host=fields[1].toLowerCase(),hostname=host.startsWith('[')?host.slice(1,-1):host;
  const port=Number(fields[2]??80),suffix=absolute?.[2]??'/';
  if(port>65535)return null;
  const local=host==='localhost'||host===address;
  if(!local){
    if(port!==(tunnel?443:80))return null;
    if(isIP(hostname)){
      if(!publicAddress(hostname))return null;
    }else{
      const name=hostname.replace(/\.$/u,'');
      if(host.startsWith('[')||name.length>253||!name.includes('.')||
        !name.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))||
        !/[a-z]/u.test(name.split('.').at(-1))||
        /(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|invalid|test|example|onion|home\.arpa)$/u.test(name))return null;
    }
  }
  return {host,hostname,port,local,path:suffix.startsWith('?')?'/'+suffix:suffix};
}
function endToEnd(headers){
  const named=new Set(String(headers.connection??'').toLowerCase().split(',').map(name=>name.trim()));
  return Object.fromEntries(Object.entries(headers).filter(([name])=>!hopByHop.has(name)&&!named.has(name)&&!name.startsWith('proxy-')&&name!==statusHeader));
}
function allowsPublicRedirect(location,target){
  if(typeof location!=='string'||/[\\\s\x00-\x1f\x7f]/u.test(location))return false;
  try{
    const resolved=new URL(location,`http://${target.host}:${target.port}${target.path}`);
    if(resolved.username||resolved.password||!['http:','https:'].includes(resolved.protocol))return false;
    const redirect=resolved.protocol==='https:'?destination(`${resolved.hostname}:${resolved.port||443}`,{tunnel:true}):
      destination(`http://${resolved.host}${resolved.pathname}${resolved.search}`);
    return !!redirect&&!redirect.local;
  }catch{return false;}
}

async function socketOwners(port,state,endpoint){
  const {stdout}=await exec('/usr/sbin/lsof',['-wnP','-a','-iTCP:'+port,'-sTCP:'+state,'-Fpn'],
    {encoding:'utf8',timeout:1000,maxBuffer:128*1024,env:{PATH:'/usr/bin:/bin',LANG:'C'}}).catch(error=>{
      if(error.code===1)return {stdout:''};
      throw error;
    });
  const owners=new Set();let pid;
  for(const line of stdout.split('\n')){
    if(line[0]==='p')pid=Number(line.slice(1));
    if(line==='n'+endpoint&&Number.isSafeInteger(pid)&&pid>0)owners.add(pid);
  }
  return [...owners];
}
function bounded(promise,signal){
  if(signal.aborted){void Promise.resolve(promise).catch(()=>{});return Promise.reject(signal.reason);}
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve(promise).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
  });
}

// Network substitutions exist for offline, real-client tests. Production uses the host's resolver and numeric TCP dialer.
export function developmentNetworkWith({lookup=systemLookup,dial=createConnection,queryDoh=fixedPublicDoh}={}){
  return async function openDevelopmentNetwork({signal,assertCurrent,identifyProcess,onFailure}){
    if(!signal||typeof assertCurrent!=='function'||typeof identifyProcess!=='function')throw new TypeError('Task network requires current process identity');
    const secret=randomBytes(24).toString('base64url');
    const packed=Buffer.from('task:'+secret).toString('base64'),auth=Buffer.from('Basic '+packed);
    const credentialForms=[auth.toString(),packed,secret];
    const sockets=new Set();let stopped,watchdog,port;
    const life=new AbortController();
    const current=()=>{
      try{
        if(stopped||signal.aborted||life.signal.aborted)return false;
        const result=assertCurrent();
        return result!==false&&typeof result?.then!=='function';
      }catch{return false;}
    };
    function track(socket){
      sockets.add(socket);
      socket.on('error',()=>{});
      socket.once('close',()=>sockets.delete(socket));
      socket.setTimeout(30000,()=>socket.destroy());
      return socket;
    }
    async function peer(client,expected){
      if(!current()||client.destroyed||client.remoteAddress!==address||client.localAddress!==address||!client.remotePort)return null;
      const endpoint=`${address}:${client.remotePort}->${address}:${port}`;
      let owners=[];
      for(let attempt=0;attempt<3&&current()&&!client.destroyed&&!owners.length;attempt++){
        owners=await socketOwners(client.remotePort,'ESTABLISHED',endpoint);
        if(!owners.length)await delay(15);
      }
      if(owners.length!==1||expected&&expected.pid!==owners[0])return null;
      const identity=await identifyProcess(owners[0]);
      return identity&&(!expected||identity===expected.identity)&&current()&&!client.destroyed?{pid:owners[0],identity}:null;
    }
    function credential(request){
      const received=Buffer.from(request.headers['proxy-authorization']??'');
      return received.length===auth.length&&timingSafeEqual(received,auth);
    }
    async function connected(ip,targetPort){
      if(!current())return;
      let socket;
      try{
        socket=track(dial({host:ip,port:targetPort,family:isIP(ip)}));
        await bounded(new Promise((resolve,reject)=>{
          socket.once('connect',resolve);socket.once('error',reject);
          socket.once('close',()=>reject(new Error('network connection closed')));
        }),AbortSignal.any([life.signal,AbortSignal.timeout(2500)]));
        socket.setTimeout(0);
        return socket;
      }catch(error){
        socket?.destroy();
        if(!current())return;
        throw error?.name==='TimeoutError'||error?.code==='ETIMEDOUT'?connectTimeout:connectFailed;
      }
    }
    async function connectLocal(target,client){
      if(target.port===port)return;
      const endpoint=`${address}:${target.port}`,owners=new Map();
      for(const pid of await socketOwners(target.port,'LISTEN',endpoint)){
        const identity=await identifyProcess(pid);if(identity)owners.set(pid,identity);
      }
      if(!owners.size||!current()||client.destroyed)return;
      const socket=await connected(address,target.port);
      if(!socket)return;
      try{
        const accepted=`${endpoint}->${address}:${socket.localPort}`;
        for(let attempt=0;attempt<4&&current()&&!client.destroyed&&!socket.destroyed;attempt++){
          const acceptedOwners=await socketOwners(target.port,'ESTABLISHED',accepted);
          if(acceptedOwners.length===1&&owners.has(acceptedOwners[0])&&owners.get(acceptedOwners[0])===await identifyProcess(acceptedOwners[0]))return socket;
          await delay(20);
        }
      }catch{}
      socket.destroy();
    }
    async function connectPublic(target,client){
      let answers;
      if(isIP(target.hostname))answers=[{address:target.hostname}];
      else{
        const name=target.hostname.endsWith('.')?target.hostname:target.hostname+'.';
        try{answers=await bounded(lookup(name,{all:true,verbatim:true}),AbortSignal.any([life.signal,AbortSignal.timeout(2500)]));}
        catch{if(current())throw dnsFailed;return;}
        // A complete system Fake-IP response is the only predicate that can
        // send a name to the fixed public resolver; the synthetic addresses
        // themselves never become destinations.
        if(isBenchmarkAnswers(answers)){
          const hostname=publicDnsHostname(name);
          if(!hostname)return;
          const deadline=AbortSignal.timeout(4000);
          const queries=new AbortController();
          const dnsSignal=AbortSignal.any([life.signal,queries.signal,deadline]);
          try{
            const answerSets=await Promise.all([1,28].map(async type=>{
              let payload;
              try{payload=await bounded(queryDoh({hostname,type,signal:dnsSignal}),dnsSignal);}
              catch(error){
                // A TLS or protocol rejection is never an optional answer.
                if(life.signal.aborted||!(transientDnsTransport.has(error?.code)||deadline.aborted&&error===deadline.reason))throw error;
                return [];
              }
              return parseDohAnswer(payload,{hostname,type,dependencies:dohDependencies,
                isIPv4MappedAddress:ip=>mappedAddress.check(ip,'ipv6')});
            }));
            answers=answerSets.flat();
          }catch{if(current())throw dnsFailed;return;}
          finally{queries.abort();}
        }
      }
      if(!Array.isArray(answers)||!answers.length||answers.length>64)throw dnsFailed;
      if(answers.some(answer=>!publicAddress(answer?.address)))return;
      // A broken address family must not hide a healthy same-family alternate.
      // Dial only validated addresses and finish failover before forwarding bytes.
      const approved=[...new Set(answers.map(answer=>answer.address))];
      const first=approved.find(ip=>isIP(ip)===4)??approved[0];
      const others=approved.filter(ip=>ip!==first);
      const second=others.find(ip=>isIP(ip)!==isIP(first))??others[0];
      const third=others.find(ip=>ip!==second&&isIP(ip)===isIP(first))??others.find(ip=>ip!==second);
      let failure;
      for(const ip of [first,second,third].filter(Boolean)){
        if(!current()||client.destroyed)return;
        try{return await connected(ip,target.port);}catch(error){failure=error;}
      }
      if(failure)throw failure;
    }
    async function open(request,client,target){
      if(!target||!credential(request))return {failure:denied};
      let upstream,owner;
      try{
        owner=await peer(client);
        if(!owner)return {failure:denied};
        upstream=await (target.local?connectLocal(target,client):connectPublic(target,client));
        if(upstream&&!upstream.destroyed&&await peer(client,owner)&&current()){
          client.setTimeout(0);
          return {upstream};
        }
      }catch(error){
        upstream?.destroy();
        const failure=current()&&failures.has(error)?error:denied;
        if(owner&&failure!==denied)try{onFailure?.({owner:owner.identity,phase:failure.tag});}catch{/* Observers cannot alter proxy outcomes. */}
        return {failure};
      }
      upstream?.destroy();
      return {failure:denied};
    }
    function respondError(response,failure){
      if(!response.destroyed)response.writeHead(failure.status,failure.reason,{Connection:'close',[statusHeader]:failure.tag}).end();
    }
    const server=createServer({maxHeaderSize:8192},async(request,response)=>{
      const target=destination(request.url);
      const {upstream,failure}=await open(request,request.socket,target);
      if(!upstream){respondError(response,failure);return;}
      const outbound=sendHttp({method:request.method,path:target.path,host:upstream.remoteAddress,port:target.port,
        headers:{...endToEnd(request.headers),host:target.host+(target.port===80?'':':'+target.port)},
        createConnection:()=>upstream},incoming=>{
        incoming.on('error',()=>response.destroy());
        if(!target.local&&incoming.statusCode>=300&&incoming.statusCode<400&&incoming.headers.location!==undefined&&!allowsPublicRedirect(incoming.headers.location,target)){
          incoming.destroy();respondError(response,denied);return;
        }
        response.writeHead(incoming.statusCode,endToEnd(incoming.headers));incoming.pipe(response);
      });
      outbound.on('error',()=>{if(response.headersSent)response.destroy();else respondError(response,connectFailed);});
      response.once('close',()=>outbound.destroy());
      request.on('error',()=>outbound.destroy());
      request.pipe(outbound);
    });
    server.on('connection',client=>{track(client);if(sockets.size>64||!current())client.destroy();});
    server.on('clientError',(_error,client)=>client.destroy());
    server.on('upgrade',(_request,client)=>client.destroy());
    server.on('connect',async(request,client,head)=>{
      const target=destination(request.url,{tunnel:true});
      const {upstream,failure}=await open(request,client,target);
      if(!upstream){
        if(!client.destroyed)client.end(`HTTP/1.1 ${failure.status} ${failure.reason}\r\nConnection: close\r\n${statusHeader}: ${failure.tag}\r\n\r\n`);
        return;
      }
      client.once('close',()=>upstream.destroy());upstream.once('close',()=>client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if(head.length)upstream.write(head);
      upstream.pipe(client);client.pipe(upstream);
    });
    function close(){
      if(stopped)return stopped;
      stopped=new Promise(resolve=>server.close(()=>resolve()));
      life.abort();clearInterval(watchdog);signal.removeEventListener('abort',abort);
      for(const socket of sockets)socket.destroy();
      return stopped;
    }
    const abort=()=>{void close();};
    if(!current())throw new Error('TASK_NETWORK_REVOKED');
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,address,resolve));
    port=server.address()?.port;
    signal.addEventListener('abort',abort,{once:true});
    if(!current()||!port){await close();throw new Error('TASK_NETWORK_REVOKED');}
    watchdog=setInterval(()=>{if(!current())abort();},250);watchdog.unref();
    const proxy='http://task:'+secret+'@'+address+':'+port;
    return {port,close,containsCredential:value=>typeof value==='string'&&credentialForms.some(credential=>value.includes(credential)),
      redact:value=>typeof value==='string'?credentialForms.reduce((text,credential)=>text.replaceAll(credential,'[REDACTED]'),value):value,
      shellEnv:{NODE_USE_ENV_PROXY:'1',HTTP_PROXY:proxy,HTTPS_PROXY:proxy,http_proxy:proxy,https_proxy:proxy,NO_PROXY:'',no_proxy:''}};
  };
}
export const openDevelopmentNetwork=developmentNetworkWith();
