// Run with Electron, not Node. This exercises real WebContentsView navigation
// against two localhost fixtures; native application UI is verified separately.
import {app,BrowserWindow,webContents} from 'electron';
import http from 'node:http';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {createConversationBrowser} from '../desktop/conversation-browser.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
app.setPath('userData',path.join(root,'.qa','browser-native-'+Date.now()));
app.setName('沙之书浏览器隔离验收');
const hits=[],states=[],checks=[],servers=[];let host,window;
const wait=async predicate=>{const deadline=Date.now()+10000;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,30));}throw Error('Timed out waiting for native browser state');};
const listen=async handler=>{const server=http.createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));servers.push(server);return `http://127.0.0.1:${server.address().port}`;};
async function run(){try{
  const chrome=await listen((_req,res)=>res.end('<title>隔离浏览器宿主</title><h1>Native browser fixture</h1>'));
  const site=await listen((req,res)=>{hits.push(req.url);if(req.url==='/download'){res.writeHead(200,{'content-type':'application/octet-stream','content-disposition':'attachment;filename=blocked.txt'});return res.end('not saved');}if(req.url==='/redirect'){res.writeHead(302,{location:'file:///tmp/not-allowed'});return res.end();}res.writeHead(200,{'content-type':'text/html;charset=utf-8'});res.end(`<title>Fixture ${req.url}</title><h1 id="page">Real page ${req.url}</h1><a href="/two">Next page</a>`);});
  window=new BrowserWindow({title:'沙之书 · 浏览器隔离验收',width:1000,height:700,show:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});await window.loadURL(chrome);
  host=createConversationBrowser({deniedOrigins:()=>[chrome],onState:state=>states.push(state)});host.attachWindow(window);
  const bounds={x:600,y:80,width:380,height:590};
  const command=(conversationId,action,extra={})=>host.command({conversationId,action,...extra});
  const findPage=()=>webContents.getAllWebContents().find(wc=>wc.id!==window.webContents.id&&wc.getURL().startsWith(site));
  for(let i=0;i<30;i++)await command('empty-'+i,'show',{bounds});
  await command('A','show',{bounds});assert.equal(window.contentView.children.length,0,'empty browser does not obscure its placeholder or consume page slots');
  await command('A','navigate',{url:site+'/one'});await wait(()=>states.some(s=>s.conversationId==='A'&&s.url===site+'/one'&&!s.loading));
  const a=findPage();assert(a);assert(hits.includes('/one'));assert.equal(window.contentView.children.length,1);
  assert.equal(await a.executeJavaScript('document.querySelector("h1").textContent'),'Real page /one');
  assert.deepEqual(await a.executeJavaScript('({bridge:typeof window.sandbook,node:typeof require,process:typeof process})'),{bridge:'undefined',node:'undefined',process:'undefined'});
  const prefs=a.getLastWebPreferences();assert(prefs.sandbox&&prefs.contextIsolation&&!prefs.nodeIntegration&&!prefs.preload);checks.push('real-page-no-node-no-preload');
  await a.executeJavaScript('localStorage.setItem("secret","only-A");document.cookie="scope=A"');
  await command('B','show',{bounds});await command('B','navigate',{url:site+'/one'});await wait(()=>states.some(s=>s.conversationId==='B'&&s.url===site+'/one'&&!s.loading));
  const b=webContents.getAllWebContents().find(wc=>wc.id!==a.id&&wc.id!==window.webContents.id&&wc.getURL().startsWith(site));assert(b);assert.notEqual(a.session,b.session);
  assert.deepEqual(await b.executeJavaScript('({cookie:document.cookie,stored:localStorage.getItem("secret")})'),{cookie:'',stored:null});checks.push('conversation-cookies-and-storage-isolated');
  await command('A','show',{bounds});assert.equal(await a.executeJavaScript('localStorage.getItem("secret")'),'only-A');
  await command('A','navigate',{url:site+'/two'});await wait(()=>a.getURL()===site+'/two'&&!a.isLoading());assert((await command('A','state')).canGoBack);
  await command('A','back');await wait(()=>a.getURL()===site+'/one'&&!a.isLoading());await command('A','forward');await wait(()=>a.getURL()===site+'/two'&&!a.isLoading());
  const before=hits.filter(url=>url==='/two').length;await command('A','reload');await wait(()=>hits.filter(url=>url==='/two').length>before&&!a.isLoading());checks.push('real-history-reload-and-session-restore');
  for(const url of ['file:///tmp/a','data:text/html,blocked','javascript:alert(1)',chrome+'/api/bootstrap'])await assert.rejects(command('A','navigate',{url}));
  assert.equal(await a.executeJavaScript(`fetch(${JSON.stringify(chrome+'/api/bootstrap')}).then(()=>false,()=>true)`),true);
  await command('A','navigate',{url:site+'/redirect'});await wait(()=>!a.isLoading());assert(!a.getURL().startsWith('file:'));checks.push('scheme-redirect-and-app-origin-blocked');
  await command('A','navigate',{url:site+'/one'});await wait(()=>a.getURL()===site+'/one'&&!a.isLoading());
  const contentsBefore=webContents.getAllWebContents().length;
  assert.equal(await a.executeJavaScript(`window.open(${JSON.stringify(site+'/two')})===null`),true);assert.equal(webContents.getAllWebContents().length,contentsBefore);
  assert.equal(await a.executeJavaScript('Notification.requestPermission()'),'denied');
  await a.executeJavaScript(`(()=>{const link=document.createElement('a');link.href=${JSON.stringify(site+'/download')};document.body.append(link);link.click()})()`);await wait(()=>states.some(s=>s.error.includes('下载')));checks.push('popup-download-and-permissions-denied');
  await command('A','hide');assert.equal(window.contentView.children.length,0);await command('B','show',{bounds});assert.equal(window.contentView.children.length,1);window.hide();await wait(()=>window.contentView.children.length===0);window.show();await command('B','show',{bounds});window.setSize(950,650);await wait(()=>window.contentView.children.length===0);checks.push('hide-switch-window-hide-and-resize-detach');
  const aSession=a.session;await command('A','close');assert(a.isDestroyed());assert.equal((await aSession.cookies.get({})).length,0);const closing=host.close();assert.equal(host.close(),closing);await closing;assert(b.isDestroyed());assert.equal(window.contentView.children.length,0);checks.push('close-destroys-contents-and-clears-session');
  await mkdir(path.join(root,'artifacts'),{recursive:true});await writeFile(path.join(root,'artifacts/browser-native-smoke.json'),JSON.stringify({createdAt:new Date().toISOString(),packaged:false,electron:process.versions.electron,checks:checks.map(name=>({name,passed:true})),realLocalNavigation:true,remoteAccountsTested:false,agentBrowserControl:false},null,2));console.log('PASS '+checks.length+' real native browser checks');
}catch(error){console.error(error);process.exitCode=1;}finally{
  await host?.close();window?.destroy();for(const server of servers){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}app.exit(process.exitCode||0);
}}
app.whenReady().then(run).catch(error=>{console.error(error);app.exit(1);});
