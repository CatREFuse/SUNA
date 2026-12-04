import test from 'node:test';
import assert from 'node:assert/strict';
import {componentFixture,settle} from './vue-setup-fixture.mjs';

const plugin=(patch={})=>({id:'fixture-plugin',name:'Fixture',version:'0.1.0',description:'local test',kind:'ttuf',status:'stopped',configSchema:{token:{label:'密钥',type:'secret',required:true},count:{label:'数量',type:'number',default:0},enabled:{label:'启用',type:'boolean',default:false},target:{label:'渠道会话',type:'channel-conversation'},person:{label:'角色',type:'character'},mode:{label:'模式',type:'select',options:[{label:'关闭',value:false},{label:'两次',value:2}]}},config:{count:3,enabled:true,mode:false},hasSecrets:['token'],...patch});
const props=()=>({state:{characters:[{id:'a',name:'A'}],conversations:[{id:'desktop-1',title:'同名',channel:'desktop'},{id:'qq-1',title:'同名',channel:'onebot'}]},active:false});
async function mounted(t,options={}){const fixture=await componentFixture(t,'views/PluginsView.vue',props(),options);const loading=fixture.ui.load();await settle(fixture.calls[0],{plugins:[plugin(),plugin({id:'channel',kind:'channel',status:'installed'})]});assert.equal(await loading,true);return fixture}

test('plugin configuration respects schema value types and only exposes real binding choices',async t=>{
  const {ui}=await mounted(t);const item=ui.plugins.value[0];ui.selectPlugin(item);
  assert.equal(ui.drafts.value[item.id].token,'');assert.equal(ui.drafts.value[item.id].enabled,true);
  ui.drafts.value[item.id].count='0';ui.drafts.value[item.id].enabled=false;ui.drafts.value[item.id].mode=2;
  const payload=ui.configPayload(item);assert.equal(payload.count,0);assert.equal(payload.enabled,false);assert.equal(payload.mode,2);assert.equal(Object.hasOwn(payload,'token'),false);
  ui.selectPlugin(item);assert.equal(ui.drafts.value[item.id].count,'0','selecting a plugin preserves unsaved edits');
  item.hasSecrets=[];assert.throws(()=>ui.configPayload(item),/请填写密钥/);
});

test('plugin save freezes its target, preserves newer edits and never copies a stored secret into the form',async t=>{
  const {ui,calls}=await mounted(t);const item=ui.plugins.value[0];ui.selectPlugin(item);
  ui.drafts.value[item.id].token='local-fixture-secret';ui.drafts.value[item.id].count='7';
  const saving=ui.saveConfig(item);assert.equal(calls[1].url,'/plugins/fixture-plugin/config');assert.equal(calls[1].method,'PATCH');assert.equal(calls[1].body.config.count,7);assert.equal(calls[1].body.config.token,'local-fixture-secret');
  ui.drafts.value[item.id].count='9';ui.opened.value='';await settle(calls[1],{});await new Promise(setImmediate);
  await settle(calls[2],{plugins:[plugin({config:{count:7,enabled:true,mode:false}})]});assert.equal(await saving,true);
  assert.equal(ui.drafts.value[item.id].count,'9');assert.equal(ui.drafts.value[item.id].token,'');assert.equal(ui.opened.value,item.id);
  ui.drafts.value[item.id].token='next-fixture-secret';const failing=ui.saveConfig(ui.plugins.value[0]);calls[3].reject(new Error('Rejected next-fixture-secret'));
  assert.equal(await failing,false);assert.equal(ui.drafts.value[item.id].token,'next-fixture-secret');assert.equal(ui.drafts.value[item.id].count,'9');assert.equal(ui.errors.value[item.id].includes('next-fixture-secret'),false);
});

test('plugin commands use returned status and unknown, empty and failed loads remain distinct',async t=>{
  const {ui,calls}=await mounted(t);const item=ui.plugins.value[0];
  const starting=ui.command(item,'start');assert.equal(calls[1].url,'/plugins/fixture-plugin/start');assert.equal(ui.plugins.value[0].status,'stopped');await settle(calls[1],{});await new Promise(setImmediate);
  await settle(calls[2],{plugins:[plugin({status:'running'})]});assert.equal(await starting,true);assert.equal(ui.plugins.value[0].status,'running');
  const stopping=ui.command(ui.plugins.value[0],'stop');calls[3].reject(new Error('Stop failed'));assert.equal(await stopping,false);assert.equal(ui.plugins.value[0].status,'running');assert.match(ui.errors.value[item.id],/Stop failed/);
  assert.equal(await ui.command(plugin({status:'unexpected'}),'start'),false);assert.equal(calls.length,4);
  const failed=ui.load();calls[4].reject(new Error('Read failed'));assert.equal(await failed,false);assert.equal(ui.isEmpty.value,false);assert.equal(ui.plugins.value.length,1);
  const empty=ui.load();await settle(calls[5],{plugins:[]});await empty;assert.equal(ui.isEmpty.value,true);assert.equal(ui.loadError.value,'');
});

test('plugin import failures keep the installed list and reset the file control for retry',async t=>{
  const uploads=[];const {ui}=await mounted(t,{upload:async(path,file)=>{uploads.push({path,file});throw new Error('Invalid ZIP')}});
  const input={files:[{name:'invalid.zip'}],value:'invalid.zip'};await ui.install({target:input});
  assert.equal(uploads[0].path,'/plugins/import');assert.equal(input.value,'');assert.equal(ui.plugins.value.length,2);assert.equal(ui.importBusy.value,false);assert.match(ui.importError.value,/Invalid ZIP/);
});


test('schema fields retain binding options and preserve unavailable saved selections',async t=>{
 const item=plugin();const {ui}=await componentFixture(t,'components/PluginConfigFields.vue',{state:props().state,schema:item.configSchema,modelValue:{target:'qq-1'},hasSecrets:['token']});
 assert.deepEqual(JSON.parse(JSON.stringify(ui.options('target',item.configSchema.target))),[{value:'',label:'未选择'},{value:'qq-1',label:'同名'}]);
 assert.deepEqual(JSON.parse(JSON.stringify(ui.options('person',item.configSchema.person))),[{value:'',label:'未选择'},{value:'a',label:'A'}]);
});

test('channel editor keeps its draft when reopening the selected plugin or trying to switch',async t=>{
 const {ui}=await mounted(t);const channel=ui.plugins.value[1];channel.ui={entry:'ui.html'};ui.selectPlugin(channel);ui.editing.value=true;ui.channelDraft.value={webuiUrl:'http://127.0.0.1:6099'};
 ui.selectPlugin(channel);assert.equal(ui.editing.value,true);assert.equal(ui.channelDraft.value.webuiUrl,'http://127.0.0.1:6099');
 ui.selectPlugin(ui.plugins.value[0]);assert.equal(ui.opened.value,channel.id);assert.equal(ui.editing.value,true);
 await ui.configureChannel('another-account');assert.equal(ui.channelDraft.value.webuiUrl,'http://127.0.0.1:6099');
 ui.mobileDetail.value=false;ui.selectPlugin(channel);assert.equal(ui.mobileDetail.value,true);assert.equal(ui.editing.value,true);
});
