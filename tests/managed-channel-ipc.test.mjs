import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {requireApplicationFrame} from '../desktop/management-target.mjs';
import {componentFixture} from './vue-setup-fixture.mjs';

test('managed process creation IPC only permits trusted host main frames with fixed NapCat operation',async()=>{
 const source=await readFile(new URL('../desktop/main.mjs',import.meta.url),'utf8'),handlers=new Map(),calls=[];
 const mainFrame={url:'http://127.0.0.1:4260/'},settingsFrame={url:'http://127.0.0.1:4260/?window=management'},mainWindow={isDestroyed:()=>false,webContents:{mainFrame}},settingsWindow={isDestroyed:()=>false,webContents:{mainFrame:settingsFrame}};
 const start=source.indexOf("  ipcMain.handle('sandbook:create-managed-channel'"),end=source.indexOf("  ipcMain.handle('sandbook:set-channel-administrator'",start);
 vm.runInNewContext(source.slice(start,end),{ipcMain:{handle:(key,fn)=>handlers.set(key,fn)},mainWindow,settingsWindow,applicationFrame:event=>{if(!event.trusted)throw new Error('untrusted');return requireApplicationFrame(event,[mainWindow,settingsWindow],'http://127.0.0.1:4260/');},api:(route,body)=>{calls.push({route,body});return {ok:true};}});
 const handler=handlers.get('sandbook:create-managed-channel'),event={trusted:true,sender:mainWindow.webContents,senderFrame:mainFrame},change={pluginId:'suna-napcat',characterId:'aiko',requestId:'request-123',method:'shell',command:'arbitrary',webuiToken:'spoofed'};
 for(const denied of [{...event,trusted:false},{...event,senderFrame:{}},{...event,sender:{mainFrame}},...['pet','dsh'].map(role=>{const mainFrame={role};return {trusted:true,sender:{mainFrame},senderFrame:mainFrame};})])await assert.rejects(handler(denied,change));
 await assert.rejects(handler(event,{...change,pluginId:'suna-other'}));await assert.rejects(handler(event,{...change,requestId:'../bad'}));assert.equal(calls.length,0);
 await handler(event,change);assert.equal(calls[0].route,'/plugins/suna-napcat/ui/rpc');assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body)),{method:'channels.managed.create',params:{characterId:'aiko',requestId:'request-123'}});await handler({trusted:true,sender:settingsWindow.webContents,senderFrame:settingsFrame},change);assert.equal(calls.length,2);
});

test('plugin iframe can request only host-owned native create, with browser-only mode rejected',async t=>{
 const nativeCalls=[],posts=[],fixture=await componentFixture(t,'components/PluginFrame.vue',{pluginId:'suna-napcat',version:'1.0.0'},{window:{sandbook:{createManagedChannel:async value=>{nativeCalls.push(value);return {accountId:'new-account',login:{status:'wait'}}}}},globals:{crypto:{randomUUID:()=> 'frame-token'},setTimeout,clearTimeout,MutationObserver:class {observe(){}disconnect(){}}}});
 const contentWindow={postMessage:data=>posts.push(data)};fixture.ui.frame.value={contentWindow};
 const event={source:fixture.ui.frame.value.contentWindow,origin:'null',data:{protocol:'suna-ui-v1',token:'frame-token',id:1,method:'channels.managed.create',params:{pluginId:'forged',characterId:'aiko',requestId:'request-123',command:'forged'}}};
 await fixture.ui.receive({...event,origin:'https://evil.invalid'});assert.equal(nativeCalls.length,0);
 await fixture.ui.receive(event);assert.deepEqual(JSON.parse(JSON.stringify(nativeCalls)),[{pluginId:'suna-napcat',characterId:'aiko',requestId:'request-123'}]);assert.equal(fixture.calls.length,0);assert.equal(posts[0].result.accountId,'new-account');
 const web=await componentFixture(t,'components/PluginFrame.vue',{pluginId:'suna-napcat',version:'1.0.0'},{window:{sandbook:undefined},globals:{crypto:{randomUUID:()=> 'frame-token'},setTimeout,clearTimeout,MutationObserver:class {observe(){}disconnect(){}}}});web.ui.frame.value={contentWindow};await web.ui.receive({...event,source:web.ui.frame.value.contentWindow});assert.equal(web.calls.length,0);assert.equal(posts.at(-1).error,'请在桌面应用中创建账号');
});
