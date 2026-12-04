import test from 'node:test';
import assert from 'node:assert/strict';
import {createPluginUIService} from '../src/plugins/ui-service.mjs';

test('managed login polling never starts a stopped instance or connects the application',async()=>{
 const calls=[],manifest={id:'suna-napcat',kind:'channel',platform:'qq',configSchema:{}},account={accountId:'fixture',characterId:'role',pluginId:'suna-napcat'};
 const service=createPluginUIService({channelHost:{plugins:new Map([['suna-napcat',{manifest}]]),pollLogin:async()=>{calls.push('poll');throw Error('CHANNEL_QR_UNSUPPORTED');},getLoginQr:async(_key,options)=>{calls.push(options.refresh?'refresh':'status');return {online:true,status:'confirmed',selfId:'12345'};}},pluginHost:{plugins:new Map()},channelRouter:{list:()=>({connections:[account]}),connect:async()=>calls.push('connect')},managedNapcat:{list:()=>[{id:'instance',accountId:'fixture',status:'stopped'}],start:async()=>calls.push('start')},book:{}});
 const result=await service.rpc('suna-napcat',{method:'channels.poll',params:{accountId:'fixture'}});assert.equal(result.online,true);assert.deepEqual(calls,['poll','status']);
 calls.length=0;await service.rpc('suna-napcat',{method:'channels.qr',params:{accountId:'fixture'}});assert.deepEqual(calls,['start','refresh']);
 calls.length=0;await service.rpc('suna-napcat',{method:'channels.connect',params:{accountId:'fixture'}});assert.deepEqual(calls,['start','connect']);
});
