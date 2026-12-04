import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {requireApplicationFrame} from '../desktop/management-target.mjs';
import {runtimeNativeToolsInput} from '../desktop/runtime-native-tools-input.mjs';
const change=()=>({expectedVersion:0,targetId:'fixture-target',generation:'connection_1',catalogRevision:'catalog_1',changes:[{id:'native:read',enabled:true}]});
test('native tool IPC payload validates exact bounded data without invoking getters or accepting prototypes',()=>{
 assert.deepEqual(runtimeNativeToolsInput(change()),change());assert.deepEqual(runtimeNativeToolsInput({...change(),generation:null,catalogRevision:null}),{...change(),generation:null,catalogRevision:null});
 const bad=[null,[],{},Object.assign(Object.create({inherited:'secret'}),change()),{...change(),token:'secret'},JSON.parse(JSON.stringify(change()).replace('"expectedVersion":0','"__proto__":{},"expectedVersion":0')),{...change(),expectedVersion:-1},{...change(),expectedVersion:1.5},{...change(),expectedVersion:Number.MAX_SAFE_INTEGER+1},{...change(),targetId:'https://example.invalid'},{...change(),generation:1},{...change(),catalogRevision:''},{...change(),changes:[]},{...change(),changes:Array.from({length:513},(_,id)=>({id:'native:t'+id,enabled:true}))},{...change(),changes:[{id:'native:read',enabled:'true'}]},{...change(),changes:[{id:'send_message',enabled:true}]},{...change(),changes:[{id:'native:',enabled:true}]},{...change(),changes:[{id:'native:read',enabled:true,secret:'no'}]},{...change(),changes:[{id:'native:read',enabled:true},{id:'native:read',enabled:false}]},{...change(),changes:[{id:'native:a',enabled:true},,]}];
 const symbol={...change(),[Symbol('hidden')]:'secret'};bad.push(symbol);const access=change();Object.defineProperty(access,'expectedVersion',{get(){throw new Error('GETTER_EXECUTED');},enumerable:true});bad.push(access);
 const array=change();Object.defineProperty(array.changes,'0',{get(){throw new Error('GETTER_EXECUTED');}});bad.push(array);
 const subclass=change();Object.setPrototypeOf(subclass.changes,{});bad.push(subclass);
 const huge={...change(),changes:Array.from({length:512},(_,index)=>({id:'native:'+String(index).padEnd(199,'x'),enabled:true}))};bad.push(huge);
 for(const input of bad)assert.throws(()=>runtimeNativeToolsInput(input),/原生工具配置格式无效/);
 const source=change(),copy=runtimeNativeToolsInput(source);source.changes[0].enabled=false;assert.equal(copy.changes[0].enabled,true);
});
test('native tools mutation is trusted app mainFrame only and forwards only fixed route and validated shape',async()=>{
 const source=await readFile(new URL('../desktop/main.mjs',import.meta.url),'utf8'),handlers=new Map(),calls=[],frame={url:'http://127.0.0.1:4260/'},mainWindow={isDestroyed:()=>false,webContents:{mainFrame:frame}},settingsFrame={url:'http://127.0.0.1:4260/?window=management'},settingsWindow={isDestroyed:()=>false,webContents:{mainFrame:settingsFrame}},other={mainFrame:{}};
 const start=source.indexOf("  ipcMain.handle('sandbook:set-runtime-native-tools'"),end=source.indexOf("  for(const [method,operation] of [['set-window-appearance'",start);
 let backendError;vm.runInNewContext(source.slice(start,end),{ipcMain:{handle:(key,fn)=>handlers.set(key,fn)},mainWindow,settingsWindow,runtimeNativeToolsInput,applicationFrame:event=>{if(!event.trusted)throw new Error('untrusted');return requireApplicationFrame(event,[mainWindow,settingsWindow],'http://127.0.0.1:4260/');},api:async(route,body)=>{calls.push({route,body});if(backendError)throw backendError;return {status:'disconnected',version:1,targetId:'fixture-target',generation:null,catalogRevision:null,tools:[]};}});
 const handler=handlers.get('sandbook:set-runtime-native-tools'),event={trusted:true,sender:mainWindow.webContents,senderFrame:frame};
 for(const denied of [{...event,trusted:false},{...event,senderFrame:{}},{trusted:true,sender:other,senderFrame:other.mainFrame},{trusted:true,sender:{},senderFrame:frame},...['pet','dsh'].map(role=>{const mainFrame={role};return {trusted:true,sender:{mainFrame},senderFrame:mainFrame};})])await assert.rejects(handler(denied,change()));assert.equal(calls.length,0);
 await assert.rejects(handler(event,{...change(),authorization:'secret'}));assert.equal(calls.length,0);
 const result=await handler(event,change());assert.equal(result.status,'disconnected');assert.equal(calls[0].route,'/runtime/native-tools');assert.deepEqual(calls[0].body,change());
 await handler({trusted:true,sender:settingsWindow.webContents,senderFrame:settingsFrame},change());assert.equal(calls.length,2);
 backendError=new Error('REQUEST_NOT_IMPLEMENTED');await assert.rejects(handler(event,change()),/REQUEST_NOT_IMPLEMENTED/,'backend failures must never be turned into success');
});
test('preload exposes only the fixed native-tools IPC method and no authentication data',async()=>{
 let exposed;const calls=[],source=await readFile(new URL('../desktop/preload.cjs',import.meta.url),'utf8');vm.runInNewContext(source,{process:{platform:'darwin'},require:()=>({contextBridge:{exposeInMainWorld:(_name,value)=>{exposed=value;}},ipcRenderer:{invoke:(...args)=>{calls.push(args);return Promise.reject(new Error('endpoint pending'));}}})});
 await assert.rejects(exposed.setRuntimeNativeTools(change()),/endpoint pending/);assert.equal(calls[0][0],'sandbook:set-runtime-native-tools');assert.deepEqual(calls[0][1],change());const {submitCredentials,...otherMethods}=exposed;assert.equal(typeof submitCredentials,'function');assert.equal(Object.keys(otherMethods).some(key=>/token|credential|authorization/i.test(key)),false);
});
