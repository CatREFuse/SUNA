import http from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import {createBookServer} from '../src/server.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),data=await mkdtemp(path.join(os.tmpdir(),'suna-permission-ui-'));
const options=[['auto','帮我审核'],['read-only','只读'],['workspace-write','工作区内修改'],['danger-full-access','完全访问']].map(([value,label])=>({value,label,sandbox:value==='auto'?'danger-full-access':value,approval:value==='danger-full-access'?'never':'ask'}));
let connected=true,failSave=false;
const runtime={stop:async()=>{},health:async()=>({status:'running',ok:true}),getRuntimePermissionCatalog:async()=>({status:connected?'connected':'disconnected',revision:connected?'fixture-catalog':null,defaultPreset:'auto',options:connected?options:[]})};
const app=await createBookServer({projectRoot:root,dataDir:data,port:0,runtime});app.book.createCharacter({name:'Fixture B'});const bootstrap=await(await fetch(app.url+'/api/bootstrap')).json();
const proxy=http.createServer(async(req,res)=>{try{
 if(req.url.startsWith('/__fixture/flags')){const u=new URL(req.url,'http://localhost');if(u.searchParams.has('connected'))connected=u.searchParams.get('connected')==='1';if(u.searchParams.has('failSave'))failSave=u.searchParams.get('failSave')==='1';res.end('{}');return;}
 const native=req.url==='/__fixture/save';if(native&&failSave){res.writeHead(409,{'content-type':'application/json'});res.end(JSON.stringify({error:'运行权限已更新，请重新读取'}));return;}
 const chunks=[];for await(const b of req)chunks.push(b);const response=await fetch(app.url+(native?'/api/permissions/runtime':req.url),{method:req.method,headers:{'content-type':'application/json','x-sandbook-csrf':bootstrap.csrfToken,...native?app.nativeHeaders:{}},...chunks.length?{body:Buffer.concat(chunks)}:{}});res.writeHead(response.status,{'content-type':response.headers.get('content-type')??'application/json'});res.end(Buffer.from(await response.arrayBuffer()));
 }catch(e){res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:e.message}));}});
await new Promise(r=>proxy.listen(0,'127.0.0.1',r));const target='http://127.0.0.1:'+proxy.address().port;
const vite=await createServer({root,configFile:path.join(root,'vite.config.ts'),server:{port:4278,strictPort:true,proxy:{'/api':target,'/__fixture':target}}});await vite.listen();
await writeFile('/tmp/suna-permission-ui-control.json',JSON.stringify({url:'http://127.0.0.1:4278/artifacts/runtime-permissions-ui/index.html'}));console.log('Permission UI fixture http://127.0.0.1:4278/artifacts/runtime-permissions-ui/index.html');
const close=async()=>{await vite.close();await new Promise(r=>proxy.close(r));await app.close();await rm(data,{recursive:true,force:true});await rm('/tmp/suna-permission-ui-control.json',{force:true});process.exit(0);};process.on('SIGTERM',close);process.on('SIGINT',close);
