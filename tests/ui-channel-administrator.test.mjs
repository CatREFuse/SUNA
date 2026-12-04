import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const plain=value=>JSON.parse(JSON.stringify(value));
const protocol={version:1,field:'administratorUid',scope:'character-account',managedBy:'host'};
const plugin=()=>({id:'generic-channel',name:'Generic channel',version:'1.0.0',kind:'channel',status:'installed',configSchema:{endpoint:{type:'string'},token:{type:'secret'},administratorUid:{type:'string'},administratorUids:{type:'textarea'}},config:{}});
const context=(patch={})=>({plugin:{administratorProtocol:protocol},accounts:[{accountId:'account-a',characterId:'a',administratorStatus:{supported:true},administratorUid:'old-admin',config:{endpoint:'http://fixture.invalid',administratorUid:'untrusted-config-admin',administratorUids:'untrusted-list'},configuredSecrets:['token']}],...patch});
async function fixture(t,{native=true,accountKey='account-a',snapshot=context()}={}){
 const writes=[];const f=await componentFixture(t,'views/PluginsView.vue',{state:{characters:[{id:'a',name:'甲'},{id:'b',name:'乙'}],conversations:[]},active:false},{window:{sandbook:native?{setChannelAdministrator:body=>new Promise((resolve,reject)=>writes.push({body,resolve,reject}))}:undefined}});
 const loading=f.ui.load();await settle(f.calls[0],{plugins:[plugin()]});await loading;await settle(f.calls[1],snapshot);
 const configuring=f.ui.configureChannel(accountKey);await settle(f.calls[2],snapshot);await configuring;return {...f,writes};
}
async function finishConfigSave(f,snapshot){const start=f.calls.length,saving=f.ui.saveChannel();await settle(f.calls[start],{});await new Promise(setImmediate);await settle(f.calls[start+1],snapshot);await saving;return f.calls[start];}

test('generic channel editor saves administrator through native identity-bound method independently of config',async t=>{
 const f=await fixture(t),{ui,writes,calls}=f;assert.equal(ui.administratorSupported.value,true);assert.equal(ui.administratorUid.value,'old-admin');assert.equal(ui.administratorBaseline.value,'old-admin');assert.equal(ui.canSaveAdministrator.value,false);
 ui.administratorUid.value='  new-admin  ';ui.channelDraft.value.endpoint='http://draft.invalid';const requestCount=calls.length;const saving=ui.saveAdministrator();assert.deepEqual(plain(writes[0].body),{pluginId:'generic-channel',accountId:'account-a',characterId:'a',administratorUid:'new-admin'});assert.equal(ui.administratorBaseline.value,'old-admin');assert.equal(ui.administratorUid.value,'  new-admin  ');assert.equal(calls.length,requestCount);
 writes[0].resolve({accountId:'account-a',characterId:'a',administratorUid:'new-admin'});assert.equal(await saving,true);assert.equal(ui.administratorBaseline.value,'new-admin');assert.equal(ui.canSaveAdministrator.value,false);assert.equal(ui.channelDraft.value.endpoint,'http://draft.invalid');assert.equal(calls.length,requestCount);
});

test('administrator failures and malformed or wrong-target receipts retain drafts and baseline',async t=>{
 const {ui,writes}=await fixture(t);ui.administratorUid.value='draft-admin';let saving=ui.saveAdministrator();writes[0].reject(new Error('native rejected'));assert.equal(await saving,false);assert.match(ui.administratorError.value,/native rejected/);assert.equal(ui.administratorUid.value,'draft-admin');assert.equal(ui.administratorBaseline.value,'old-admin');
 for(const receipt of [{},{accountId:'other-account',characterId:'a',administratorUid:'wrong'},{accountId:'account-a',characterId:'b',administratorUid:'wrong'}]){saving=ui.saveAdministrator();writes.at(-1).resolve(receipt);assert.equal(await saving,false);assert.match(ui.administratorError.value,/回执无效/);assert.equal(ui.administratorUid.value,'draft-admin');assert.equal(ui.administratorBaseline.value,'old-admin');}
});

for(const scenario of ['browser','unsupported','new-account'])test(`${scenario} channel editor cannot issue native administrator writes`,async t=>{
 const snapshot=context();if(scenario==='unsupported')snapshot.accounts[0].administratorStatus.supported=false;
 const {ui,writes,calls}=await fixture(t,{native:scenario!=='browser',accountKey:scenario==='new-account'?undefined:'account-a',snapshot});if(scenario==='new-account'){ui.editing.value=false;const configuring=ui.configureChannel();await settle(calls.at(-1),snapshot);await configuring;}
 ui.administratorUid.value='draft-admin';assert.equal(ui.canSaveAdministrator.value,false);assert.equal(await ui.saveAdministrator(),false);assert.equal(writes.length,0);
 assert.match(ui.administratorHint.value,scenario==='browser'?/桌面应用/:scenario==='unsupported'?/未提供管理员协议/:/先保存账号/);
});

test('ordinary channel config excludes reserved administrator fields and never saves pending administrator edits',async t=>{
 const f=await fixture(t),{ui,writes}=f;ui.channelDraft.value.endpoint='http://new.invalid';ui.channelDraft.value.token='';ui.channelDraft.value.administratorUid='injected-admin';ui.channelDraft.value.administratorUids='injected-list';ui.administratorUid.value='separate-draft';
 assert.equal('administratorUid' in ui.channelSchema.value,false);assert.equal('administratorUids' in ui.channelSchema.value,false);
 const saved=await finishConfigSave(f,context());assert.equal(saved.body.method,'channels.update');assert.deepEqual(plain(saved.body.params),{accountId:'account-a',characterId:'a',config:{endpoint:'http://new.invalid'}});assert.equal(writes.length,0);
});

test('plugin polling preserves administrator and ordinary config drafts while the channel editor is open',async t=>{
 const {ui,calls}=await fixture(t);ui.administratorUid.value='admin-draft';ui.channelDraft.value.endpoint='http://unsaved.invalid';const refreshing=ui.load();await settle(calls.at(-1),{plugins:[{...plugin(),name:'Updated remote name'}]});assert.equal(await refreshing,true);assert.equal(ui.editing.value,true);assert.equal(ui.administratorUid.value,'admin-draft');assert.equal(ui.administratorBaseline.value,'old-admin');assert.equal(ui.channelDraft.value.endpoint,'http://unsaved.invalid');assert.equal(ui.canSaveAdministrator.value,true);
});

test('role rebinding clears administrator draft and requires confirmed binding save before native admin write',async t=>{
 const f=await fixture(t),{ui,calls,writes}=f;ui.administratorUid.value='old-role-draft';ui.characterId.value='b';await nextTick();assert.equal(ui.administratorUid.value,'');assert.equal(ui.boundCharacterId.value,'a');ui.administratorUid.value='new-role-admin';assert.equal(ui.canSaveAdministrator.value,false);assert.equal(await ui.saveAdministrator(),false);assert.equal(writes.length,0);assert.match(ui.administratorHint.value,/先保存角色绑定/);
 const rebound=context();rebound.accounts[0].characterId='b';rebound.accounts[0].administratorUid='';await finishConfigSave(f,rebound);const configure=ui.configureChannel('account-a');await settle(calls.at(-1),rebound);await configure;assert.equal(ui.boundCharacterId.value,'b');assert.equal(ui.administratorUid.value,'');ui.administratorUid.value='new-role-admin';const saving=ui.saveAdministrator();assert.equal(writes[0].body.characterId,'b');writes[0].resolve({accountId:'account-a',characterId:'b',administratorUid:'new-role-admin'});assert.equal(await saving,true);
});

test('clearing an existing administrator UID requires explicit native confirmation',async t=>{
 const {ui,writes}=await fixture(t);ui.administratorUid.value='';assert.equal(ui.canSaveAdministrator.value,true);const saving=ui.saveAdministrator();assert.equal(writes[0].body.administratorUid,'');assert.equal(ui.administratorBaseline.value,'old-admin');writes[0].resolve({accountId:'account-a',characterId:'a',administratorUid:''});assert.equal(await saving,true);assert.equal(ui.administratorBaseline.value,'');
});
