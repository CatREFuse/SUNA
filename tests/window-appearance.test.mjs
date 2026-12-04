import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {createWindowAppearance,validateWindowAppearance} from '../desktop/window-appearance.mjs';
import {requireApplicationFrame} from '../desktop/management-target.mjs';
function fixture(platform='darwin'){
 const theme=new EventEmitter();theme.prefersReducedTransparency=false;const calls=[],sent=[];
 const window=id=>({id,isDestroyed:()=>false,setVibrancy:value=>calls.push({id,value}),setOpacity:()=>{throw new Error('must never fade window content');},webContents:{send:(channel,value)=>sent.push({id,channel,value})}}),main=window('main'),settings=window('settings');
 const controller=createWindowAppearance({platform,nativeTheme:theme,windows:()=>[main,settings]});return {theme,calls,sent,main,settings,controller};
}
test('native appearance affects only supplied host windows and never window opacity',()=>{
 const f=fixture();assert.deepEqual(f.controller.windowOptions(),{vibrancy:'sidebar',visualEffectState:'active'});
 const off=f.controller.set({transparency:100,blur:'off'});assert.equal(off.effectiveBlur,'off');assert.deepEqual(f.calls,[{id:'main',value:null},{id:'settings',value:null}]);assert.deepEqual(f.controller.windowOptions(),{});
 f.controller.set({transparency:0,blur:'system'});assert.deepEqual(f.calls.slice(-2),[{id:'main',value:'sidebar'},{id:'settings',value:'sidebar'}]);assert.equal(f.sent.at(-1).value.transparency,0);f.controller.close();
});
test('OS reduced transparency disables material without overwriting saved user preference',()=>{
 const f=fixture();f.controller.set({transparency:70,blur:'system'});f.theme.prefersReducedTransparency=true;f.theme.emit('updated');
 assert.deepEqual(f.controller.status(),{transparency:70,blur:'system',effectiveBlur:'off',reducedTransparency:true,nativeBlurSupported:true});assert.deepEqual(f.calls.slice(-2),[{id:'main',value:null},{id:'settings',value:null}]);
 f.theme.prefersReducedTransparency=false;f.theme.emit('updated');assert.equal(f.controller.status().effectiveBlur,'system');f.controller.close();assert.equal(f.theme.listenerCount('updated'),0);
 const unsupported=fixture('linux');unsupported.controller.set({transparency:70,blur:'system'});assert.equal(unsupported.controller.status().nativeBlurSupported,false);assert.equal(unsupported.controller.status().effectiveBlur,'off');assert.deepEqual(unsupported.calls,[]);unsupported.controller.close();
});
test('native appearance validates full public shape and rejects subframes/foreign windows',async()=>{
 const source=await readFile(new URL('../desktop/main.mjs',import.meta.url),'utf8'),handlers=new Map(),f=fixture(),mainFrame={url:'http://127.0.0.1:4260/'},settingsFrame={url:'http://127.0.0.1:4260/?window=management'};f.main.webContents.mainFrame=mainFrame;f.settings.webContents.mainFrame=settingsFrame;
 const start=source.indexOf("  for(const [method,operation] of [['set-window-appearance'"),end=source.indexOf("  ipcMain.handle('sandbook:create-managed-channel'",start);
 vm.runInNewContext(source.slice(start,end),{ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},windowAppearance:f.controller,mainWindow:f.main,settingsWindow:f.settings,applicationFrame:event=>{if(!event.trusted)throw new Error('untrusted');return requireApplicationFrame(event,[f.main,f.settings],'http://127.0.0.1:4260/');}});
 const event={trusted:true,sender:f.main.webContents,senderFrame:mainFrame},set=handlers.get('sandbook:set-window-appearance'),get=handlers.get('sandbook:get-window-appearance');
 for(const denied of [{...event,trusted:false},{...event,senderFrame:{}},{...event,sender:{mainFrame}},...['pet','dsh'].map(role=>{const mainFrame={role};return {trusted:true,sender:{mainFrame},senderFrame:mainFrame};})]){await assert.rejects(set(denied,{transparency:50,blur:'off'}));await assert.rejects(get(denied));}assert.equal(f.calls.length,0);
 for(const value of [null,{},[],{transparency:50},{transparency:50,blur:'system',radius:20},{transparency:101,blur:'off'},{transparency:5.5,blur:'off'}])assert.throws(()=>validateWindowAppearance(value));
 await set(event,{transparency:65,blur:'off'});assert.equal((await get(event)).transparency,65);assert.equal(f.calls.length,2);await set({trusted:true,sender:f.settings.webContents,senderFrame:settingsFrame},{transparency:40,blur:'system'});assert.equal(f.calls.length,4);f.controller.close();
});

test('native startup reads persisted appearance before a renderer exists and new windows inherit it',async()=>{
 const source=await readFile(new URL('../desktop/main.mjs',import.meta.url),'utf8'),f=fixture(),routes=[];
 const start=source.indexOf('async function restoreWindowAppearance()'),end=source.indexOf('function trusted(event)',start);
 const context=vm.createContext({windowAppearance:f.controller,api:async route=>{routes.push(route);return {appearance:{transparency:82,blur:'off'}};}});vm.runInContext(source.slice(start,end),context);
 await context.restoreWindowAppearance();assert.deepEqual(routes,['/settings']);assert.equal(f.controller.status().transparency,82);assert.deepEqual(f.controller.windowOptions(),{});assert.deepEqual(f.calls,[{id:'main',value:null},{id:'settings',value:null}]);f.controller.close();
});

test('preload appearance event listener exposes only state and can be unsubscribed',async()=>{
 const source=await readFile(new URL('../desktop/preload.cjs',import.meta.url),'utf8'),events=new Map(),invocations=[];let api;
 vm.runInNewContext(source,{process:{platform:'darwin'},require:()=>({contextBridge:{exposeInMainWorld:(_name,value)=>{api=value;}},ipcRenderer:{invoke:(...args)=>{invocations.push(args);return Promise.resolve();},on:(name,callback)=>events.set(name,callback),removeListener:(name,callback)=>{if(events.get(name)===callback)events.delete(name);}}})});
 await api.setWindowAppearance({transparency:30,blur:'off'});await api.getWindowAppearance();assert.equal(invocations[0][0],'sandbook:set-window-appearance');assert.equal(invocations[1][0],'sandbook:get-window-appearance');
 const visibility=[],stop=api.onWindowVisibility((...args)=>visibility.push(args)),publish=events.get('sandbook:window-visibility');
 publish({privateNativeEvent:true},false);publish({privateNativeEvent:true},{visible:true});publish({privateNativeEvent:true},true);
 assert.deepEqual(visibility,[[false],[true]]);stop();publish({},false);assert.equal(visibility.length,2);assert.equal(invocations.length,2);
 let received;const remove=api.onWindowAppearance(value=>{received=value;});events.get('sandbook:window-appearance')({secret:'not exposed'},{reducedTransparency:true});assert.deepEqual(received,{reducedTransparency:true});remove();assert.deepEqual([...events.keys()],['sandbook:settings-target','sandbook:management-target','sandbook:conversation-target','sandbook:window-visibility']);
});
