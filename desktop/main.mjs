import {createMainWindowRecovery} from './main-window-recovery.mjs';
import {installImagePreview} from './image-preview.mjs';
import {displayProductVersion} from '../src/shared/product-version.mjs';
import {createPetPreferences} from './pet-preferences.mjs';
import {petMenuTemplate} from './pet-context-menu.mjs';
import {sideForPet} from '../src/shared/pet-presentation.mjs';
import {createClipboardTextHandler} from './clipboard-text.mjs';
import {createCredentialSubmissionHandler} from './credential-submission.mjs';
import {createDshPluginManagementHandler} from './dsh-plugin-management.mjs';
import {createDevelopmentProjectsHandler} from './development-projects.mjs';
import {createControlledAttachmentPicker} from './controlled-attachment-picker.mjs';
import {createControlledAttachmentDownload} from './controlled-attachment-download.mjs';
import {app,webContents,BrowserWindow,Tray,Menu,nativeImage,nativeTheme,ipcMain,clipboard,dialog,shell,screen,desktopCapturer,systemPreferences} from 'electron';
import {fork} from 'node:child_process';
import {mkdir,readFile,writeFile,stat,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {deflateSync} from 'node:zlib';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createComposerCapture} from './composer-capture.mjs';
import {createComposerMicrophonePermissions} from './composer-microphone.mjs';
import {createScreenCaptureHost} from './screen-capture.mjs';
import {createPetCaptureHost} from './pet-capture.mjs';
import {installDshPopups} from './dsh-window.mjs';
import {runtimeNativeToolsInput} from './runtime-native-tools-input.mjs';
import {createWindowAppearance} from './window-appearance.mjs';
import {createConversationBrowser} from './conversation-browser.mjs';
import {observeWindowVisibility,setWindowVisible} from './window-visibility.mjs';
import {installNativeWindowControls} from './native-window-controls.mjs';
import {requireApplicationFrame} from './management-target.mjs';
import {createManagementNavigation} from './management-navigation.mjs';
import {createPetChatWindows} from './pet-chat-window.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const packaged=app.isPackaged;
const backendRoot=packaged?path.join(process.resourcesPath,'backend'):root;
const runtimeRoot=packaged?path.join(process.resourcesPath,'dsh'):path.join(root,'runtime/dsh');
const pluginRoot=packaged?path.join(process.resourcesPath,'plugins/suna-dsh'):path.join(root,'plugins/suna-dsh');
const preload=path.join(path.dirname(fileURLToPath(import.meta.url)),'preload.cjs');
const applicationIcon=path.join(path.dirname(fileURLToPath(import.meta.url)),'assets/icon.png');
const dataDir=process.env.SAND_DATA_DIR || app.getPath('userData');
const developmentUrl=!packaged?process.env.SAND_RENDERER_URL:undefined;
let backend,apiUrl,rendererUrl,nativeHeaders={},mainWindow,petWindow,guiWindow,tray,quitting=false,shutdownTask,petCharacter='aiko',clickThrough=false;
let managementNavigation,petChats;
const petPreferences=createPetPreferences(path.join(dataDir,'desktop-pets.json'));
const nativeWindows=new Set();
const windowAppearance=createWindowAppearance({nativeTheme,windows:()=>[mainWindow,managementNavigation?.getWindow(),...(petChats?.windows()??[])]});
const guiDiagnostics={console:[],network:[]};
const petDiagnostics=[];
let browserCommands=Promise.resolve();
const conversationBrowser=createConversationBrowser({deniedOrigins:()=>[rendererUrl,apiUrl],onState:state=>{if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send('sandbook:browser-state',state);}});
const captureHost=createPetCaptureHost({rendererUrl:()=>rendererUrl,readCharacter:async id=>(await api('/snapshot')).characters.find(person=>person.id===id),existingPet:id=>id===petCharacter?petWindow:undefined,secure,contract:await import(pathToFileURL(path.join(backendRoot,'src/runtime/pet-capture-contract.mjs')).href)});
const screenCaptureHost=createScreenCaptureHost({desktopCapturer:{getSources:options=>desktopCapturer.getSources(options)},screen:{getPrimaryDisplay:()=>screen.getPrimaryDisplay(),getAllDisplays:()=>screen.getAllDisplays()},systemPreferences:{getMediaAccessStatus:type=>systemPreferences.getMediaAccessStatus(type)},authorize:({binding})=>api('/screen-permissions/check',binding)});
const controlledAttachmentPicker=createControlledAttachmentPicker({api,dialog});
const downloadControlledAttachment=createControlledAttachmentDownload({api,getApiUrl:()=>apiUrl});
const composerCapture=createComposerCapture({api,desktopCapturer:{getSources:options=>desktopCapturer.getSources(options)},screen:{getPrimaryDisplay:()=>screen.getPrimaryDisplay(),getAllDisplays:()=>screen.getAllDisplays()},systemPreferences:{getMediaAccessStatus:type=>systemPreferences.getMediaAccessStatus(type)}});
const composerMicrophone=createComposerMicrophonePermissions({
  getMainContents:()=>mainWindow&&!mainWindow.isDestroyed()?mainWindow.webContents:null,
  getRendererUrl:()=>rendererUrl,
});
const pendingScreenCaptures=new Map();
async function handleScreenMessage(message){
  if(message?.type==='screen-capture-cancel'){pendingScreenCaptures.get(message.id)?.abort();return;}
  if(message?.type==='screen-capture-release-run'){screenCaptureHost.releaseRun(message.runId);return;}
  if(message?.type==='screen-capture-revoke'){screenCaptureHost.revoke(message);return;}
  if(message?.type!=='screen-capture'||quitting||!apiUrl||typeof message.id!=='string'||pendingScreenCaptures.has(message.id))return;
  const controller=new AbortController();pendingScreenCaptures.set(message.id,controller);
  const reply=value=>{if(backend?.connected&&!quitting)backend.send({type:'screen-capture-result',id:message.id,binding:message.binding,...value},()=>{});};
  try{const result=await screenCaptureHost.capture({...message.binding,signal:controller.signal});if(!controller.signal.aborted)reply({ok:true,result});}
  catch(error){reply({ok:false,error:{code:error.code??'capture.unavailable',reason:error.reason??'capture.failed'}});}
  finally{pendingScreenCaptures.delete(message.id);}
}
app.setName('沙之书');
if(process.env.SAND_DATA_DIR)app.setPath('userData',dataDir);
const exists=async file=>{try{await stat(file);return true;}catch{return false;}};
const safeError=error=>String(error?.message || error).replace(/([?&]token=)[^\s&]+/g,'$1[隐藏]');

// A code-native monochrome book glyph; no external image or font is required.
function trayImage(){const size=18,raw=Buffer.alloc((size*4+1)*size);for(let y=0;y<size;y++)for(let x=0;x<size;x++){const ink=(x===3||x===14)&&y>=4&&y<=14 || (y===4||y===14)&&x>=3&&x<=14 || x===8&&y>=3&&y<=14 || y===3&&x>=4&&x<=7 || y===5&&x>=9&&x<=13;const at=y*(size*4+1)+1+x*4;raw[at+3]=ink?255:0;}const crc=bytes=>{let c=0xffffffff;for(const byte of bytes){c^=byte;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);}return(c^0xffffffff)>>>0;};const chunk=(type,data)=>{const name=Buffer.from(type),length=Buffer.alloc(4),checksum=Buffer.alloc(4);length.writeUInt32BE(data.length);checksum.writeUInt32BE(crc(Buffer.concat([name,data])));return Buffer.concat([length,name,data,checksum]);};const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(size,0);ihdr.writeUInt32BE(size,4);ihdr[8]=8;ihdr[9]=6;const image=nativeImage.createFromBuffer(Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]));image.setTemplateImage(true);return image;}

async function startBackend(){
  if(process.env.SAND_API_URL&&!packaged){apiUrl=process.env.SAND_API_URL;rendererUrl=developmentUrl || apiUrl;const bootstrap=await fetch(new URL('/api/bootstrap',apiUrl)).then(r=>r.json());nativeHeaders={'x-sandbook-csrf':bootstrap.csrfToken};return;}
  const executable=path.join(runtimeRoot,'bin',process.platform==='win32'?'node.exe':'node');
  if(!await exists(executable))throw new Error('安装包缺少内置 Node 运行环境，请重新安装完整的沙之书。');
  await mkdir(dataDir,{recursive:true,mode:0o700});
  const env={PATH:path.join(runtimeRoot,'bin')+path.delimiter+(process.env.PATH || ''),HOME:process.env.HOME || '',LANG:process.env.LANG || 'zh_CN.UTF-8',TMPDIR:process.env.TMPDIR || '',SystemRoot:process.env.SystemRoot || '',SAND_DATA_DIR:dataDir,SAND_RUNTIME_DIR:runtimeRoot,SAND_NAPCAT_RUNTIME_DIR:packaged?path.join(process.resourcesPath,'napcat'):path.join(root,'runtime/napcat'),SAND_PLUGIN_DIR:pluginRoot,SAND_UI_DIR:path.join(backendRoot,'dist'),SAND_PORT:process.env.SAND_PORT || (developmentUrl?'4261':'0'),SAND_PROJECT_ROOT:backendRoot,SAND_DEVELOPMENT:developmentUrl?'1':'0',SAND_NATIVE_CAPTURE:'1'};
  backend=fork(path.join(backendRoot,'src/server.mjs'),[],{execPath:executable,execArgv:[],cwd:backendRoot,env,stdio:['ignore','pipe','pipe','ipc']});
  backend.on('message',message=>{captureHost.handle(message,result=>{if(backend?.connected&&!quitting)backend.send(result,()=>{});});void handleScreenMessage(message).catch(()=>{});});
  let tail='';for(const stream of [backend.stdout,backend.stderr])stream.on('data',b=>{tail=(tail+safeError(b.toString())).slice(-4000);});
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('后台服务启动超时。'+tail)),30000);backend.once('error',error=>{clearTimeout(timer);reject(error);});backend.on('message',message=>{if(message?.type==='ready'){clearTimeout(timer);apiUrl=message.url;rendererUrl=developmentUrl || apiUrl;nativeHeaders=message.nativeHeaders || {};resolve();}});backend.once('exit',code=>{clearTimeout(timer);if(!apiUrl)reject(new Error('后台服务未能启动。'+tail));else if(!quitting)void dialog.showMessageBox({type:'error',title:'沙之书',message:'后台服务已停止',detail:'请退出后重新打开应用。',buttons:['知道了']});});});
}
async function api(route,body,{signal,redirect,method=body===undefined?'GET':'POST'}={}){const response=await fetch(new URL('/api'+route,apiUrl),{signal,redirect,method,headers:{...nativeHeaders,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();if(!response.ok)throw Object.assign(new Error(value.error || `请求失败 ${response.status}`),{status:response.status,code:value.code});return value;}
async function restoreWindowAppearance(){const saved=await api('/settings');return windowAppearance.set(saved.appearance??{transparency:50,blur:'system'});}
function trusted(event){if(!nativeWindows.has(event.sender.id)||event.senderFrame!==event.sender.mainFrame)throw new Error('Native capability unavailable');const url=new URL(event.senderFrame.url);const expected=new URL(rendererUrl);if(!['http:','https:'].includes(expected.protocol)||url.origin!==expected.origin||url.pathname!==expected.pathname||url.username||url.password)throw new Error('Unexpected renderer origin');}
function applicationFrame(event){trusted(event);return requireApplicationFrame(event,[mainWindow,managementNavigation.getWindow(),...(petChats?.windows()??[])],rendererUrl);}
function secure(window,origin,{native=false}={}){
  const contentsId=window.webContents.id;if(native){window.webContents.on('destroyed',()=>composerCapture.cancelOwner(String(contentsId)));window.webContents.on('did-start-navigation',(_event,_url,_inPlace,isMainFrame)=>{if(isMainFrame)composerCapture.cancelOwner(String(contentsId));});nativeWindows.add(contentsId);observeWindowVisibility(window);}
  window.on('closed',()=>nativeWindows.delete(contentsId));
  window.webContents.setWindowOpenHandler(({url})=>{void openExternal(url);return{action:'deny'};});
  window.webContents.on('will-navigate',(event,url)=>{try{if(new URL(url).origin!==origin){event.preventDefault();void openExternal(url);}}catch{event.preventDefault();}});
  window.webContents.session.setPermissionCheckHandler(composerMicrophone.check);
  window.webContents.session.setPermissionRequestHandler(composerMicrophone.request);
  window.webContents.on('will-attach-webview',event=>event.preventDefault());
}
async function openExternal(url){try{const parsed=new URL(url);if(['https:','http:'].includes(parsed.protocol)&&!parsed.username&&!parsed.password)await shell.openExternal(parsed.href);}catch{}}
const mainWindowRecovery=createMainWindowRecovery({app,getWindow:()=>mainWindow,createWindow:()=>createMain(),rendererUrl:()=>rendererUrl,onError:error=>void showError(error),record:entry=>console.info(JSON.stringify({event:'main-window.lifecycle',time:new Date().toISOString(),...entry}))});
function showMain(){return mainWindowRecovery.show();}
const managementDiagnostics={events:[]};let managementReportWrites=Promise.resolve();
function reportManagementNavigation(event){
 if(packaged||!process.env.SAND_MANAGEMENT_REPORT)return;
 if(!path.isAbsolute(process.env.SAND_MANAGEMENT_REPORT))return;
 const location=path.resolve(process.env.SAND_MANAGEMENT_REPORT),privateRoots=[path.resolve(tmpdir()),path.resolve('/private/tmp')];
 if(!privateRoots.some(root=>location.startsWith(root+path.sep)))return;
 const describe=window=>{if(!window||window.isDestroyed())return null;let ready=false;try{ready=!window.webContents.isLoadingMainFrame()&&new URL(window.webContents.getURL()).origin===new URL(rendererUrl).origin;}catch{}return {windowId:window.id,webContentsId:window.webContents.id,visible:window.isVisible(),focused:window.isFocused(),loading:window.webContents.isLoadingMainFrame(),ready};};
 managementDiagnostics.events.push(event);managementDiagnostics.events.splice(0,Math.max(0,managementDiagnostics.events.length-64));
 const current=managementNavigation?.getWindow(),requests=managementDiagnostics.events.filter(item=>item.kind==='management'&&item.phase==='queued'&&item.windowId===current?.id),last=requests.at(-1);
 const value={checkedAt:new Date().toISOString(),main:describe(mainWindow),management:describe(current),reuseCount:Math.max(0,requests.length-1),lastSection:last?.section,lastRequestId:last?.requestId,events:[...managementDiagnostics.events]};
 managementReportWrites=managementReportWrites.then(async()=>{await writeFile(location,JSON.stringify(value,null,2),{mode:0o600});await chmod(location,0o600);}).catch(()=>{});
}
managementNavigation=createManagementNavigation({
 createManagementWindow(){
  const window=new BrowserWindow({title:'沙之书 · 管理',modal:false,icon:applicationIcon,width:1120,height:800,minWidth:720,minHeight:560,show:false,backgroundColor:process.platform==='darwin'?'#00000000':'#e9e9e9',...windowAppearance.windowOptions(),titleBarStyle:process.platform==='darwin'?'hiddenInset':'default',trafficLightPosition:{x:16,y:15},webPreferences:{preload,contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true}});
  window.on('close',event=>{if(!quitting){event.preventDefault();setWindowVisible(window,false);}});
  const windowId=window.id,webContentsId=window.webContents.id;
  for(const event of ['show','hide','focus','blur','closed'])window.on(event,()=>reportManagementNavigation({kind:'management',phase:event,windowId,webContentsId}));
  secure(window,new URL(rendererUrl).origin,{native:true});windowAppearance.apply(window);installNativeWindowControls(window,{railWidth:92,scale:1,gap:9,centerY:22});
  return window;
 },
 showWindow:window=>setWindowVisible(window,true),rendererUrl:()=>rendererUrl,showMain,getMainWindow:()=>mainWindow,readSnapshot:()=>api('/snapshot'),readChannels:()=>api('/channels'),isQuitting:()=>quitting,onError:error=>void showError(error),onNavigation:reportManagementNavigation,
});
const openManagement=input=>managementNavigation.openManagement(input);
const openConversation=id=>managementNavigation.openConversation(id);
petChats=createPetChatWindows({
 createWindow(target){
  const window=new BrowserWindow({title:'沙之书 · 私聊',width:420,height:600,minWidth:320,minHeight:360,show:false,backgroundColor:process.platform==='darwin'?'#00000000':'#e9e9e9',...windowAppearance.windowOptions(),titleBarStyle:process.platform==='darwin'?'hiddenInset':'default',trafficLightPosition:{x:12,y:15},webPreferences:{preload,contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true}});
  window.on('close',event=>{if(!quitting){event.preventDefault();setWindowVisible(window,false);}});
  secure(window,new URL(rendererUrl).origin,{native:true});
  windowAppearance.apply(window);
  return window;
 },
 readSnapshot:()=>api('/snapshot?scope=management'),
 createConversation:characterId=>api('/conversations',{channel:'desktop',kind:'direct',participantIds:[characterId]}),
 rendererUrl:()=>rendererUrl,
 showWindow:window=>{setWindowVisible(window,true);window.focus();},
});
const openPetChat=characterId=>petChats.open(characterId);

const openSettings=options=>managementNavigation.openSettings(options);
const openRoleSettings=target=>managementNavigation.openRoleSettings(target);
function createMain(){mainWindow=new BrowserWindow({title:'沙之书',icon:applicationIcon,width:1180,height:820,minWidth:720,minHeight:560,show:false,backgroundColor:process.platform==='darwin'?'#00000000':'#e9e9e9',...windowAppearance.windowOptions(),titleBarStyle:process.platform==='darwin'?'hiddenInset':'default',trafficLightPosition:{x:16,y:15},webPreferences:{preload,contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true}});windowAppearance.apply(mainWindow);const nativeControls=installNativeWindowControls(mainWindow,{railWidth:92,scale:1,gap:9,centerY:22});let nativeReportTimer;const reportNativeControls=()=>{if(packaged||!process.env.SAND_NATIVE_CONTROLS_REPORT)return;let value;try{value=nativeControls.inspect();}catch{value={available:false,reason:'NATIVE_CONTROLS_INSPECT_FAILED'};}void writeFile(process.env.SAND_NATIVE_CONTROLS_REPORT,JSON.stringify({checkedAt:new Date().toISOString(),...value},null,2),{mode:0o600}).catch(()=>{});};const queueNativeReport=()=>{clearTimeout(nativeReportTimer);nativeReportTimer=setTimeout(reportNativeControls,80);nativeReportTimer.unref();};mainWindow.on('resize',queueNativeReport);mainWindow.once('closed',()=>clearTimeout(nativeReportTimer));secure(mainWindow,new URL(rendererUrl).origin,{native:true});conversationBrowser.attachWindow(mainWindow);mainWindowRecovery.observe(mainWindow);mainWindow.once('ready-to-show',()=>{setWindowVisible(mainWindow,true);queueNativeReport();});mainWindow.on('close',event=>{if(!quitting){event.preventDefault();setWindowVisible(mainWindow,false);}});managementNavigation.attachMain(mainWindow);const window=mainWindow;void window.loadURL(rendererUrl).catch(error=>mainWindowRecovery.loadRejected(window,error));return window;}
const sceneWindows=new Map();
async function openPluginScene(id){
  if(typeof id!=='string'||!/^suna-[a-z0-9-]{1,58}$/.test(id))throw Error('插件标识无效');
  const {room:scene}=await api('/plugins/'+id+'/scene-state');
  if(!scene)throw Error('场景插件未启动');
  const previous=sceneWindows.get(id);
  if(previous&&!previous.isDestroyed()){if(previous.isMinimized())previous.restore();previous.show();previous.focus();return;}
  const url=new URL(rendererUrl);url.search='';url.searchParams.set('window','plugin-scene');url.searchParams.set('plugin',id);
  const win=new BrowserWindow({title:scene.name,width:1180,height:760,minWidth:500,minHeight:340,show:false,backgroundColor:'#162d45',webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true}});
  sceneWindows.set(id,win);secure(win,url.origin);
  win.on('closed',()=>{if(sceneWindows.get(id)===win)sceneWindows.delete(id)});
  try{await win.loadURL(url.href);if(!win.isDestroyed())win.show()}catch(error){if(!win.isDestroyed())win.destroy();throw error}
}
async function togglePet(characterId){return changePet(characterId);}
let petChanges=Promise.resolve(),lastVisiblePet=null;
function visiblePet(){return petWindow?.isVisible()?petCharacter:null;}
function petFrame(event){
  trusted(event);
  if(!petWindow||petWindow.isDestroyed()||event.sender!==petWindow.webContents)return false;
  const params=new URL(event.senderFrame.url).searchParams;
  return params.has('pet')&&params.get('character')===petCharacter;
}
function petDisplayState(){
  const bounds=petWindow?.getContentBounds(),area=bounds?screen.getDisplayMatching(bounds).workArea:null;
  const side=bounds?sideForPet(bounds,area):null;
  const edgeX=side==='st_side_left'?area.x-bounds.x:side==='st_side_right'?area.x+area.width-bounds.x:null;
  return {characterId:petCharacter,side,edgeX};
}
function publishPetDisplay(){if(petWindow&&!petWindow.isDestroyed())petWindow.webContents.send('sandbook:pet-display',petDisplayState());}
function applyPetScale(scale){
  if(!petWindow||petWindow.isDestroyed())return;
  const before=petWindow.getBounds(),area=screen.getDisplayMatching(before).workArea;
  const width=Math.min(Math.round(340*scale),area.width),height=Math.min(Math.round(420*scale),area.height);
  const x=Math.min(area.x+area.width-width,Math.max(area.x,Math.round(before.x+(before.width-width)/2)));
  const y=Math.min(area.y+area.height-height,Math.max(area.y,before.y+before.height-height));
  petWindow.setBounds({x,y,width,height});publishPetDisplay();
}
function publishPetVisibility(){
  const id=visiblePet();
  if(id!==lastVisiblePet){
    lastVisiblePet=id;
    for(const window of [mainWindow,managementNavigation.getWindow()]){
      if(window&&!window.isDestroyed())window.webContents.send('sandbook:visible-pet',id);
    }
  }
  refreshTray();
}
function changePet(characterId,visible){
  if(characterId!==undefined&&(typeof characterId!=='string'||!characterId||characterId.length>200))throw new Error('角色标识无效');
  const task=petChanges.then(async()=>{
    const chosen=characterId??petCharacter;
    const current=visiblePet();
    const show=visible??(current!==chosen);
    if(!show){
      if(current===chosen)petWindow.close();
      return false;
    }
    if(current===chosen)return true;
    if(!petWindow){
      const area=screen.getPrimaryDisplay().workArea;
      petWindow=new BrowserWindow({title:'沙之书 · 桌宠',width:340,height:420,x:area.x+area.width-370,y:area.y+area.height-450,transparent:process.env.SAND_SMOKE_PET_OPAQUE!=='1',frame:false,hasShadow:false,alwaysOnTop:true,skipTaskbar:true,resizable:true,minWidth:170,minHeight:210,show:false,backgroundColor:process.env.SAND_SMOKE_PET_OPAQUE==='1'?'#ffffff':'#00000000',webPreferences:{preload,contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true}});
      secure(petWindow,new URL(rendererUrl).origin,{native:true});
      if(process.env.SAND_SMOKE_REPORT)petWindow.webContents.on('console-message',details=>{if(['warning','error',2,3].includes(details.level)&&petDiagnostics.length<30)petDiagnostics.push(safeError(details.message));});
      petWindow.setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true});
      petWindow.setAlwaysOnTop(true,'floating');
      petWindow.on('show',publishPetVisibility);petWindow.on('hide',publishPetVisibility);
      petWindow.on('move',publishPetDisplay);petWindow.on('resize',publishPetDisplay);
      petWindow.on('closed',()=>{petWindow=undefined;clickThrough=false;publishPetVisibility();});
    }
    if(petCharacter!==chosen&&clickThrough)setPetClickThrough(false);
    petCharacter=chosen;
    const window=petWindow,url=new URL(rendererUrl);
    url.searchParams.set('pet','');url.searchParams.set('character',chosen);
    if(process.env.SAND_SMOKE_REPORT)url.searchParams.set('petdebug','1');
    try{await window.loadURL(url.href);}catch(error){if(!window.isDestroyed())window.close();throw error;}
    if(window.isDestroyed())return false;
    applyPetScale((await petPreferences.get(chosen)).scale);
    window.showInactive();publishPetVisibility();return true;
  });
  petChanges=task.catch(()=>{});
  return task;
}
function setPetClickThrough(value){clickThrough=!!value;if(petWindow&&!petWindow.isDestroyed())petWindow.setIgnoreMouseEvents(clickThrough,{forward:true});refreshTray();}
async function openRuntimeGui(){const {url}=await api('/runtime/gui',{});const parsed=new URL(url);if(!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname)||!['http:','https:'].includes(parsed.protocol))throw new Error('DSH GUI 地址不属于本机运行环境');if(guiWindow&&!guiWindow.isDestroyed()){await guiWindow.loadURL(url);guiWindow.show();guiWindow.focus();return;}guiWindow=new BrowserWindow({title:'DeepSeek Harness (suna)',titleBarStyle:'default',width:1180,height:820,minWidth:720,minHeight:520,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true,preload:path.join(root,'desktop/dsh-preload.cjs'),partition:'persist:sandbook-dsh'}});secure(guiWindow,parsed.origin);guiWindow.on('page-title-updated',event=>{event.preventDefault();guiWindow.setTitle('DeepSeek Harness (suna)');});installDshPopups(guiWindow,{openExternal:url=>shell.openExternal(url),onError:()=>showError(new Error('无法打开登录链接，请检查系统默认浏览器。'))});if(process.env.SAND_SMOKE_REPORT){guiWindow.webContents.on('console-message',details=>{if(['warning','error',2,3].includes(details.level)&&guiDiagnostics.console.length<40)guiDiagnostics.console.push(safeError(details.message));});guiWindow.webContents.session.webRequest.onErrorOccurred({urls:[parsed.origin+'/*']},details=>{if(guiDiagnostics.network.length<40)guiDiagnostics.network.push({path:new URL(details.url).pathname,error:details.error,type:details.resourceType});});}await guiWindow.loadURL(url);}
function refreshTray(){if(!tray)return;tray.setContextMenu(Menu.buildFromTemplate([{label:'打开沙之书',click:showMain},{label:'设置…',click:()=>void openSettings().catch(showError)},{label:petWindow?'隐藏桌宠':'显示桌宠',click:()=>void togglePet().catch(showError)},{label:'恢复桌宠鼠标交互',enabled:!!petWindow&&clickThrough,click:()=>setPetClickThrough(false)},{type:'separator'},{label:'打开 DSH',click:()=>void openRuntimeGui().catch(showError)},{type:'separator'},{label:'退出沙之书',click:()=>app.quit()}]));}
const showError=error=>dialog.showMessageBox({type:'error',title:'沙之书',message:safeError(error),buttons:['知道了']});
function setupIpc(){
  installImagePreview({BrowserWindow,ipcMain,screen,applicationFrame,rendererUrl:()=>rendererUrl});
  ipcMain.handle('sandbook:write-clipboard-text',createClipboardTextHandler({applicationFrame,clipboard}));
  ipcMain.handle('sandbook:submit-credentials',createCredentialSubmissionHandler({applicationFrame,api}));
  ipcMain.handle('sandbook:manage-dsh-plugins',createDshPluginManagementHandler({applicationFrame,api}));
  ipcMain.handle('sandbook:development-projects',createDevelopmentProjectsHandler({applicationFrame,api,dialog,nativeAvailable:()=>Boolean(nativeHeaders['x-sandbook-native'])}));
  ipcMain.handle('sandbook:hook-integrations',async(event,input)=>{
    applicationFrame(event);
    const {method,path:route,body}=input??{};
    const collection=route==='/hooks/integrations';
    const item=typeof route==='string'&&/^\/hooks\/integrations\/[A-Za-z0-9_-]{1,128}$/u.test(route);
    const rotation=typeof route==='string'&&/^\/hooks\/integrations\/[A-Za-z0-9_-]{1,128}\/rotate$/u.test(route);
    if(!((method==='GET'&&collection&&body===undefined)||(method==='POST'&&(collection||rotation))||((method==='PATCH'||method==='DELETE')&&item)))throw new Error('Hook 管理请求无效');
    if(method!=='GET'&&(!body||typeof body!=='object'||Array.isArray(body)))throw new Error('Hook 管理请求无效');
    if(!nativeHeaders['x-sandbook-native'])return {ok:false,status:403};
    try{return {ok:true,value:await api(route,body,{method,redirect:'error',signal:AbortSignal.timeout(10000)})};}
    catch(error){return {ok:false,status:Number(error.status)||0};}
  });
  ipcMain.handle('sandbook:open-management',async(event,target)=>{applicationFrame(event);return openManagement(target);});
  ipcMain.handle('sandbook:open-conversation',async(event,id)=>{applicationFrame(event);return openConversation(id);});
  ipcMain.handle('sandbook:open-pet-chat',async(event,characterId)=>{
    trusted(event);
    if(event.sender===petWindow?.webContents){
      if(characterId!==petCharacter)throw new Error('桌宠角色已切换');
    }else{
      applicationFrame(event);
      const target=petChats.targetFor(event.sender);
      if(target&&target.characterId!==characterId)throw new Error('私聊角色不匹配');
    }
    return openPetChat(characterId);
  });

  ipcMain.handle('sandbook:set-runtime-native-tools',async(event,change)=>{
    applicationFrame(event);
    return api('/runtime/native-tools',runtimeNativeToolsInput(change));
  });
  for(const [method,operation] of [['set-window-appearance',value=>windowAppearance.set(value)],['get-window-appearance',()=>windowAppearance.status()]])ipcMain.handle('sandbook:'+method,async(event,value)=>{
    applicationFrame(event);
    return operation(value);
  });
  ipcMain.handle('sandbook:create-managed-channel',async(event,change)=>{
    applicationFrame(event);
    if(!change||change.pluginId!=='suna-napcat'||typeof change.characterId!=='string'||change.characterId.length>200||! /^[A-Za-z0-9_-]{1,128}$/.test(change.requestId??''))throw new Error('账号创建参数无效');
    return api('/plugins/suna-napcat/ui/rpc',{method:'channels.managed.create',params:{characterId:change.characterId,requestId:change.requestId}});
  });
  ipcMain.handle('sandbook:set-channel-administrator',async(event,change)=>{
    applicationFrame(event);
    if(!change||!/^suna-[a-z0-9-]{1,58}$/.test(change.pluginId??'')||['accountId','characterId','administratorUid'].some(key=>typeof change[key]!=='string'||change[key].length>200))throw new Error('管理员设置无效');
    return api('/plugins/'+encodeURIComponent(change.pluginId)+'/ui/rpc',{method:'channels.administrator.save',params:{accountId:change.accountId,characterId:change.characterId,administratorUid:change.administratorUid}});
  });
  ipcMain.handle('sandbook:open-role-settings',async(event,target)=>{applicationFrame(event);return openRoleSettings(target);});
  ipcMain.handle('sandbook:open-plugin-scene',async(event,id)=>{applicationFrame(event);return openPluginScene(id)});
  ipcMain.handle('sandbook:open-settings',async(event,target)=>{applicationFrame(event);return openSettings(target);});
  for(const [name,route] of [['set-tool-permission','/permissions'],['adopt-screen-policy','/permissions/adopt-screen-policy']])ipcMain.handle('sandbook:'+name,async(event,change)=>{applicationFrame(event);return api(route,change);});
  const composerFrame=event=>{applicationFrame(event);if(!mainWindow||mainWindow.isDestroyed()||event.sender!==mainWindow.webContents)throw new Error('截图只允许桌面主窗口');return String(event.sender.id);};
  ipcMain.handle('sandbook:choose-controlled-attachments',(event,input)=>{const owner=composerFrame(event);const closed=()=>controlledAttachmentPicker.cancelOwner(owner);event.sender.once('destroyed',closed);return controlledAttachmentPicker.choose(owner,input).then(result=>{if(result.status!=='unknown'&&!event.sender.isDestroyed())event.sender.removeListener('destroyed',closed);return result;},error=>{if(!event.sender.isDestroyed())event.sender.removeListener('destroyed',closed);throw error;});});
  ipcMain.handle('sandbook:resume-controlled-attachments',(event,input)=>controlledAttachmentPicker.resume(composerFrame(event),input));
  ipcMain.handle('sandbook:cancel-controlled-attachments',(event,input)=>controlledAttachmentPicker.cancel(composerFrame(event),input));
  ipcMain.handle('sandbook:download-controlled-attachment',(event,input)=>{composerFrame(event);return downloadControlledAttachment(event.sender,input);});
  ipcMain.handle('sandbook:capture-composer-attachments',(event,input)=>composerCapture.capture(composerFrame(event),input));
  ipcMain.handle('sandbook:cancel-composer-capture',(event,input)=>composerCapture.cancel(composerFrame(event),input));
  const handle=(name,fn)=>ipcMain.handle('sandbook:'+name,async(event,...args)=>{trusted(event);return fn(...args);});
  ipcMain.handle('sandbook:browser-command',(event,payload)=>{
    trusted(event);if(event.sender!==mainWindow?.webContents||event.senderFrame!==mainWindow.webContents.mainFrame)throw new Error('Browser capability is restricted to the main window.');
    // Keep validation and mutation ordered: a delayed show must never overtake a
    // newer hide caused by opening an application dialog or changing a panel.
    const task=browserCommands.then(async()=>{if(quitting)throw new Error('应用正在关闭。');const snapshot=await api('/snapshot');if(!snapshot.conversations.some(conversation=>conversation.id===payload?.conversationId))throw new Error('会话不存在。');return conversationBrowser.command(payload);});
    browserCommands=task.catch(()=>{});return task;
  });
  ipcMain.handle('sandbook:get-visible-pet',event=>{applicationFrame(event);return visiblePet();});
  ipcMain.handle('sandbook:set-pet-visible',async(event,id,visible)=>{
    applicationFrame(event);
    if(typeof id!=='string'||typeof visible!=='boolean')throw new Error('桌宠开关参数无效');
    await changePet(id,visible);
  });
  ipcMain.handle('sandbook:pet-presentation',async(event)=>{
    if(!petFrame(event))throw new Error('桌宠窗口不可用');
    return {presentation:await petPreferences.get(petCharacter),...petDisplayState()};
  });
  ipcMain.handle('sandbook:pet-event',async(event,input)=>{
    if(!petFrame(event)||input?.characterId!==petCharacter||!['touch_head','touch_hand','touch_body'].includes(input?.action))throw new Error('桌宠触摸事件无效');
    return api('/characters/'+encodeURIComponent(petCharacter)+'/pet-events',{action:input.action,requestId:randomUUID()});
  });
  ipcMain.handle('sandbook:pet-context-menu',async(event,input)=>{
    if(!petFrame(event)||input?.characterId!==petCharacter)throw new Error('桌宠窗口不可用');
    const id=petCharacter,window=petWindow;
    const list=value=>Array.isArray(value)?value.filter(item=>item&&typeof item.id==='string'&&item.id.length<=200&&typeof item.label==='string'&&item.label.length<=200).map(({id,label})=>({id,label})):[];
    const capabilities={states:list(input.states),expressions:list(input.expressions),animations:list(input.animations)};
    const current=()=>petWindow===window&&!window.isDestroyed()&&petCharacter===id;
    const act=task=>{if(current())void Promise.resolve().then(task).catch(error=>{if(current())window.webContents.send('sandbook:pet-operation-error',safeError(error));});};
    const change=value=>act(async()=>{
      const presentation=await petPreferences.update(id,value);
      if(current()){applyPetScale(presentation.scale);window.webContents.send('sandbook:pet-presentation',{characterId:id,presentation});}
    });
    const settings=petPreferences.peek(id);if(!current())return;
    const menu=Menu.buildFromTemplate(petMenuTemplate({settings,capabilities,change,
      chat:()=>act(()=>openPetChat(id)),showMain,mainUnresponsive:mainWindowRecovery.isUnresponsive(),reloadMain:()=>mainWindowRecovery.reloadUnresponsive(),toggleThrough:()=>act(()=>setPetClickThrough(!clickThrough)),
      hide:()=>act(()=>changePet(id,false)),clickThrough}));
    menu.popup({window});
  });
  ipcMain.handle('sandbook:read-pet-pointer',event=>{
    if(!petFrame(event))return null;
    const cursor=screen.getCursorScreenPoint(),bounds=petWindow.getContentBounds();
    const relative=(position,start,size)=>Math.max(-.5,Math.min(1.5,(position-start)/size));
    return {x:relative(cursor.x,bounds.x,bounds.width),y:relative(cursor.y,bounds.y,bounds.height)};
  });
  ipcMain.handle('sandbook:move-pet-window',(event,x,y)=>{
    if(!petFrame(event)||clickThrough)return;
    if(![x,y].every(value=>Number.isInteger(value)&&Math.abs(value)<65536))throw new Error('桌宠位置无效');
    petWindow.setPosition(x||0,y||0);
  });
  handle('show-main',showMain);handle('toggle-pet',togglePet);handle('pet-click-through',setPetClickThrough);handle('runtime-gui',openRuntimeGui);
  handle('import-asset',async()=>{const chosen=await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || mainWindow,{title:'导入角色形象',properties:['openFile'],filters:[{name:'角色形象',extensions:['png','webp','gif','glb','vrm','zip']}]});if(chosen.canceled)return null;return api('/assets/import',{path:chosen.filePaths[0]});});
  handle('set-theme',value=>{if(!['system','light','dark'].includes(value))throw new Error('无效主题');nativeTheme.themeSource=value;});
  handle('save-export',async({name,content}={})=>{if(typeof content!=='string'||Buffer.byteLength(content)>32*1024*1024)throw new Error('导出内容无效或过大');const filename=typeof name==='string'?path.basename(name).slice(0,150):'sandbook-export.json';const chosen=await dialog.showSaveDialog(BrowserWindow.getFocusedWindow() || mainWindow,{title:'保存导出文件',defaultPath:path.join(app.getPath('downloads'),filename)});if(chosen.canceled)return null;await writeFile(chosen.filePath,content,{mode:0o600});return {path:chosen.filePath};});
  handle('choose-runtime-connection',async()=>{const selected=await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || mainWindow,{title:'选择 DSH 插件连接文件',defaultPath:path.join(app.getPath('home'),'.dsh/suna-bridge/connection.json'),properties:['openFile','showHiddenFiles'],filters:[{name:'DSH connection.json',extensions:['json']}]});if(selected.canceled)return null;return api('/runtime/connect',{discoveryFile:selected.filePaths[0]});});
  handle('install-runtime-plugin',async()=>{
    const home=await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || mainWindow,{title:'选择目标 DSH 的数据目录（DSH_HOME）',defaultPath:path.join(app.getPath('home'),'.dsh'),properties:['openDirectory','showHiddenFiles']});if(home.canceled)return null;
    const target=await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || mainWindow,{title:'选择已有 DeepSeek Harness 应用或 CLI 入口',defaultPath:process.platform==='darwin'?'/Applications/DeepSeek Harness.app':undefined,properties:['openFile','showHiddenFiles'],filters:[{name:'DeepSeek Harness',extensions:['app','exe','js','mjs']}]});if(target.canceled)return null;
    const chosen=target.filePaths[0];let executable=path.join(runtimeRoot,'bin',process.platform==='win32'?'node.exe':'node'),cliPath=chosen,profileName='web';
    if(process.platform==='darwin'&&chosen.endsWith('.app')){executable=path.join(chosen,'Contents/MacOS/DeepSeek Harness');cliPath=path.join(chosen,'Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');profileName='desktop';if(!await exists(executable)||!await exists(cliPath))throw new Error('所选应用不包含受支持的 DSH 桌面 CLI。');}
    else if(process.platform==='win32'&&chosen.toLowerCase().endsWith('.exe')){executable=chosen;cliPath=path.join(path.dirname(chosen),'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');profileName='desktop';if(!await exists(cliPath))throw new Error('所选程序不包含受支持的 DSH 桌面 CLI。');}
    return api('/runtime/install-plugin',{dshHome:home.filePaths[0],profileName,executable,cliPath});
  });
}
async function shutdown(){if(shutdownTask)return shutdownTask;quitting=true;shutdownTask=(async()=>{managementNavigation.close();windowAppearance.close();await conversationBrowser.close();await captureHost.close();controlledAttachmentPicker.close();await composerCapture.close();await screenCaptureHost.close();for(const w of BrowserWindow.getAllWindows())w.destroy();tray?.destroy();if(backend&&backend.exitCode===null){await new Promise(resolve=>{const processToClose=backend;const timer=setTimeout(()=>processToClose.kill('SIGTERM'),8000),kill=setTimeout(()=>processToClose.kill('SIGKILL'),12000);processToClose.once('exit',()=>{clearTimeout(timer);clearTimeout(kill);resolve();});if(processToClose.connected)processToClose.send({type:'shutdown'},error=>{if(error)processToClose.kill('SIGTERM');});else processToClose.kill('SIGTERM');});}})();return shutdownTask;}

async function smoke(){
  if(!process.env.SAND_SMOKE_REPORT)return;
  const reportPath=path.resolve(process.env.SAND_SMOKE_REPORT);
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  await mkdir(path.dirname(reportPath),{recursive:true});await pause(800);
  const snapshot=await api('/snapshot');
  const report={createdAt:new Date().toISOString(),packaged,electron:process.versions.electron,backendNode:'bundled',mainVisible:mainWindow.isVisible(),trayCreated:!!tray,administrator:snapshot.characters?.find(p=>p.id==='aiko')?.name,messageCount:snapshot.messages?.length,preload:await mainWindow.webContents.executeJavaScript('typeof window.sandbook?.togglePet')};
  const mainUrl=mainWindow.webContents.getURL(),mainId=mainWindow.webContents.id;
  const originalDraft=await mainWindow.webContents.executeJavaScript('(()=>{const field=document.querySelector(".chat-composer textarea");if(!field)throw Error("Main composer missing");const before=field.value;field.value="管理窗口草稿验证";field.dispatchEvent(new Event("input",{bubbles:true}));return before})()');
  const waitForManagement=async()=>{const deadline=Date.now()+5000;while(Date.now()<deadline){const window=managementNavigation.getWindow();if(window&&!window.isDestroyed()&&!window.webContents.isLoadingMainFrame()&&await window.webContents.executeJavaScript('!!document.querySelector(".settings-page")?.getClientRects().length'))return window;await pause(30);}throw new Error('Management settings did not become ready');};
  let manager,originalAppearance,managerSize;
  try{
    await openSettings({tab:'appearance'});manager=await waitForManagement();const managerId=manager.webContents.id;managerSize=manager.getSize();
    originalAppearance=await manager.webContents.executeJavaScript('(()=>{const field=document.querySelector("#window-transparency");if(!field)throw Error("Settings appearance field missing");const before=field.value;field.value=before==="37"?"38":"37";field.dispatchEvent(new Event("input",{bubbles:true}));return before})()');
    const appearanceDraft=await manager.webContents.executeJavaScript('document.querySelector("#window-transparency").value');
    await openSettings({tab:'appearance'});await waitForManagement();
    report.managementWindow={sameMain:mainWindow.webContents.id===mainId,urlUnchanged:mainWindow.webContents.getURL()===mainUrl,separateWindow:manager.webContents.id!==mainId,singleManager:BrowserWindow.getAllWindows().filter(window=>window===managementNavigation.getWindow()).length===1,reusedManager:managementNavigation.getWindow().webContents.id===managerId,content:await manager.webContents.executeJavaScript('(()=>{const panel=document.querySelector(".settings-page");return{visible:!!panel?.getClientRects().length,panels:document.querySelectorAll(".settings-page").length,overflow:document.documentElement.scrollWidth>innerWidth}})()')};
    await manager.webContents.capturePage().then(image=>writeFile(reportPath.replace(/\.json$/,'-settings.png'),image.toPNG()));
    manager.setSize(760,600);await pause(200);
    report.managementWindow.minimumLayout=await manager.webContents.executeJavaScript('(()=>{const panel=document.querySelector(".settings-page"),body=document.querySelector(".settings-content")||panel;if(!panel||!body)throw Error("Management settings body missing");body.scrollTop=body.scrollHeight;return{overflow:panel.scrollWidth>panel.clientWidth,contentOverflow:body.scrollWidth>body.clientWidth,scrollable:body.scrollHeight>body.clientHeight,scrolled:body.scrollTop>0}})()');
    await manager.webContents.capturePage().then(image=>writeFile(reportPath.replace(/\.json$/,'-settings-minimum.png'),image.toPNG()));
    manager.close();report.managementWindow.closeHidesManager=!manager.isDestroyed()&&!manager.isVisible();
    await openSettings({tab:'appearance'});await waitForManagement();
    report.managementWindow.settingsDraftPreserved=await manager.webContents.executeJavaScript(`document.querySelector('#window-transparency').value===${JSON.stringify(appearanceDraft)}`);
    report.managementWindow.chatDraftPreserved=await mainWindow.webContents.executeJavaScript('document.querySelector(".chat-composer textarea")?.value==="管理窗口草稿验证"');
    const result=report.managementWindow;if(!result.sameMain||!result.urlUnchanged||!result.separateWindow||!result.singleManager||!result.reusedManager||!result.content.visible||result.content.panels!==1||!result.closeHidesManager||!result.settingsDraftPreserved||!result.chatDraftPreserved||result.minimumLayout.overflow||result.minimumLayout.contentOverflow||(result.minimumLayout.scrollable&&!result.minimumLayout.scrolled))throw new Error('Management window assertion failed: '+JSON.stringify(result));
  }finally{
    if(manager&&!manager.isDestroyed()){
      if(originalAppearance!==undefined)await manager.webContents.executeJavaScript(`(()=>{const field=document.querySelector('#window-transparency');if(field){field.value=${JSON.stringify(originalAppearance)};field.dispatchEvent(new Event('input',{bubbles:true}));}})()`);
      if(managerSize)manager.setSize(...managerSize);manager.close();
    }
    await mainWindow.webContents.executeJavaScript(`(()=>{const field=document.querySelector(".chat-composer textarea");if(field){field.value=${JSON.stringify(originalDraft)};field.dispatchEvent(new Event("input",{bubbles:true}));}})()`);
  }
  if(process.env.SAND_SMOKE_SETTINGS_ONLY==='1'){await writeFile(reportPath,JSON.stringify(report,null,2));await mainWindow.webContents.capturePage().then(image=>writeFile(reportPath.replace(/\.json$/,'.png'),image.toPNG()));app.quit();return;}
  let importedPet;if(process.env.SAND_SMOKE_PET){importedPet=await api('/assets/import',{path:path.resolve(process.env.SAND_SMOKE_PET),columns:Number(process.env.SAND_SMOKE_PET_COLUMNS || 1),rows:Number(process.env.SAND_SMOKE_PET_ROWS || 1),fps:Number(process.env.SAND_SMOKE_PET_FPS || 8)});await api('/characters/aiko',{pet:importedPet});report.importedPet=importedPet.type;}
  await togglePet('aiko');await pause(500);
  report.pet={alwaysOnTop:petWindow.isAlwaysOnTop(),visible:petWindow.isVisible(),document:await petWindow.webContents.executeJavaScript('({body:getComputedStyle(document.body).backgroundColor,root:getComputedStyle(document.documentElement).backgroundColor})')};
  if(process.env.SAND_SMOKE_PET){const deadline=Date.now()+30000;while(Date.now()<deadline){report.pet.render=await petWindow.webContents.executeJavaScript('({state:document.querySelector(".pet-renderer")?.dataset.renderState,type:document.querySelector(".pet-renderer")?.dataset.renderType,canvas:[...document.querySelectorAll("canvas")].map(c=>({width:c.width,height:c.height})),error:document.querySelector("[role=alert]")?.textContent})');if(['ready','error'].includes(report.pet.render.state))break;await pause(200);}await pause(500);if(report.pet.render.state!=='ready'||!report.pet.render.canvas.some(c=>c.width>0&&c.height>0))throw new Error('Native pet failed to render: '+JSON.stringify(report.pet.render));}
  report.pet.initialRendererUid=(await petWindow.webContents.executeJavaScript('window.__sandbookPetDiagnostics'))?.rendererUid;
  await api('/settings',{theme:snapshot.settings.theme});await pause(500);
  const earlyImage=await petWindow.webContents.capturePage();await writeFile(reportPath.replace(/\.json$/,'-pet-early.png'),earlyImage.toPNG());await pause(2000);
  const petImage=await petWindow.webContents.capturePage();const bitmap=petImage.toBitmap();report.pet.cornerAlpha=bitmap[3];let coloredPixels=0;for(let i=0;i<bitmap.length;i+=4)if(bitmap[i+3]>32&&Math.max(bitmap[i],bitmap[i+1],bitmap[i+2])-Math.min(bitmap[i],bitmap[i+1],bitmap[i+2])>20)coloredPixels++;report.pet.coloredPixels=coloredPixels;report.pet.console=petDiagnostics;await writeFile(reportPath.replace(/\.json$/,'-pet.png'),petImage.toPNG());
  if(process.env.SAND_SMOKE_PET)report.pet.webgl=await petWindow.webContents.executeJavaScript('(()=>{const c=document.querySelector("canvas"),g=c.getContext("webgl2")||c.getContext("webgl");const e=g?.getExtension("WEBGL_debug_renderer_info");return g?{error:g.getError(),contextLost:g.isContextLost(),attributes:g.getContextAttributes(),maxTextureSize:g.getParameter(g.MAX_TEXTURE_SIZE),vendor:e?g.getParameter(e.UNMASKED_VENDOR_WEBGL):null,renderer:e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):null}:null})()');
  if(process.env.SAND_SMOKE_PET){const canvasPng=await petWindow.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>resolve(document.querySelector("canvas").toDataURL())))');await writeFile(reportPath.replace(/\.json$/,'-canvas.png'),Buffer.from(canvasPng.split(',')[1],'base64'));}
  report.pet.gpuDiagnostics=await petWindow.webContents.executeJavaScript('window.__sandbookPetDiagnostics');
  if(importedPet?.type==='frames'&&(importedPet.columns??1)*(importedPet.rows??1)>1){
    report.pet.frameSamples=[];
    for(let i=0;i<6;i++){const captured=await captureHost.capture({characterId:'aiko',pet:importedPet}),bytes=Buffer.from(captured.data,'base64');report.pet.frameSamples.push({frame:captured.source.frame,sha256:createHash('sha256').update(bytes).digest('hex'),width:captured.width,height:captured.height});await writeFile(reportPath.replace(/\.json$/,`-frame-${i}.png`),bytes);await pause(140);}
    if(new Set(report.pet.frameSamples.map(sample=>sample.frame)).size<2||new Set(report.pet.frameSamples.map(sample=>sample.sha256)).size<2)throw new Error('Native frame animation did not advance');
  }
  if(process.env.SAND_SMOKE_MODEL_URL&&importedPet){
    const modelUrl=new URL(process.env.SAND_SMOKE_MODEL_URL);if(modelUrl.hostname!=='127.0.0.1')throw new Error('Capture smoke model must be localhost');
    await api('/settings',{toneEnabled:false,background:{enabled:false}});await api('/runtime/model',{provider:'suna-native-fixture',model:'native-capture',baseURL:modelUrl.href,apiKey:'local-fixture-not-a-secret'});
    report.selfies=[];
    for(const mode of ['visible','hidden']){
      if(mode==='hidden')await togglePet('aiko');
      const result=await api('/conversations/welcome/messages',{text:'SELFIE_CAPTURE_'+mode,requestId:'selfie-'+mode});
      if(result.runs?.[0]?.status!=='completed')throw new Error('get_selfie tool chain failed: '+JSON.stringify(result.runs));
      const current=await api('/snapshot'),message=current.messages.filter(m=>m.sender.type==='character').at(-1),block=message?.blocks?.find(b=>b.type==='image');
      if(!block?.url?.startsWith('/media-local/'))throw new Error('get_selfie did not produce a durable image message');
      const response=await fetch(new URL(block.url,apiUrl));if(!response.ok)throw new Error('Captured image is not readable through local media service');
      const bytes=Buffer.from(await response.arrayBuffer()),image=nativeImage.createFromBuffer(bytes),pixels=image.toBitmap();let colored=0,visible=0;for(let i=0;i<pixels.length;i+=4){if(pixels[i+3])visible++;if(pixels[i+3]>32&&Math.max(pixels[i],pixels[i+1],pixels[i+2])-Math.min(pixels[i],pixels[i+1],pixels[i+2])>20)colored++;}
      if(image.isEmpty()||colored<100||createHash('sha256').update(bytes).digest('hex')!==block.sha256)throw new Error('Captured role pixels/hash invalid');
      await writeFile(reportPath.replace(/\.json$/,`-selfie-${mode}.png`),bytes);report.selfies.push({mode,status:message.status,taskStatus:current.messageTasks.find(t=>t.task_id===message.taskId)?.status,mime:response.headers.get('content-type'),...image.getSize(),bytes:bytes.length,sha256:block.sha256,coloredPixels:colored,visiblePixels:visible});
    }
    if(process.env.SAND_SMOKE_CAPTURE_ONLY==='1'){await writeFile(reportPath,JSON.stringify(report,null,2));app.quit();return;}
    await togglePet('aiko');
  }
  if(importedPet?.type==='live2d'&&report.pet.coloredPixels>=500){
    const second=await api('/assets/import',{path:path.resolve(process.env.SAND_SMOKE_PET)});let uid=report.pet.gpuDiagnostics.rendererUid;report.pet.assetSwitches=[];
    for(const [label,pet] of [['second',second],['restored',importedPet]]){await api('/characters/aiko',{pet});const deadline=Date.now()+30000;let detail;while(Date.now()<deadline){detail=await petWindow.webContents.executeJavaScript('({state:document.querySelector(".pet-renderer")?.dataset.renderState,diagnostics:window.__sandbookPetDiagnostics})');if(detail.state==='ready'&&detail.diagnostics?.rendererUid!==uid)break;await pause(100);}await pause(500);const shot=await petWindow.webContents.capturePage(),pixels=shot.toBitmap();let color=0;for(let i=0;i<pixels.length;i+=4)if(pixels[i+3]>32&&Math.max(pixels[i],pixels[i+1],pixels[i+2])-Math.min(pixels[i],pixels[i+1],pixels[i+2])>20)color++;await writeFile(reportPath.replace(/\.json$/,`-pet-${label}.png`),shot.toPNG());if(detail.state!=='ready'||detail.diagnostics?.rendererUid===uid||color<500)throw new Error('Pet asset switch failed: '+JSON.stringify({label,detail,coloredPixels:color}));uid=detail.diagnostics.rendererUid;report.pet.assetSwitches.push({label,rendererUid:uid,coloredPixels:color});}
  }
  setPetClickThrough(true);report.pet.clickThrough=clickThrough;setPetClickThrough(false);await togglePet('aiko');
  mainWindow.close();report.closeHidesToTray=!mainWindow.isDestroyed()&&!mainWindow.isVisible();showMain();await openRuntimeGui();
  let guiText='';const deadline=Date.now()+45000;
  while(Date.now()<deadline){guiText=await guiWindow.webContents.executeJavaScript('document.body.innerText');if(guiText.length>100&&!/Loading plugins/i.test(guiText)&&/session|settings|provider|会话|设置|模型/i.test(guiText))break;await pause(200);}
  report.dshGui={ready:guiText.length>100&&!/Loading plugins/i.test(guiText)&&/session|settings|provider|会话|设置|模型/i.test(guiText),text:guiText.slice(0,900),...guiDiagnostics};
  const guiWorkspace=JSON.parse(await readFile(path.join(dataDir,'runtime/dsh-home/storages/workspace.json'),'utf8'));
  report.dshGui.defaultWorkspace=guiWorkspace.tables.workspaces[guiWorkspace.global.defaultWorkspaceId]?.path;
  report.dshGui.workspaceIsolated=report.dshGui.defaultWorkspace===path.join(dataDir,'runtime/workspace/deepseek-harness/default-workspace');
  if(!report.dshGui.workspaceIsolated)throw new Error('Official DSH GUI default workspace escaped the app data directory');
  await guiWindow.webContents.capturePage().then(image=>writeFile(reportPath.replace(/\.json$/,'-dsh.png'),image.toPNG()));
  await mainWindow.webContents.capturePage().then(image=>writeFile(reportPath.replace(/\.json$/,'.png'),image.toPNG()));
  if(!report.mainVisible||!report.trayCreated||!report.administrator||report.preload!=='function'||!report.pet.visible||!report.pet.alwaysOnTop||report.pet.cornerAlpha!==0||!report.closeHidesToTray||!report.dshGui.ready||(report.importedPet==='live2d'&&(report.pet.coloredPixels<500||report.pet.initialRendererUid!==report.pet.gpuDiagnostics?.rendererUid)))throw new Error('Native smoke assertion failed: '+JSON.stringify(report));
  await writeFile(reportPath,JSON.stringify(report,null,2));app.quit();
}

if(!app.requestSingleInstanceLock()){app.quit();}else{
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{void app.whenReady().then(shutdown).finally(()=>app.exit());});
  app.on('second-instance',()=>{if(rendererUrl)showMain();});
  app.on('activate',()=>{if(rendererUrl)showMain();});
  app.on('window-all-closed',()=>{});
  app.on('before-quit',event=>{if(!shutdownTask){event.preventDefault();void shutdown().finally(()=>app.exit());}});
  app.whenReady().then(async()=>{app.dock?.setIcon(applicationIcon);await startBackend();await restoreWindowAppearance();setupIpc();Menu.setApplicationMenu(Menu.buildFromTemplate([{label:'沙之书',submenu:[{label:'关于沙之书',role:'about'},{type:'separator'},{label:'设置…',accelerator:'CommandOrControl+,',click:()=>void openSettings().catch(showError)},{type:'separator'},{role:'hide'},{role:'hideOthers'},{role:'unhide'},{type:'separator'},{label:'退出沙之书',role:'quit'}]},{label:'编辑',submenu:[{role:'undo'},{role:'redo'},{type:'separator'},{role:'cut'},{role:'copy'},{role:'paste'},{role:'selectAll'}]}]));app.setAboutPanelOptions({applicationName:'沙之书',applicationVersion:displayProductVersion(app.getVersion()),copyright:'沙之书 · SUNA'});tray=new Tray(trayImage());tray.setToolTip('沙之书');tray.on('click',showMain);refreshTray();createMain();mainWindow.webContents.once('did-finish-load',()=>void smoke().catch(async error=>{if(process.env.SAND_SMOKE_REPORT)await writeFile(process.env.SAND_SMOKE_REPORT,JSON.stringify({failed:true,error:safeError(error)},null,2));await shutdown();app.exit(1);}));}).catch(async error=>{await showError(error);await shutdown();app.exit(1);});
}
