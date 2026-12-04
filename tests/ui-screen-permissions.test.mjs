import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';

const plain=value=>JSON.parse(JSON.stringify(value));
const state=()=>({settings:{},characters:[{id:'a',name:'甲'},{id:'b',name:'乙'}],conversations:[
 {id:'local-a',channel:'desktop',kind:'direct',title:'本地',participantIds:['a']},
 {id:'group-a',channel:'onebot',kind:'group',title:'朋友群',channelTitleSource:'custom',channelTarget:{accountId:'account-a',platform:'qq'},participantIds:['a']},
 {id:'direct-a',channel:'onebot',kind:'direct',title:'联系人',channelTitleSource:'custom',channelTarget:{accountId:'account-a',platform:'qq'},participantIds:['a']},
 {id:'group-b',channel:'onebot',kind:'group',title:'乙的群',channelTitleSource:'custom',channelTarget:{accountId:'account-b',platform:'qq'},participantIds:['b']},
]});
const status=(patch={})=>{
 const channelReadiness=patch.channelReadiness??[{characterId:'a',accountId:'account-a',ready:true,administratorUid:'admin-a'},{characterId:'b',accountId:'account-b',ready:true,administratorUid:'admin-b'}];
 const conversationReadiness=[['a','account-a','group-a'],['a','account-a','direct-a'],['b','account-b','group-b']].map(([characterId,accountId,conversationId])=>({...channelReadiness.find(binding=>binding.characterId===characterId&&binding.accountId===accountId),characterId,accountId,conversationId,ready:channelReadiness.some(binding=>binding.characterId===characterId&&binding.accountId===accountId&&binding.ready)}));
 return {version:1,defaults:{local:'allow',group:'admins',direct:'admins'},tools:[{id:'webfetch',label:'旧抓取',available:true},{id:'screenshot',label:'屏幕截图',available:true},{id:'cron',label:'命令执行',available:false,reason:'执行器不可用'}],roleTools:['a','b'].map(characterId=>({characterId,tools:[{id:'screenshot',available:true},{id:'cron',available:false}]})),records:[],legacyScreenDenials:[],channelReadiness,conversationReadiness,...patch};
};
const channels={connections:[{accountId:'account-a',accountLabel:'甲的账号'},{accountId:'account-b',accountLabel:'乙的账号'}]};
async function fixture(t,{snapshot=status(),native=true,target,snapshotState=state(),conversationId,readOnly}={}){
 const writes=[],adoptions=[];
 const sandbook=native?{setToolPermission:body=>new Promise((resolve,reject)=>writes.push({body,resolve,reject})),adoptScreenPolicy:body=>new Promise((resolve,reject)=>adoptions.push({body,resolve,reject}))}:undefined;
 const f=await componentFixture(t,'components/PermissionSettings.vue',{state:snapshotState,active:false,characterId:target?.characterId??'a',target,conversationId,readOnly},{window:{sandbook}});
 const loading=f.ui.load();assert.deepEqual(f.calls.map(call=>call.url),['/permissions','/channels']);await settle(f.calls[0],snapshot);await settle(f.calls[1],channels);await loading;
 return {...f,writes,adoptions};
}
async function selectAccount(ui,id='account-a',conversationId='group-a'){ui.accountId.value=id;await nextTick();ui.conversationId.value=conversationId;await nextTick();}

test('permission editor reads unified state and filters role/account/conversation choices with readable names',async t=>{
 const {ui,props,calls}=await fixture(t);assert.equal(ui.characterId.value,'a');assert.equal(ui.canWrite.value,true);assert.deepEqual(plain(ui.accountOptions.value),[{value:'',label:'选择频道账号'},{value:'account-a',label:'甲的账号'}]);
 await selectAccount(ui);assert.deepEqual(plain(ui.conversationOptions.value).map(item=>item.label),['选择群聊或私聊','朋友群','联系人']);assert.equal(ui.conversationField.value,'group');ui.conversationId.value='direct-a';await nextTick();assert.equal(ui.conversationField.value,'direct');
 props.characterId='b';await nextTick();assert.equal(ui.accountId.value,'');assert.equal(ui.conversationId.value,'');assert.deepEqual(plain(ui.accountOptions.value).map(item=>item.value),['','account-b']);assert.ok(calls.every(call=>call.body===undefined));
});

test('configuration filter defaults to configurable tools and keeps the tool picker in sync without changing policies',async t=>{
 const {ui,writes,adoptions,calls}=await fixture(t);const original=plain(ui.status.value);
 assert.equal(ui.configurationFilter.value,'configurable');assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['screenshot']);assert.deepEqual(plain(ui.toolOptions.value.map(option=>option.value)),['','screenshot']);
 ui.configurationFilter.value='unconfigurable';await nextTick();assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['cron']);assert.deepEqual(plain(ui.toolOptions.value.map(option=>option.value)),['','cron']);assert.equal(ui.disabled('role','cron','local'),true);
 ui.toolFilter.value='cron';ui.configurationFilter.value='all';await nextTick();assert.equal(ui.toolFilter.value,'cron');assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['cron']);
 ui.configurationFilter.value='configurable';await nextTick();assert.equal(ui.toolFilter.value,'');assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['screenshot']);
 ui.configurationFilter.value='all';await nextTick();assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['screenshot','cron']);assert.deepEqual(plain(ui.status.value),original);assert.equal(writes.length,0);assert.equal(adoptions.length,0);assert.equal(calls.length,2);
});

test('denied policies, missing channel bindings and browser read-only mode do not hide configurable tools',async t=>{
 const records=[{scope:'role',characterId:'a',tool:'screenshot',policy:{local:'deny',group:'deny'}}];
 const {ui}=await fixture(t,{native:false,snapshot:status({records,channelReadiness:[]})});
 assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['screenshot']);assert.equal(ui.value('role','screenshot','local'),'deny');assert.equal(ui.canWrite.value,false);assert.equal(ui.roleChannelReady.value,false);
});

test('configuration filtering follows the selected role and clears a tool selection hidden by a role change',async t=>{
 const {ui,props,writes}=await fixture(t,{snapshot:status({roleTools:[{characterId:'a',tools:[{id:'screenshot',available:true}]},{characterId:'b',tools:[{id:'screenshot',available:false}]}]})});
 ui.toolFilter.value='screenshot';props.characterId='b';await nextTick();assert.equal(ui.toolFilter.value,'');assert.equal(ui.tools.value.length,0);assert.equal(ui.emptyToolsLabel.value,'此角色暂无可配置权限的工具。');assert.deepEqual(plain(ui.toolOptions.value.map(option=>option.value)),['']);
 ui.configurationFilter.value='unconfigurable';await nextTick();assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['screenshot','cron']);assert.match(ui.tools.value.find(tool=>tool.id==='screenshot').reason,/此角色已停用/);
 ui.configurationFilter.value='configurable';props.characterId='a';await nextTick();assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['screenshot']);assert.equal(writes.length,0);
});

test('reloading availability updates configuration results without granting permissions',async t=>{
 const {ui,calls,writes}=await fixture(t);ui.toolFilter.value='screenshot';const loading=ui.load();await settle(calls[2],status({version:2,roleTools:[]}));await settle(calls[3],channels);await loading;await nextTick();
 assert.equal(ui.toolFilter.value,'');assert.equal(ui.tools.value.length,0);assert.equal(ui.configurationFilter.value,'configurable');assert.equal(writes.length,0);
 ui.configurationFilter.value='all';await nextTick();assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['screenshot','cron']);assert.match(ui.tools.value.find(tool=>tool.id==='screenshot').reason,/尚未读取角色工具状态/);
});

test('role, account and conversation policies inherit by field; direct never offers deny',async t=>{
 const records=[{scope:'role',characterId:'a',tool:'screenshot',policy:{group:'deny',direct:'everyone'}},{scope:'account',characterId:'a',accountId:'account-a',tool:'screenshot',policy:{group:'everyone'}}];
 const {ui}=await fixture(t,{snapshot:status({records})});await selectAccount(ui);
 assert.equal(ui.inherited('role','screenshot','group'),'admins');assert.equal(ui.inherited('account','screenshot','group'),'deny');assert.equal(ui.inherited('conversation','screenshot','group'),'everyone');assert.equal(ui.value('conversation','screenshot','group'),'');assert.match(ui.options('conversation','screenshot','group')[0].label,/继承.*所有人可用/);
 assert.equal(ui.inherited('conversation','screenshot','direct'),'everyone');for(const scope of ['role','account','conversation'])assert.equal(ui.options(scope,'screenshot','direct').some(option=>option.value==='deny'),false);
 assert.deepEqual(plain(ui.options('role','screenshot','local').map(option=>option.value)),['','allow','deny']);
});

for(const scope of ['role','account','conversation'])test(`${scope} writes capture target/version, restore inheritance with null, and await native confirmation`,async t=>{
 const {ui,props,writes,calls}=await fixture(t);await selectAccount(ui);const old=plain(ui.status.value);
 const saving=ui.change(scope,'screenshot','group','everyone');assert.deepEqual(plain(writes[0].body),{expectedVersion:1,characterId:'a',tool:'screenshot',scope,field:'group',value:'everyone',...(scope==='account'?{accountId:'account-a'}:{}),...(scope==='conversation'?{conversationId:'group-a'}:{})});assert.deepEqual(plain(ui.status.value),old);
 assert.equal(writes[0].body.characterId,'a');
 const record={scope,characterId:'a',tool:'screenshot',policy:{group:'everyone'},...(scope==='account'?{accountId:'account-a'}:{}),...(scope==='conversation'?{conversationId:'group-a'}:{})};writes[0].resolve(status({version:2,records:[record]}));assert.equal(await saving,true);assert.equal(ui.characterId.value,'a');
 props.characterId='a';await nextTick();await selectAccount(ui);const restore=ui.change(scope,'screenshot','group','');assert.deepEqual(plain(writes[1].body),{...plain(writes[0].body),expectedVersion:2,value:null});assert.equal(ui.value(scope,'screenshot','group'),'everyone');writes[1].resolve(status({version:3}));assert.equal(await restore,true);assert.equal(ui.value(scope,'screenshot','group'),'');assert.equal(calls.length,2);
});

test('native write failure preserves current policy/version and selection until explicit reload',async t=>{
 const record={scope:'conversation',characterId:'a',accountId:'account-a',conversationId:'group-a',tool:'screenshot',policy:{group:'everyone'}};
 const {ui,calls,writes}=await fixture(t,{snapshot:status({version:4,records:[record]})});await selectAccount(ui);const saving=ui.change('conversation','screenshot','group','deny');writes[0].reject(new Error('VERSION_CONFLICT'));assert.equal(await saving,false);assert.match(ui.error.value,/VERSION_CONFLICT/);assert.equal(ui.status.value.version,4);assert.equal(ui.value('conversation','screenshot','group'),'deny');assert.equal(ui.conversationId.value,'group-a');
 const loading=ui.load();await settle(calls[2],status({version:5}));await settle(calls[3],channels);await loading;assert.equal(ui.error.value,'');assert.equal(ui.value('conversation','screenshot','group'),'deny');assert.equal(ui.retryReady.value,true);ui.discardChange();assert.equal(ui.value('conversation','screenshot','group'),'');assert.equal(ui.conversationId.value,'group-a');
});

test('browser cannot write; unavailable tools remain disabled even through the native bridge',async t=>{
 const browser=await fixture(t,{native:false});await selectAccount(browser.ui);assert.equal(browser.ui.canWrite.value,false);for(const scope of ['role','account','conversation']){assert.equal(browser.ui.disabled(scope,'screenshot','group'),true);assert.equal(await browser.ui.change(scope,'screenshot','group','everyone'),false);}assert.equal(await browser.ui.adopt('group-a'),false);assert.equal(browser.calls.length,2);
 const native=await fixture(t);await selectAccount(native.ui);for(const scope of ['role','account','conversation']){assert.equal(native.ui.disabled(scope,'cron','group'),true);assert.equal(await native.ui.change(scope,'cron','group','everyone'),false);}assert.equal(native.writes.length,0);
});

test('missing administrator readiness blocks channel overrides while allowing role defaults',async t=>{
 const {ui,props,writes}=await fixture(t,{snapshot:status({channelReadiness:[{characterId:'a',accountId:'account-a',ready:false,reason:'缺少管理员 UID'}]})});await selectAccount(ui);assert.equal(ui.roleChannelReady.value,false);
 for(const scope of ['account','conversation']){assert.equal(ui.disabled(scope,'screenshot','group'),true);assert.equal(await ui.change(scope,'screenshot','group','everyone'),false);}assert.equal(writes.length,0);assert.equal(ui.disabled('role','screenshot','group'),false);assert.equal(ui.disabled('role','screenshot','local'),false);
 const saving=ui.change('role','screenshot','group','admins');assert.equal(writes[0].body.scope,'role');writes[0].resolve(status({version:2}));assert.equal(await saving,true);
});

test('legacy screenshot revocations require explicit native adoption and remain until confirmed',async t=>{
 const legacy=[{characterId:'a',conversationId:'group-a'},{characterId:'b',conversationId:'group-b'}];const {ui,adoptions,calls}=await fixture(t,{snapshot:status({version:6,legacyScreenDenials:legacy})});
 assert.deepEqual(plain(ui.blockedLegacy.value),[legacy[0]]);assert.equal(adoptions.length,0);assert.equal(ui.legacyName('group-a'),'朋友群');
 const failed=ui.adopt('group-a');assert.deepEqual(plain(adoptions[0].body),{expectedVersion:6,characterId:'a',conversationId:'group-a'});assert.equal(ui.blockedLegacy.value.length,1);adoptions[0].reject(new Error('adoption rejected'));assert.equal(await failed,false);assert.equal(ui.blockedLegacy.value.length,1);
 const adopting=ui.adopt('group-a');adoptions[1].resolve(status({version:7,legacyScreenDenials:[legacy[1]]}));assert.equal(await adopting,true);assert.equal(ui.blockedLegacy.value.length,0);assert.deepEqual(plain(ui.status.value.legacyScreenDenials),[legacy[1]]);assert.equal(calls.length,2);
});

test('permission deep link selects role, account, conversation and tool without writing settings',async t=>{
 const target={characterId:'b',accountId:'account-b',conversationId:'group-b',tool:'screenshot',requestId:1};const {ui,props,writes,adoptions}=await fixture(t,{target});assert.equal(ui.characterId.value,'b');assert.equal(ui.accountId.value,'account-b');assert.equal(ui.conversationId.value,'group-b');assert.equal(ui.toolFilter.value,'screenshot');assert.deepEqual(ui.tools.value.map(tool=>tool.id),['screenshot']);
 props.characterId='a';props.target={characterId:'a',accountId:'account-a',conversationId:'direct-a',tool:'cron',requestId:2};await nextTick();assert.equal(ui.characterId.value,'a');assert.equal(ui.conversationField.value,'direct');assert.equal(ui.toolFilter.value,'cron');assert.equal(writes.length,0);assert.equal(adoptions.length,0);
 assert.equal(ui.configurationFilter.value,'all');assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['cron']);assert.equal(ui.disabled('role','cron','local'),true);
});

test('a cold deep link reveals an unavailable tool and a repeated target overrides a manually changed filter',async t=>{
 const target={characterId:'a',tool:'cron',requestId:1};const {ui,props,writes}=await fixture(t,{target});assert.equal(ui.configurationFilter.value,'all');assert.equal(ui.toolFilter.value,'cron');assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['cron']);
 ui.configurationFilter.value='configurable';await nextTick();assert.equal(ui.toolFilter.value,'');assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['screenshot']);
 props.target={...target,requestId:2};await nextTick();assert.equal(ui.configurationFilter.value,'all');assert.equal(ui.toolFilter.value,'cron');assert.deepEqual(plain(ui.tools.value.map(tool=>tool.id)),['cron']);assert.equal(writes.length,0);
});

test('system settings redirects permission links without mounting a role editor',async t=>{
 const forwards=[];const {ui}=await componentFixture(t,'views/SettingsView.vue',{state:state(),runtime:{},active:false,target:{requestId:1,value:{tab:'permissions',characterId:'b',permissionTool:'screenshot',permissionAccountId:'account-b'}}},{window:{sandbook:{openRoleSettings:async target=>{forwards.push(target);}}}});
 assert.equal(ui.settingsPages.some(page=>page.id==='permissions'),false);assert.equal(ui.settingsTab.value,'appearance');assert.equal(forwards[0].characterId,'b');assert.equal(forwards[0].accountId,'account-b');ui.receiveSettingsTarget({tab:'screen',characterId:'a',permissionTool:'bash'});assert.equal(forwards[1].tool,'screenshot');
});

test('cold permission target survives an initially empty character snapshot and later selects its requested role',async t=>{
 const writes=[];const snapshot=state();snapshot.characters=[];snapshot.conversations=[];
 const {ui,props,calls}=await componentFixture(t,'components/PermissionSettings.vue',{state:snapshot,active:false,characterId:'b',target:{characterId:'b',accountId:'account-b',conversationId:'group-b',tool:'screenshot',requestId:1}},{window:{sandbook:{setToolPermission:async body=>{writes.push(body);return status();}}}});
 const loading=ui.load();await settle(calls[0],status());await settle(calls[1],channels);await loading;
 assert.equal(ui.disabled('role','screenshot','group'),true);assert.equal(await ui.change('role','screenshot','group','everyone'),false);assert.equal(writes.length,0);
 props.state=state();await nextTick();assert.equal(ui.characterId.value,'b');assert.equal(ui.accountId.value,'account-b');assert.equal(ui.conversationId.value,'group-b');assert.equal(ui.toolFilter.value,'screenshot');assert.equal(ui.disabled('role','screenshot','group'),false);assert.equal(writes.length,0);
});

test('missing explicit permission role never silently falls back to another character or permits a write',async t=>{
 const writes=[];const {ui,calls}=await componentFixture(t,'components/PermissionSettings.vue',{state:state(),active:false,characterId:'missing-role',target:{characterId:'missing-role',tool:'screenshot',requestId:1}},{window:{sandbook:{setToolPermission:async body=>{writes.push(body);return status();}}}});
 const loading=ui.load();await settle(calls[0],status());await settle(calls[1],channels);await loading;
 assert.equal(['a','b'].includes(ui.characterId.value),false);assert.equal(ui.disabled('role','screenshot','local'),true);assert.equal(ui.disabled('role','screenshot','group'),true);assert.equal(await ui.change('role','screenshot','local','allow'),false);assert.equal(writes.length,0);
});

for(const roleTools of [undefined,[],[{characterId:'a',tools:[{id:'screenshot',available:false}]}]])test(`global tool availability never substitutes for ${roleTools===undefined?'missing metadata':roleTools.length?'role-disabled metadata':'missing role'} readiness`,async t=>{
 const {ui,props,writes}=await fixture(t,{snapshot:status({roleTools})});await selectAccount(ui);assert.equal(ui.status.value.tools.find(tool=>tool.id==='screenshot').available,true);assert.equal(ui.allTools.value.find(tool=>tool.id==='screenshot').available,false);
 for(const scope of ['role','account','conversation']){assert.equal(ui.disabled(scope,'screenshot','group'),true);assert.equal(await ui.change(scope,'screenshot','group','everyone'),false);}assert.equal(writes.length,0);
});

test('role tool availability stays isolated when switching characters',async t=>{
 const {ui,props,writes}=await fixture(t,{snapshot:status({roleTools:[{characterId:'a',tools:[{id:'screenshot',available:false}]},{characterId:'b',tools:[{id:'screenshot',available:true}]}]})});assert.equal(ui.disabled('role','screenshot','local'),true);
 props.characterId='b';await nextTick();assert.equal(ui.disabled('role','screenshot','local'),false);assert.equal(writes.length,0);
});

test('shared-group permissions follow the selected role sending account and conversation-specific readiness',async t=>{
 const snapshotState=state();snapshotState.conversations.find(item=>item.id==='group-a').participantIds=['a','b'];
 const ready=[{characterId:'a',accountId:'account-a',conversationId:'group-a',ready:true,administratorUid:'admin-a'},{characterId:'b',accountId:'account-b',conversationId:'group-a',ready:false,reason:'有效发送账号管理员尚未就绪'}];
 const {ui,calls,writes}=await fixture(t,{snapshotState,snapshot:status({conversationReadiness:ready}),target:{characterId:'b',accountId:'account-b',conversationId:'group-a',requestId:1}});
 assert.equal(ui.conversation.value.id,'group-a');assert.equal(ui.conversation.value.channelTarget.accountId,'account-a');assert.equal(ui.currentConversationReadiness.value.accountId,'account-b');assert.equal(ui.disabled('account','screenshot','group'),false);assert.equal(ui.disabled('conversation','screenshot','group'),true);assert.equal(await ui.change('conversation','screenshot','group','everyone'),false);assert.equal(writes.length,0);
 const loading=ui.load();await settle(calls[2],status({version:2,conversationReadiness:ready.map(binding=>({...binding,ready:true}))}));await settle(calls[3],channels);await loading;assert.equal(ui.disabled('conversation','screenshot','group'),false);
 const saving=ui.change('conversation','screenshot','group','everyone');assert.deepEqual(plain(writes[0].body),{expectedVersion:2,characterId:'b',tool:'screenshot',scope:'conversation',field:'group',value:'everyone',conversationId:'group-a'});writes[0].resolve(status({version:3,conversationReadiness:ready.map(binding=>({...binding,ready:true}))}));assert.equal(await saving,true);
 ui.accountId.value='account-a';await nextTick();assert.equal(ui.conversationOptions.value.some(option=>option.value==='group-a'),false);assert.equal(ui.disabled('conversation','screenshot','group'),true);
});

test('missing conversation readiness blocks overrides despite a ready channel account',async t=>{
 const {ui,props,writes}=await fixture(t,{snapshot:status({conversationReadiness:undefined})});await selectAccount(ui);assert.equal(ui.currentReadiness.value.ready,true);assert.equal(ui.disabled('account','screenshot','group'),false);assert.equal(ui.disabled('conversation','screenshot','group'),true);assert.equal(await ui.change('conversation','screenshot','group','everyone'),false);assert.equal(writes.length,0);
});

test('cross-role targets are ignored; missing required role never falls back to target or first character',async t=>{
 const {ui,props,writes}=await fixture(t,{target:{characterId:'a',tool:'screenshot'}});
 props.target={characterId:'b',tool:'cron',accountId:'account-b'};await nextTick();
 assert.equal(ui.characterId.value,'a');assert.equal(ui.accountId.value,'');assert.equal(ui.toolFilter.value,'screenshot');
 props.characterId='';await nextTick();assert.equal(ui.currentCharacter.value,undefined);assert.equal(ui.canWrite.value,false);assert.equal(await ui.change('role','screenshot','local','deny'),false);assert.equal(writes.length,0);
});
test('late permission reads cannot replace a newer role snapshot',async t=>{
 const {ui,props,calls}=await fixture(t);const old=ui.load();
 props.characterId='b';await nextTick();const latest=ui.load();
 await settle(calls[4],status({version:9}));await settle(calls[5],channels);await latest;
 await settle(calls[2],status({version:2}));await settle(calls[3],channels);await old;
 assert.equal(ui.characterId.value,'b');assert.equal(ui.status.value.version,9);assert.equal(ui.loading.value,false);
});
test('pending writes block leave and a forced role change rejects its late acknowledgement',async t=>{
 const {ui,props,writes}=await fixture(t);const saving=ui.change('role','screenshot','local','deny');assert.equal(await ui.confirmLeave(),false);
 props.characterId='b';await nextTick();writes[0].resolve(status({version:8,records:[{scope:'role',characterId:'a',tool:'screenshot',policy:{local:'deny'}}]}));
 assert.equal(await saving,false);assert.equal(ui.status.value.version,1);assert.equal(ui.value('role','screenshot','local'),'');assert.equal(ui.characterId.value,'b');
});
test('CAS failure preserves attempted choice through reload and retries only on explicit confirmation',async t=>{
 const {ui,calls,writes}=await fixture(t);const saving=ui.change('role','screenshot','local','deny');
 assert.equal(ui.value('role','screenshot','local'),'');writes[0].reject(new Error('VERSION_CONFLICT'));assert.equal(await saving,false);
 assert.equal(ui.value('role','screenshot','local'),'deny');assert.equal(await ui.confirmLeave(),false);assert.equal(await ui.retryChange(),false);assert.equal(writes.length,1);
 const failedReload=ui.load();calls[2].reject(new Error('network'));calls[3].resolve(channels);await failedReload;assert.equal(ui.value('role','screenshot','local'),'deny');assert.equal(ui.retryReady.value,false);
 const reload=ui.load();await settle(calls[4],status({version:7}));await settle(calls[5],channels);await reload;assert.equal(ui.value('role','screenshot','local'),'deny');assert.equal(writes.length,1);
 const retry=ui.retryChange();assert.equal(writes[1].body.expectedVersion,7);assert.equal(writes[1].body.characterId,'a');writes[1].resolve(status({version:8,records:[{scope:'role',characterId:'a',tool:'screenshot',policy:{local:'deny'}}]}));assert.equal(await retry,true);assert.equal(ui.attemptedChange.value,undefined);assert.equal(await ui.confirmLeave(),true);
});
test('malformed or older native save acknowledgement cannot mark a choice saved',async t=>{
 const {ui,writes}=await fixture(t,{snapshot:status({version:5})});const save=ui.change('role','screenshot','local','deny');writes[0].resolve(status({version:4}));assert.equal(await save,false);assert.equal(ui.status.value.version,5);assert.equal(ui.attemptedChange.value.value,'deny');assert.match(ui.error.value,/回执无效/);
});

// Older snapshots must never project DSH/native or internal host-bound tools into the Client grant editor.
test('all configuration filters exclude legacy native and unknown rows while retaining actual Client and plugin rows',async t=>{
 const rows=[{id:'screenshot',label:'截图',available:true},{id:'preview_workspace',label:'静态预览',available:true},{id:'plugin:suna-fixture:suna_echo',label:'插件',available:true},...['native:bash','bash','native:future','add_user_profile','unknown'].map(id=>({id,label:id,available:true}))];
 const {ui,writes}=await fixture(t,{snapshot:status({tools:rows,roleTools:[{characterId:'a',tools:rows}]})});
 for(const filter of ['configurable','all','unconfigurable']){ui.configurationFilter.value=filter;await nextTick();assert.deepEqual(plain(ui.tools.value.map(row=>row.id)),filter==='unconfigurable'?[]:['screenshot','preview_workspace','plugin:suna-fixture:suna_echo']);}
 assert.equal(writes.length,0);
});

test('permission editor shows the reported search default and still inherits explicit role and account overrides',async t=>{
 const baseline=status();
 const snapshot=status({tools:[...baseline.tools,{id:'websearch',label:'网络搜索',available:true,defaultPolicy:{local:'allow',group:'everyone',direct:'everyone'}}],
  roleTools:baseline.roleTools.map(role=>({...role,tools:[...role.tools,{id:'websearch',available:true}]})),
  records:[{scope:'role',characterId:'a',tool:'websearch',policy:{group:'admins'}},
    {scope:'account',characterId:'a',tool:'websearch',accountId:'account-a',policy:{group:'deny'}}]});
 const {ui,writes}=await fixture(t,{snapshot});
 await selectAccount(ui);
 assert.equal(ui.options('role','websearch','group')[0].label,'默认 · 所有人可用');
 assert.equal(ui.options('role','websearch','direct')[0].label,'默认 · 所有人可用');
 assert.equal(ui.options('role','cron','group')[0].label,'默认 · 仅管理员可用');
 assert.equal(ui.value('role','websearch','group'),'admins');
 assert.equal(ui.options('account','websearch','group')[0].label,'继承 · 仅管理员可用');
 assert.equal(ui.options('conversation','websearch','group')[0].label,'继承 · 不可用');
 assert.equal(writes.length,0);
});


test('scoped Channel editor locks to the private conversation and sends only versioned conversation overrides',async t=>{
 const {ui,props,writes,calls}=await fixture(t,{conversationId:'direct-a'});
 props.active=true;await nextTick();
 await settle(calls[2],status());await settle(calls[3],channels);await nextTick();
 assert.equal(ui.conversationId.value,'direct-a');
 assert.equal(ui.accountId.value,'account-a');
 assert.equal(ui.conversationField.value,'direct');
 assert.equal(ui.disabled('role','screenshot','direct'),true);
 assert.equal(ui.disabled('account','screenshot','direct'),true);
 assert.equal(ui.disabled('conversation','screenshot','group'),true);
 const pending=ui.change('conversation','screenshot','direct','everyone');
 assert.deepEqual(plain(writes[0].body),{expectedVersion:1,characterId:'a',tool:'screenshot',scope:'conversation',field:'direct',value:'everyone',conversationId:'direct-a'});
 writes[0].resolve(status({version:2,records:[{characterId:'a',tool:'screenshot',scope:'conversation',conversationId:'direct-a',policy:{direct:'everyone'}}]}));
 assert.equal(await pending,true);
 props.readOnly=true;await nextTick();assert.equal(ui.disabled('conversation','screenshot','direct'),true);
 props.readOnly=false;props.active=false;await nextTick();assert.equal(ui.disabled('conversation','screenshot','direct'),true);
});
test('a failed scoped permission save retains the draft and a Channel switch invalidates it and late responses',async t=>{
 const {ui,props,writes,calls}=await fixture(t,{conversationId:'direct-a'});
 props.active=true;await nextTick();await settle(calls[2],status());await settle(calls[3],channels);await nextTick();
 const rejected=ui.change('conversation','screenshot','direct','everyone');
 writes[0].reject(Error('版本冲突'));assert.equal(await rejected,false);
 assert.equal(ui.attemptedChange.value.conversationId,'direct-a');
 props.conversationId='group-a';await nextTick();
 assert.equal(ui.attemptedChange.value,undefined);
 await settle(calls[4],status({version:2}));await settle(calls[5],channels);await nextTick();
 const pending=ui.change('conversation','screenshot','group','everyone');
 assert.equal(writes[1].body.conversationId,'group-a');
 props.conversationId='direct-a';await nextTick();
 writes[1].resolve(status({version:3}));assert.equal(await pending,false);
 assert.equal(ui.status.value.version,2);
 assert.equal(ui.conversationId.value,'direct-a');
 assert.equal(writes.length,2);
});
