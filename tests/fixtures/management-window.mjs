import {EventEmitter} from 'node:events';
import {createManagementNavigation} from '../../desktop/management-navigation.mjs';
export function managementFixture({readSnapshot,readChannels,onNavigation}={}){
 const windows=[],snapshot={characters:[{id:'a'},{id:'b'}],conversations:[{id:'local-a',channel:'desktop',kind:'direct',participantIds:['a']},{id:'group-a',channel:'onebot',kind:'group',participantIds:['a'],channelTarget:{accountId:'acc-a',platform:'qq'}},{id:'group-b',channel:'onebot',kind:'group',participantIds:['b'],channelTarget:{accountId:'acc-b',platform:'qq'}}]};
 const channels={connections:[{accountId:'acc-a',characterId:'a',platform:'qq'},{accountId:'acc-b',characterId:'b',platform:'qq'}]};
 class Window extends EventEmitter{
  constructor(role){super();this.role=role;this.destroyed=false;this.loading=false;this.loads=[];this.sent=[];this.shows=0;this.focuses=0;this.restores=0;this.minimized=false;this.webContents=new EventEmitter();Object.assign(this.webContents,{id:windows.length+1,mainFrame:{url:'http://127.0.0.1:4260/'},isLoadingMainFrame:()=>this.loading,send:(...args)=>this.sent.push(args)});windows.push(this);}
  isDestroyed(){return this.destroyed} isMinimized(){return this.minimized} restore(){this.restores++;this.minimized=false} show(){this.shows++} focus(){this.focuses++} hide(){this.hidden=true}
  loadURL(url){this.loads.push(url);this.loading=true;this.webContents.emit('did-start-loading');return Promise.resolve()}
  finish({stillLoading=false}={}){this.loading=stillLoading;this.webContents.emit('did-finish-load')}
  stopLoading(){this.loading=false;this.webContents.emit('did-stop-loading')}
  fail(){this.webContents.emit('did-fail-load',{},-1,'fixture','',true)}
  destroy(){this.destroyed=true;this.emit('closed')}
 }
 let main,quitting=false;
 const navigation=createManagementNavigation({rendererUrl:'http://127.0.0.1:4260/?preview=forbidden',createManagementWindow:()=>new Window('management'),getMainWindow:()=>main,showMain(){if(!main||main.isDestroyed()){main=new Window('main');navigation.attachMain(main);void main.loadURL('http://127.0.0.1:4260/');}main.show();main.focus();},readSnapshot:readSnapshot??(()=>Promise.resolve(snapshot)),readChannels:readChannels??(()=>Promise.resolve(channels)),isQuitting:()=>quitting,onNavigation});
 return {navigation,windows,snapshot,channels,getMain:()=>main,setQuitting:value=>{quitting=value},Window};
}
