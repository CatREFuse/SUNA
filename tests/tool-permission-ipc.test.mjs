import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {requireApplicationFrame} from '../desktop/management-target.mjs';
const source=await readFile(new URL('../desktop/main.mjs',import.meta.url),'utf8');
function fixture(){
 const handlers=new Map(),calls=[],opened=[],mainFrame={url:'http://127.0.0.1:4260/'},settingsFrame={url:'http://127.0.0.1:4260/?window=management'},mainWindow={isDestroyed:()=>false,webContents:{mainFrame}},settingsWindow={isDestroyed:()=>false,webContents:{mainFrame:settingsFrame}},ipcMain={handle:(name,fn)=>handlers.set(name,fn)};
 const start=source.indexOf("  ipcMain.handle('sandbook:set-channel-administrator'"),end=source.indexOf("  ipcMain.handle('sandbook:browser-command'",start);
 vm.runInNewContext(source.slice(start,end),{ipcMain,mainWindow,settingsWindow,rendererUrl:'http://127.0.0.1:4260/',openRoleSettings:target=>opened.push({kind:'role',target}),openSettings:target=>opened.push({kind:'settings',target}),applicationFrame:event=>{if(!event.trusted)throw new Error('untrusted');return requireApplicationFrame(event,[mainWindow,settingsWindow],'http://127.0.0.1:4260/');},api:(route,body)=>{calls.push({route,body});return {ok:true};}});
 return {handlers,calls,opened,main:{trusted:true,sender:mainWindow.webContents,senderFrame:mainFrame},settings:{trusted:true,sender:settingsWindow.webContents,senderFrame:settingsFrame}};
}
const foreignEvents=main=>[{...main,trusted:false},{...main,senderFrame:{}},{...main,sender:{}},...['pet','gui'].map(role=>{const mainFrame={url:'http://127.0.0.1:4260/?window='+role};return {trusted:true,sender:{mainFrame},senderFrame:mainFrame};})];
test('permission mutation IPC is restricted to the trusted same-origin role main frame',async()=>{
 const {handlers,calls,main,settings}=fixture();
 for(const name of ['set-runtime-permission','set-tool-permission','adopt-screen-policy']){
  const handler=handlers.get('sandbook:'+name);
  for(const role of ['pet','gui']){const frame={url:'http://127.0.0.1:4260/?window='+role};await assert.rejects(handler({trusted:true,sender:{mainFrame:frame},senderFrame:frame},{}));}
  await assert.rejects(handler({...main,senderFrame:{url:'http://127.0.0.1:4260/frame'}},{}));await assert.rejects(handler({...main,trusted:false},{}));await assert.rejects(handler({...main,sender:{}},{}));const old=main.senderFrame.url;main.senderFrame.url='https://foreign.example/';await assert.rejects(handler(main,{}));main.senderFrame.url=old;await handler(main,{tool:'screenshot'});await handler(settings,{tool:'screenshot'});
 }
 assert.deepEqual(calls.map(call=>call.route),['/permissions/runtime','/permissions/runtime','/permissions','/permissions','/permissions/adopt-screen-policy','/permissions/adopt-screen-policy']);
});
test('administrator IPC permits only the trusted app main frame and fixes the privileged RPC method',async()=>{
 const {handlers,calls,main,settings}=fixture(),handler=handlers.get('sandbook:set-channel-administrator'),change={pluginId:'suna-napcat',accountId:'a',characterId:'role',administratorUid:'123',method:'other'};
 for(const denied of foreignEvents(main))await assert.rejects(handler(denied,change));await assert.rejects(handler(main,{...change,pluginId:'../../x'}));assert.equal(calls.length,0);
 await handler(main,change);await handler(settings,change);assert.equal(calls.length,2);
 for(const call of calls){assert.equal(call.route,'/plugins/suna-napcat/ui/rpc');assert.equal(call.body.method,'channels.administrator.save');assert.equal(call.body.params.administratorUid,'123');assert.equal(call.body.params.method,undefined);}
});
test('settings navigation accepts current manager and rejects pets, DSH and subframes',async()=>{
 const f=fixture();
 assert.equal(f.handlers.has('sandbook:set-screen-permission'),false);
 for(const name of ['open-settings','open-role-settings']){
  const handler=f.handlers.get('sandbook:'+name);
  for(const denied of foreignEvents(f.main))await assert.rejects(handler(denied,{}));
 }
 assert.equal(f.calls.length,0);assert.equal(f.opened.length,0);
 const settings={tab:'appearance'},role={characterId:'role',tab:'permissions'};
 await f.handlers.get('sandbook:open-settings')(f.main,settings);await f.handlers.get('sandbook:open-role-settings')(f.main,role);
 assert.deepEqual(f.opened,[{kind:'settings',target:settings},{kind:'role',target:role}]);await f.handlers.get('sandbook:open-settings')(f.settings,settings);assert.equal(f.opened.length,3);
});
