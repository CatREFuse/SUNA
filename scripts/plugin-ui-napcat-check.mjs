// Read-only live acceptance of an existing NapCat login. Uses an isolated SUNA
// data directory and never sends messages, changes listeners, or refreshes QR.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createBookServer} from '../src/server.mjs';
import {ChannelHost} from '../src/channels/core.mjs';
import {packageChannels} from './package-channels.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const args=process.argv.slice(2),arg=key=>args[args.indexOf(key)+1];
if(!args.includes('--config')||!args.includes('--url')||!args.includes('--self-id'))throw new Error('EXPLICIT_LOCAL_NAPCAT_ARGUMENTS_REQUIRED');
const endpoint=new URL(arg('--url'));if(!['127.0.0.1','localhost'].includes(endpoint.hostname))throw new Error('LOOPBACK_ONLY');
const configFile=arg('--config'),before=await fs.readFile(configFile),{token}=JSON.parse(before);if(typeof token!=='string'||!token)throw new Error('TOKEN_MISSING');
const folder=await fs.mkdtemp(path.join(os.tmpdir(),'suna-plugin-ui-live-')),calls=[];let app;
const guardedFetch=async(url,options)=>{const target=new URL(url),body=JSON.parse(options.body??'{}');if(target.origin!==endpoint.origin||!['/api/auth/login','/api/QQLogin/CheckLoginStatus','/api/QQLogin/GetQQLoginInfo','/api/Debug/call'].includes(target.pathname)||target.pathname==='/api/Debug/call'&&body.action!=='get_login_info')throw new Error('LIVE_CHECK_OPERATION_DENIED');calls.push({path:target.pathname,...(body.action?{action:body.action}:{})});return fetch(url,options)};
async function cleanup(){await app?.close();await fs.rm(folder,{recursive:true,force:true});}
try{
 const host=new ChannelHost({pluginRoot:path.join(folder,'data/channels/plugins'),fetch:guardedFetch});
 app=await createBookServer({projectRoot:folder,dataDir:path.join(folder,'data'),uiDir:path.join(root,'dist'),port:args.includes('--serve')?4263:0,channelHost:host,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{}}});
 const {csrfToken}=await(await fetch(app.url+'/api/bootstrap')).json();
 async function api(route,body){const response=await fetch(app.url+'/api'+route,{method:'POST',headers:{'content-type':'application/json','x-sandbook-csrf':csrfToken},body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw new Error(result.code??'API_FAILURE');return result;}
 const packages=await packageChannels(path.join(folder,'packages')),bundle=packages.find(p=>p.id==='suna-napcat');
 await api('/plugins/import',{name:'napcat.zip',data:(await fs.readFile(bundle.path)).toString('base64')});
 const role=await api('/characters',{name:args.includes('--character-name')?arg('--character-name'):'测试角色'}),account=await api('/plugins/suna-napcat/ui/rpc',{method:'channels.create',params:{characterId:role.id,config:{transport:'webui-action',webuiUrl:endpoint.origin,webuiToken:token,expectedSelfId:arg('--self-id')}}});
 const rpc=(method)=>api('/plugins/suna-napcat/ui/rpc',{method,params:{accountId:account.accountId}});
 const status=await rpc('channels.poll');if(!status.online||status.selfId!==arg('--self-id'))throw new Error('ACCOUNT_NOT_ONLINE');
 const connected=await rpc('channels.connect');if(connected.status!=='connected')throw new Error('CONNECTION_NOT_READY');
 const refresh=await rpc('channels.qr');if(!refresh.online||refresh.qrContent)throw new Error('ONLINE_REFRESH_NOT_GUARDED');
 const avatar=await rpc('channels.avatar');if(!avatar.dataUrl?.startsWith('data:image/'))throw new Error('AVATAR_UNAVAILABLE');
 await api('/conversations',{title:'本地显示测试',kind:'direct',channel:'onebot',participantIds:[role.id],channelTarget:{accountId:account.accountId,platform:'qq',kind:'private',targetId:`qq:private:${account.accountId}:${arg('--self-id')}`,externalTargetId:arg('--self-id')}});
 const context=await rpc('context');if(JSON.stringify(context).includes(token))throw new Error('SECRET_LEAK');
 if(!(await fs.readFile(configFile)).equals(before))throw new Error('SOURCE_CONFIG_CHANGED');
 const report={checkedAt:new Date().toISOString(),pluginVersion:bundle.version,liveLoginOnline:true,connected:true,avatarLoaded:true,onlineQrRequestDidNotRefresh:true,credentialsRedacted:true,externalMessagesSent:0,sourceConfigModified:false,napcatRestarted:false,platformCalls:calls};
 await fs.writeFile(path.join(root,'artifacts/plugin-ui-live-check.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({passed:true,url:app.url,report:'artifacts/plugin-ui-live-check.json'}));
 if(args.includes('--serve')){const timeout=setTimeout(()=>{void cleanup().then(()=>process.exit(0))},600000);process.once('SIGINT',()=>{clearTimeout(timeout);void cleanup().then(()=>process.exit(0))});process.once('SIGTERM',()=>{clearTimeout(timeout);void cleanup().then(()=>process.exit(0))});}else await cleanup();
}catch(error){await cleanup();console.error(String(error.message).split(token).join('[redacted]'));process.exitCode=1;}
