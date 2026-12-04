// Actual desktop factory/IPC code with injected windows; not a live Electron test.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {EventEmitter} from 'node:events';
import {setWindowVisible} from '../desktop/window-visibility.mjs';
import {createManagementNavigation} from '../desktop/management-navigation.mjs';
import {createClipboardTextHandler} from '../desktop/clipboard-text.mjs';
import {createCredentialSubmissionHandler} from '../desktop/credential-submission.mjs';
import {createDshPluginManagementHandler} from '../desktop/dsh-plugin-management.mjs';
import {requireApplicationFrame} from '../desktop/management-target.mjs';
const source=await readFile(new URL('../desktop/main.mjs',import.meta.url),'utf8');
function fixture(){
 const windows=[],secureCalls=[],nativeCalls=[],appearanceCalls=[],handlers=new Map(),apiCalls=[],nativeWindows=new Set();
 class Window extends EventEmitter{
  constructor(options){super();this.options=options;this.id=windows.length+10;this.visible=false;this.destroyed=false;this.loading=false;this.loads=[];this.sent=[];this.webContents=new EventEmitter();Object.assign(this.webContents,{id:windows.length+1,mainFrame:{url:'http://127.0.0.1:4260/'},isLoadingMainFrame:()=>this.loading,isDestroyed:()=>this.destroyed,send:(...args)=>this.sent.push(args)});windows.push(this);}
  isDestroyed(){return this.destroyed}isMinimized(){return false}show(){this.visible=true}focus(){}hide(){this.visible=false}isVisible(){return this.visible}destroy(){this.destroyed=true;Object.defineProperty(this,'webContents',{get(){throw Error('Object has been destroyed')}});this.emit('closed')}
  loadURL(url){this.loads.push(url);this.loading=true;this.webContents.mainFrame.url=url;this.webContents.emit('did-start-loading');return Promise.resolve()}
  finish(){this.loading=false;this.webContents.emit('did-finish-load');this.emit('ready-to-show')}
 }
 const snapshot={characters:[{id:'a'}],conversations:[{id:'local-a',channel:'desktop',kind:'direct',participantIds:['a']}]};
 const context=vm.createContext({createManagementNavigation,setWindowVisible,requireApplicationFrame,createClipboardTextHandler,createCredentialSubmissionHandler,createDshPluginManagementHandler,installImagePreview(){},screen:{},clipboard:{},BrowserWindow:Window,URL,process:{platform:'darwin',env:{}},packaged:true,path:{resolve:value=>value},quitting:false,mainWindow:undefined,managementNavigation:undefined,nativeWindows,rendererUrl:'http://127.0.0.1:4260/',applicationIcon:'icon',preload:'preload.cjs',api:async(route,body)=>{apiCalls.push({route,body});return route==='/snapshot'?snapshot:route==='/channels'?{connections:[]}:{ok:true};},showError(){},windowAppearance:{windowOptions:()=>({vibrancy:'sidebar'}),apply:window=>appearanceCalls.push(window.id),set:()=>({ok:true}),status:()=>({ok:true})},conversationBrowser:{attachWindow(){},command(){}},installNativeWindowControls:(window,options)=>{nativeCalls.push({windowId:window.id,options});return{};},secure:(window,origin,options)=>{secureCalls.push({windowId:window.id,origin,options});const contentsId=window.webContents.id;nativeWindows.add(contentsId);window.on('closed',()=>nativeWindows.delete(contentsId));},setTimeout:()=>({unref(){}}),clearTimeout(){},ipcMain:{handle:(name,fn)=>handlers.set(name,fn)}});
 const trust=source.slice(source.indexOf('function trusted('),source.indexOf('function secure('));
 const navigation=source.slice(source.indexOf('function showMain()'),source.indexOf('async function togglePet('));
 const ipc=source.slice(source.indexOf('function setupIpc()'),source.indexOf('async function shutdown()'));
 vm.runInContext(trust+'\n'+navigation+'\n'+ipc+'\nglobalThis.native={openManagement,openSettings,openRoleSettings,openConversation,showMain,setupIpc};',context);
 // Wiring registers unrelated closures without invoking them.
 Object.assign(context,{togglePet(){},setPetClickThrough(){},openRuntimeGui(){}});context.native.setupIpc();
 return {context,windows,handlers,secureCalls,nativeCalls,appearanceCalls,apiCalls,nativeWindows,Window};
}
const event=window=>({sender:window.webContents,senderFrame:window.webContents.mainFrame});
test('actual manager factory is independent, sandboxed, securely registered and hides close without dropping drafts',async()=>{
 const f=fixture();await f.context.native.openManagement({section:'plugins'});const manager=f.windows[0];manager.finish();assert.equal(manager.options.title,'沙之书 · 管理');assert.equal(manager.options.modal,false);assert.equal(manager.options.parent,undefined);assert.equal(manager.options.webPreferences.sandbox,true);assert.equal(manager.options.webPreferences.contextIsolation,true);assert.equal(manager.options.webPreferences.nodeIntegration,false);assert.equal(manager.options.webPreferences.webSecurity,true);assert.equal(f.secureCalls[0].options.native,true);assert(f.appearanceCalls.includes(manager.id));assert.equal(f.nativeCalls[0].options.scale,1);manager.draft='pending role fields';let prevented=false;manager.emit('close',{preventDefault(){prevented=true}});assert.equal(prevented,true);assert.equal(manager.visible,false);assert.deepEqual(manager.sent.at(-1),['sandbook:window-visibility',false]);assert.equal(manager.isDestroyed(),false);await f.context.native.openSettings({tab:'model'});assert.equal(f.windows.length,1);assert.equal(manager.draft,'pending role fields');assert.equal(manager.loads.length,1);assert.equal(manager.visible,true);
});
test('actual IPC handlers admit main and manager but deny pet, foreign and plugin subframes',async()=>{
 const f=fixture();f.context.native.showMain();const main=f.windows[0];main.finish();await f.handlers.get('sandbook:open-management')(event(main),{section:'settings'});const manager=f.windows[1];manager.finish();await f.handlers.get('sandbook:open-conversation')(event(manager),'local-a');assert.equal(main.loads.length,1);assert.equal(main.sent.filter(([channel])=>channel==='sandbook:conversation-target').at(-1)[1].conversationId,'local-a');
 const pet=new f.Window({title:'pet'});f.nativeWindows.add(pet.webContents.id);for(const name of ['sandbook:open-management','sandbook:open-conversation','sandbook:get-window-appearance','sandbook:set-runtime-native-tools','sandbook:set-tool-permission'])await assert.rejects(f.handlers.get(name)(event(pet),{}));
 const plugin={...event(manager),senderFrame:{url:'http://127.0.0.1:4260/plugins/frame'}};await assert.rejects(f.handlers.get('sandbook:open-management')(plugin,{section:'plugins'}));manager.webContents.mainFrame.url='https://evil.invalid/';await assert.rejects(f.handlers.get('sandbook:open-management')(event(manager),{section:'plugins'}));const contentsId=manager.webContents.id;manager.destroy();assert.equal(f.nativeWindows.has(contentsId),false);
});
test('management top frame retains current native configuration routes and old open settings/permissions route to manager',async()=>{
 const f=fixture();await f.context.native.openSettings({tab:'prompts',characterId:'a',scope:'tool',name:'send_message'});const manager=f.windows[0];manager.finish();assert.equal(manager.sent.filter(([channel])=>channel==='sandbook:management-target').at(-1)[1].section,'settings');assert.equal(manager.sent.filter(([channel])=>channel==='sandbook:management-target').at(-1)[1].settingsTarget.characterId,'a');await f.handlers.get('sandbook:set-tool-permission')(event(manager),{characterId:'a',tool:'native:bash'});assert.equal(f.apiCalls.at(-1).route,'/permissions');await f.handlers.get('sandbook:open-role-settings')(event(manager),{characterId:'a',tab:'permissions'});assert.equal(manager.sent.filter(([channel])=>channel==='sandbook:management-target').at(-1)[1].section,'characters');assert.equal(manager.loads.length,1);
});
