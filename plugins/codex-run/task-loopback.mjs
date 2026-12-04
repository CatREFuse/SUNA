import {execFile} from 'node:child_process';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {createServer,request as sendHttp} from 'node:http';
import {createConnection} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const exec=promisify(execFile);
const address='127.0.0.1';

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

export async function openTaskLoopback({signal,assertCurrent,identifyProcess}){
  const secret=randomBytes(24).toString('base64url');
  const auth=Buffer.from('Basic '+Buffer.from('task:'+secret).toString('base64'));
  const active=new Set();
  let closing;
  const live=()=>{try{return !closing&&!signal.aborted&&assertCurrent()!==false;}catch{return false;}};
  function watch(socket){
    active.add(socket);
    socket.on('error',()=>{});
    socket.once('close',()=>active.delete(socket));
    socket.setTimeout(30000,()=>socket.destroy());
  }
  function authorized(request){
    const submitted=Buffer.from(request.headers['proxy-authorization']??'');
    return live()&&submitted.length===auth.length&&timingSafeEqual(auth,submitted);
  }
  async function connectOwned(port,client){
    if(!Number.isInteger(port)||port<1||port>65535)return;
    let upstream;
    try{
      const endpoint=address+':'+port;
      const known=new Map();
      for(const pid of await socketOwners(port,'LISTEN',endpoint)){
        const identity=await identifyProcess(pid);
        if(identity)known.set(pid,identity);
      }
      if(!live()||client.destroyed||!known.size)return;
      upstream=createConnection({host:address,port,family:4});
      watch(upstream);
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{upstream.destroy();reject(new Error('connect timeout'));},1000);
        upstream.once('connect',()=>{clearTimeout(timer);resolve();});
        upstream.once('error',error=>{clearTimeout(timer);reject(error);});
        upstream.once('close',()=>{clearTimeout(timer);reject(new Error('connection closed'));});
      });
      // The listening owner can change after preflight. Accept only the
      // server-side endpoint of this connected socket, before sending bytes.
      const accepted=endpoint+'->'+address+':'+upstream.localPort;
      let verified=false;
      for(let attempt=0;attempt<4&&!verified&&live()&&!client.destroyed&&!upstream.destroyed;attempt++){
        for(const pid of await socketOwners(port,'ESTABLISHED',accepted)){
          if(known.has(pid)&&known.get(pid)===await identifyProcess(pid)){verified=true;break;}
        }
        if(!verified)await delay(20);
      }
      if(!verified||!live()||client.destroyed||upstream.destroyed){upstream.destroy();return;}
      client.setTimeout(0);
      upstream.setTimeout(0);
      return upstream;
    }catch{upstream?.destroy();}
  }

  const hopByHop=['connection','keep-alive','proxy-authorization','proxy-authenticate','proxy-authentication-info','proxy-connection','te','trailer','transfer-encoding','upgrade'];
  function endToEnd(headers){
    const named=String(headers.connection??'').toLowerCase().split(',').map(name=>name.trim());
    return Object.fromEntries(Object.entries(headers).filter(([name])=>!hopByHop.includes(name)&&!named.includes(name)));
  }
  const server=createServer({maxHeaderSize:8192},async(request,response)=>{
    const target=/^http:\/\/(127\.0\.0\.1|localhost)(?::([1-9][0-9]{0,4}))?([/?][^#\\\s]*)?$/u.exec(request.url??'');
    if(!target||!authorized(request)){response.writeHead(403,{Connection:'close'}).end();return;}
    const [,hostname,rawPort='80',suffix='/']=target,port=Number(rawPort);
    const client=request.socket;
    const upstream=await connectOwned(port,client);
    if(!upstream){if(!response.destroyed)response.writeHead(403,{Connection:'close'}).end();return;}
    try{
      const outbound=sendHttp({host:address,port,method:request.method,
        path:suffix.startsWith('?')?'/'+suffix:suffix,headers:{...endToEnd(request.headers),host:hostname+':'+port},
        createConnection:()=>upstream},incoming=>{
        incoming.on('error',()=>response.destroy());
        response.writeHead(incoming.statusCode,endToEnd(incoming.headers));
        incoming.pipe(response);
      });
      outbound.on('error',()=>{if(response.headersSent)response.destroy();else response.writeHead(502,{Connection:'close'}).end();});
      response.once('close',()=>outbound.destroy());
      request.on('error',()=>outbound.destroy());
      request.pipe(outbound);
    }catch{upstream.destroy();if(!response.headersSent)response.writeHead(502,{Connection:'close'}).end();else response.destroy();}
  });
  server.on('connection',socket=>{watch(socket);if(active.size>64)socket.destroy();});
  server.on('connect',async(request,client,head)=>{
    const destination=/^(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/u.exec(request.url??'');
    const upstream=destination&&authorized(request)?await connectOwned(Number(destination[1]),client):undefined;
    if(!upstream){
      if(!client.destroyed)client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    client.once('close',()=>upstream.destroy());
    upstream.once('close',()=>client.destroy());
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if(head.length)upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  function close(){
    if(closing)return closing;
    signal.removeEventListener('abort',abort);
    for(const socket of active)socket.destroy();
    return closing=new Promise(resolve=>server.close(()=>resolve()));
  }
  const abort=()=>{void close();};
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,address,resolve));
  signal.addEventListener('abort',abort,{once:true});
  if(signal.aborted)abort();
  const port=server.address()?.port;
  if(!port||signal.aborted){await close();throw new Error('Task loopback unavailable');}
  const proxy='http://task:'+secret+'@'+address+':'+port;
  return {port,close,containsCredential:value=>value.includes(secret)||value.includes(auth.toString()),shellEnv:{NODE_USE_ENV_PROXY:'1',HTTP_PROXY:proxy,HTTPS_PROXY:proxy,http_proxy:proxy,https_proxy:proxy,NO_PROXY:'',no_proxy:''}};
}
