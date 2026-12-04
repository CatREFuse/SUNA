import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';

const plugin=(id,kind='ttuf')=>({id,name:id,kind,status:'installed',version:'1.0.0',configSchema:{endpoint:{type:'text',default:'initial'},token:{type:'secret'}},config:{endpoint:'initial'},hasSecrets:[]});
async function flush(){for(let i=0;i<8;i++){await Promise.resolve();await nextTick();}}
async function fixture(t,{entries=[plugin('first'),plugin('second')],targetPluginId='first',context}={}){
 const intervals=new Map();let timerId=0;
 const result=await componentFixture(t,'views/PluginsView.vue',{
  state:{characters:[{id:'role-a',name:'Role'}],conversations:[]},active:true,targetPluginId,targetRequest:1,refreshKey:0,
 },{
  request:async(url,body)=>{
   if(url==='/plugins')return {plugins:structuredClone(entries)};
   if(url.endsWith('/ui/rpc')&&body?.method==='context')return structuredClone(context());
   throw new Error(`Unexpected request ${url}`);
  },
  globals:{setInterval:callback=>{const id=++timerId;intervals.set(id,callback);return id;},clearInterval:id=>intervals.delete(id)},
 });
 await flush();
 assert.equal(result.ui.loading.value,false);
 assert.equal(result.ui.loadError.value,'');
 return {...result,poll:async()=>{assert.equal(intervals.size,1);intervals.values().next().value();await flush();}};
}

test('a consumed plugin destination does not override a later manual choice on polling',async t=>{
 const {ui,calls,poll}=await fixture(t);
 assert.equal(ui.opened.value,'first');
 ui.selectPlugin(ui.plugins.value.find(item=>item.id==='second'));
 assert.equal(ui.opened.value,'second');
 await poll();
 assert.equal(ui.opened.value,'second');
 assert.equal(calls.filter(call=>call.url==='/plugins').length,2);
 assert.equal(calls.some(call=>call.body!==undefined),false,'routing and polls do not write plugin configuration');
});

test('a new request for the same plugin ID navigates again, then is consumed once',async t=>{
 const {ui,props,poll}=await fixture(t);
 ui.selectPlugin(ui.plugins.value.find(item=>item.id==='second'));
 props.targetRequest=2;
 await flush();
 assert.equal(props.targetPluginId,'first','the destination ID itself did not change');
 assert.equal(ui.opened.value,'first','a new explicit request remains actionable');
 ui.selectPlugin(ui.plugins.value.find(item=>item.id==='second'));
 await poll();
 assert.equal(ui.opened.value,'second','the new request is not replayed by subsequent reads');
});

test('refreshKey rereads the selected channel context while retaining unsaved account configuration',async t=>{
 const channel=plugin('qq-channel','channel');
 let account={accountId:'account-one',characterId:'role-a',status:'connected',config:{endpoint:'saved-before'},configuredSecrets:['token'],administratorStatus:{supported:false}};
 const {ui,props,calls}=await fixture(t,{entries:[channel],targetPluginId:channel.id,context:()=>({accounts:[account],plugin:{}})});
 await ui.configureChannel('account-one');
 assert.equal(ui.editing.value,true);
 ui.channelDraft.value.endpoint='unsaved-local';
 ui.channelDraft.value.token='unsaved-fixture-token';
 const readCount=calls.filter(call=>call.body?.method==='context').length;
 account={...account,status:'disconnected',config:{endpoint:'saved-elsewhere'}};
 props.refreshKey++;
 await flush();
 assert.equal(calls.filter(call=>call.body?.method==='context').length,readCount+1);
 assert.equal(ui.channelAccounts.value[0].status,'disconnected');
 assert.equal(ui.channelAccounts.value[0].config.endpoint,'saved-elsewhere');
 assert.equal(ui.channelDraft.value.endpoint,'unsaved-local');
 assert.equal(ui.channelDraft.value.token,'unsaved-fixture-token');
 assert.equal(ui.accountId.value,'account-one');
 assert.equal(ui.editing.value,true);
 assert.equal(ui.opened.value,channel.id);
 assert.equal(calls.filter(call=>call.body).every(call=>call.body.method==='context'),true,'refresh never submits a draft');
});
