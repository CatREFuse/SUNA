// Preload VM fixtures only; not live Electron acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const preload=await readFile(new URL('../desktop/preload.cjs',import.meta.url),'utf8');
function preloadFixture(){
  const handlers=new Map(),calls=[];let bridge;
  vm.runInNewContext(preload,{process:{platform:'darwin'},require:()=>({contextBridge:{exposeInMainWorld:(_name,value)=>{bridge=value;}},ipcRenderer:{invoke:(...args)=>{calls.push(args);return Promise.resolve();},on:(name,fn)=>handlers.set(name,fn),removeListener:(name,fn)=>{if(handlers.get(name)===fn)handlers.delete(name);}}})});
  return {bridge,handlers,calls,send:target=>handlers.get('sandbook:settings-target')({privateNativeEvent:true},target)};
}

test('preload retains native targets arriving before the sole App listener, without exposing the native event',async()=>{
  const f=preloadFixture(),received=[];f.send({tab:'model'});f.send({tab:'prompts',characterId:'a'});f.send({});
  const stop=f.bridge.onSettingsTarget((...args)=>received.push(args));assert.deepEqual(received,[[{tab:'model'}],[{tab:'prompts',characterId:'a'}],[{}]]);
  assert.equal(f.calls.length,0,'subscription does not issue an extra privileged IPC');stop();assert.equal(f.handlers.has('sandbook:settings-target'),true,'the document-level listener buffers later delivery while App is unmounted');
});

test('a later subscriber receives only future targets and resubscribe never reopens consumed targets',()=>{
  const f=preloadFixture(),app=[],other=[],remounted=[];f.send({tab:'model'});const stopApp=f.bridge.onSettingsTarget(target=>app.push(target));const stopOther=f.bridge.onSettingsTarget(target=>other.push(target));
  assert.deepEqual(app,[{tab:'model'}]);assert.deepEqual(other,[]);f.send({tab:'search'});assert.deepEqual(app,[{tab:'model'},{tab:'search'}]);assert.deepEqual(other,[{tab:'search'}]);
  stopApp();f.send({tab:'runtime'});assert.deepEqual(other,[{tab:'search'},{tab:'runtime'}]);stopOther();f.send({tab:'background'});
  const stop=f.bridge.onSettingsTarget(target=>remounted.push(target));assert.deepEqual(remounted,[{tab:'background'}]);stop();f.bridge.onSettingsTarget(target=>remounted.push(target));assert.deepEqual(remounted,[{tab:'background'}]);
  assert.throws(()=>f.bridge.onSettingsTarget(null),/Expected callback/);
});

test('preload bounds unmounted requests to the latest 64 targets and discards broken callbacks without blocking later listeners',()=>{
  const f=preloadFixture();for(let i=0;i<100;i++)f.send({name:String(i)});
  let failures=0;f.bridge.onSettingsTarget(()=>{failures++;throw new Error('synthetic broken subscriber');});assert.equal(failures,1);
  const first=[];const stop=f.bridge.onSettingsTarget(target=>first.push(target.name));assert.equal(first.length,64);assert.equal(first[0],'36');assert.equal(first.at(-1),'99');
  f.bridge.onSettingsTarget(()=>{throw new Error('another broken subscriber');});f.send({name:'100'});assert.equal(first.at(-1),'100');assert.equal(failures,1);
  stop();const next=[];f.send({name:'101'});f.bridge.onSettingsTarget(target=>next.push(target.name));assert.deepEqual(next,['101']);
});

for(const [channel,subscribe]of [['sandbook:management-target','onManagementTarget'],['sandbook:conversation-target','onConversationTarget']])test('new navigation stream buffers early payloads once without native event disclosure: '+channel,()=>{
 const f=preloadFixture(),received=[];f.handlers.get(channel)({credential:'not exposed'},{requestId:1,conversationId:'real-id'});const stop=f.bridge[subscribe]((...args)=>received.push(args));assert.equal(received.length,1);assert.deepEqual(received[0],[{requestId:1,conversationId:'real-id'}]);stop();const remount=[];f.bridge[subscribe](value=>remount.push(value));assert.equal(remount.length,0);assert.equal(f.calls.length,0);
});
test('new management and conversation bridge methods send only the caller payload',async()=>{
 const f=preloadFixture(),target={section:'channels',accountId:'account-a'};await f.bridge.openManagement(target);await f.bridge.openConversation('conversation-a');assert.deepEqual(f.calls,[['sandbook:open-management',target],['sandbook:open-conversation','conversation-a']]);assert.equal(f.bridge.nativeToken,undefined);
});
