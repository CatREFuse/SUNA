import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {readFile} from 'node:fs/promises';
import {componentFixture,settle} from './vue-setup-fixture.mjs';

const plain=value=>JSON.parse(JSON.stringify(value));
const operation=(status='unconfigured',patch={})=>({available:status==='connected',status,...patch});
const provider=(id,patch={})=>({id,enabled:false,configured:false,hasApiKey:false,baseURL:id==='deepseek'?'https://api.deepseek.com/v1/tools':'https://api.tavily.com/search',credentialSource:'client',state:operation(),...patch});
const configured=(patch={})=>({enabled:true,configured:true,hasApiKey:true,state:operation('unverified'),...patch});
function status({version=1,search={},fetch={}}={}){
 const op=(name,patch)=>({enabled:true,order:name==='search'?['tavily','deepseek']:['deepseek'],providers:name==='search'?[provider('tavily'),provider('deepseek')]:[provider('deepseek')],supportedProviders:name==='search'?['tavily','deepseek']:['deepseek'],available:false,state:operation(),...patch});
 return {schemaVersion:4,version,operations:{search:op('search',search),fetch:op('fetch',fetch)}};
}
async function fixture(t,initial=status(),options={}){
 const f=await componentFixture(t,'components/SearchSettings.vue',{active:false},{globals:{URL,...options.globals}});
 const loading=f.ui.loadSearch();await settle(f.calls[0],initial);assert.equal(await loading,true);return f;
}
function select(ui,op,id){ui.selectedOperation.value=op;ui.selectedProvider.value=id;}
async function receipt(f,pending,dto){await settle(f.calls.at(-1),dto);return pending;}
function expectWrite(call,body){assert.equal(call.url,'/search/settings');assert.equal(call.method,'PATCH');assert.deepEqual(call.body,body);}

test('an empty operation adds a disabled provider only after a confirmed scoped CAS receipt',async t=>{
 const f=await fixture(t,status({search:{providers:[],order:[]}}));select(f.ui,'search','deepseek');
 const adding=f.ui.addProvider('deepseek');expectWrite(f.calls[1],{operation:'search',action:'add',provider:'deepseek',expectedVersion:1});
 assert.equal(f.ui.drafts.value.search.deepseek,undefined);
 await receipt(f,adding,status({version:2}));assert.equal(f.ui.drafts.value.search.deepseek.enabled,false);assert.equal(f.ui.drafts.value.search.deepseek.apiKey,'');assert.equal(f.calls.length,2);
});

test('Tavily updates omit its fixed endpoint and never submit another operation order',async t=>{
 const f=await fixture(t);select(f.ui,'search','tavily');f.ui.draft.value.apiKey='tavily-key';f.ui.draft.value.enabled=true;
 const saving=f.ui.saveSearch();expectWrite(f.calls[1],{operation:'search',action:'update',provider:'tavily',expectedVersion:1,enabled:true,apiKey:'tavily-key'});
 await receipt(f,saving,status({version:2,search:{providers:[provider('tavily',configured()),provider('deepseek')]}}));assert.equal(f.ui.draft.value.apiKey,'');assert.equal(f.calls.length,2);
});

test('invalid DeepSeek URLs prevent writes while preserving the user input',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='key';f.ui.draft.value.enabled=true;
 for(const value of ['invalid','http://localhost/tools','https://name:secret@example.test','https://example.test/?key=x','https://example.test/#key']){f.ui.draft.value.baseURL=value;assert.equal(f.ui.canSave.value,false);assert.equal(await f.ui.saveSearch(),false);assert.equal(f.ui.draft.value.baseURL,value);}
 assert.equal(f.calls.length,1);
});

test('failed and late provider saves preserve newer edits and reject competing submits',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='submitted-key';f.ui.draft.value.enabled=true;
 const saving=f.ui.saveSearch();assert.equal(await f.ui.saveSearch(),false);assert.equal(await f.ui.loadSearch(),false);
 f.ui.draft.value.apiKey='later-key';f.ui.draft.value.enabled=false;f.ui.draft.value.baseURL='https://later.example.test/tools';
 await receipt(f,saving,status({version:2,search:{order:['deepseek'],providers:[provider('deepseek',configured())]}}));assert.equal(f.ui.draft.value.apiKey,'later-key');assert.equal(f.ui.draft.value.enabled,false);assert.equal(f.ui.draft.value.baseURL,'https://later.example.test/tools');assert.equal(f.ui.draft.value.version,2);assert.equal(f.ui.canSave.value,true);
 const failing=f.ui.saveSearch();f.calls.at(-1).reject(new Error('submitted-key / later-key / Bearer private-token'));assert.equal(await failing,false);assert.equal(f.ui.draft.value.apiKey,'later-key');for(const secret of ['submitted-key','later-key','private-token'])assert.equal(f.ui.error.value.includes(secret),false);assert.equal(f.events.some(([name])=>name==='error'),false);
});

test('refresh preserves dirty CAS until explicit rebase and adopts only untouched fields',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='local-key';
 const reading=f.ui.loadSearch();await receipt(f,reading,status({version:4,search:{order:['deepseek'],providers:[provider('deepseek',configured({baseURL:'https://server.example.test/tools'}))]}}));
 assert.equal(f.ui.draft.value.apiKey,'local-key');assert.equal(f.ui.draft.value.version,1);assert.equal(f.ui.canSave.value,false);
 f.ui.keepDraftWithLatestVersion();assert.equal(f.ui.draft.value.apiKey,'local-key');assert.equal(f.ui.draft.value.enabled,true);assert.equal(f.ui.draft.value.baseURL,'https://server.example.test/tools');assert.equal(f.ui.draft.value.version,4);
 const saving=f.ui.saveSearch();assert.equal(f.calls.at(-1).body.expectedVersion,4);await receipt(f,saving,status({version:5,search:{order:['deepseek'],providers:[provider('deepseek',configured({baseURL:'https://server.example.test/tools'}))]}}));assert.equal(f.ui.draft.value.apiKey,'');
});

test('reordering is local and operation-scoped, and saving sends only that order with CAS',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='local-key';await f.ui.moveProvider('deepseek',-1);
 assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);assert.equal(f.calls.length,1);
 const saving=f.ui.saveOrder();expectWrite(f.calls[1],{operation:'search',action:'reorder',order:['deepseek','tavily'],expectedVersion:1});
 select(f.ui,'search','tavily');f.ui.draft.value.apiKey='other-key';await receipt(f,saving,status({version:2,search:{order:['deepseek','tavily']}}));assert.equal(f.ui.selectedProvider.value,'tavily');assert.equal(f.ui.draft.value.apiKey,'other-key');assert.equal(f.ui.drafts.value.search.deepseek.apiKey,'local-key');assert.equal(f.ui.draft.value.version,2);
});

test('a pending reorder blocks competing moves and preserves credential drafts',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='search-key';await f.ui.moveProvider('deepseek',-1);const saving=f.ui.saveOrder();assert.equal(await f.ui.saveOrder(),false);
 await f.ui.moveProvider('tavily',-1);await receipt(f,saving,status({version:2,search:{order:['deepseek','tavily']}}));
 assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);assert.deepEqual(plain(f.ui.orderBaseline.value.search),['deepseek','tavily']);assert.equal(f.ui.canSaveOrder.value,false);assert.equal(f.ui.draft.value.apiKey,'search-key');
});

test('external refresh leaves stale order and credentials blocked until separate explicit reconciliation',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='stale-key';await f.ui.moveProvider('deepseek',-1);
 const reading=f.ui.loadSearch();await receipt(f,reading,status({version:4}));assert.equal(f.ui.orderVersion.value.search,1);assert.equal(f.ui.canSaveOrder.value,false);assert.equal(f.ui.draft.value.version,1);
 f.ui.keepOrderWithLatestVersion();assert.equal(f.ui.orderVersion.value.search,4);assert.equal(f.ui.canSaveOrder.value,true);assert.equal(f.ui.draft.value.version,1);assert.equal(f.ui.canSave.value,false);
 f.ui.discardOrder();assert.deepEqual(plain(f.ui.orderDraft.value.search),['tavily','deepseek']);assert.equal(f.ui.draft.value.apiKey,'stale-key');
});

test('legacy v3 and older DTOs block every write while retaining v4 drafts and unsaved order',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='preserve-key';await f.ui.moveProvider('deepseek',-1);
 for(const dto of [{schemaVersion:3,version:8,order:['tavily','deepseek'],providers:[]},{version:8,enabled:true,provider:'deepseek'},{schemaVersion:4,version:8,operations:{}}]){
  const reading=f.ui.loadSearch();await settle(f.calls.at(-1),dto);assert.equal(await reading,false);assert.equal(f.ui.compatible.value,false);assert.match(f.ui.loadError.value,/更新|升级/);
  assert.equal(f.ui.drafts.value.search.deepseek.apiKey,'preserve-key');assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);const count=f.calls.length;
  assert.equal(await f.ui.saveSearch(),false);assert.equal(await f.ui.saveSearch(true),false);await f.ui.addProvider('tavily');await f.ui.removeProvider('deepseek');assert.equal(await f.ui.saveOrder(),false);assert.equal(f.calls.length,count);
 }
 const reading=f.ui.loadSearch();await receipt(f,reading,status({version:2}));assert.equal(f.ui.compatible.value,true);assert.equal(f.ui.drafts.value.search.deepseek.apiKey,'preserve-key');
});

test('operation receipts retain actual provider and failure history instead of guessing from saved order',async t=>{
 const dto=status();dto.operations.search.state=operation('connected',{provider:'tavily',attempts:[{provider:'deepseek',ok:false,code:'SEARCH_BALANCE_REQUIRED'},{provider:'tavily',ok:true}],lastCheckedAt:'2026-11-01T00:00:00Z'});dto.operations.search.order=['deepseek','tavily'];dto.operations.fetch.state=operation('error',{provider:'deepseek',reason:'UNKNOWN_PRIVATE_REASON',attempts:[{provider:'deepseek',ok:false,code:'UNKNOWN_PRIVATE_REASON'}]});
 const {ui}=await fixture(t,dto);assert.equal(ui.recentCalls.value[0].provider,'Tavily');assert.deepEqual(Array.from(ui.recentCalls.value[0].attempts,item=>item.provider),['DeepSeek','Tavily']);assert.match(ui.recentCalls.value[0].attempts[0].result,/余额不足/);assert.equal(ui.recentCalls.value[0].attempts[1].result,'成功');assert.equal(ui.recentCalls.value.length,1);assert.doesNotMatch(JSON.stringify(ui.recentCalls.value.map(item=>({detail:item.detail,attempts:item.attempts}))),/UNKNOWN_PRIVATE_REASON|SEARCH_BALANCE_REQUIRED/);
 for(const state of ['unconfigured','disabled','unverified','connected','unsupported','closed'])assert.equal(ui.operationReason(operation(state,{reason:'RAW_REASON'})),'');assert.equal(ui.operationReason(operation('error',{reason:'RAW_REASON'})),'调用失败，请检查配置或稍后重试。');
});

test('reactivation reads only status and leaves unsaved operation drafts intact',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='fetch-local';f.props.active=true;await nextTick();assert.equal(f.calls.at(-1).url,'/search/status');assert.equal(f.calls.at(-1).body,undefined);await settle(f.calls.at(-1),status({version:2}));assert.equal(f.ui.draft.value.apiKey,'fetch-local');assert.equal(f.calls.length,2);
});

test('legacy compatibility guard also rejects operation toggles without mutating local drafts',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='local';f.ui.acceptRead({schemaVersion:3,version:2});const count=f.calls.length;
 assert.equal(await f.ui.setOperationEnabled(false),false);assert.equal(f.calls.length,count);assert.equal(f.ui.draft.value.apiKey,'local');
});

function dragHarness(ui){
 const captures=new Set(),released=[],focused=[];
 const element={setPointerCapture:id=>captures.add(id),hasPointerCapture:id=>captures.has(id),releasePointerCapture:id=>{released.push(id);captures.delete(id);}};
 ui.orderElement.value={querySelectorAll:()=>ui.orderDraft.value.search.map((id,index)=>({dataset:{provider:id},getBoundingClientRect:()=>({top:index*64,height:64})})),querySelector:selector=>({focus:()=>focused.push(selector)})};
 const event=(patch={})=>({button:0,pointerId:7,currentTarget:element,preventDefault(){},...patch});
 return {event,element,captures,released,focused};
}

test('pointer drag handles matching IDs, commits only local order, and pointer cancel restores its snapshot',async t=>{
 const f=await fixture(t);select(f.ui,'search','tavily');const h=dragHarness(f.ui);
 f.ui.beginDrag(h.event({button:2}),'search','tavily');assert.equal(f.ui.dragging.value,undefined);
 f.ui.beginDrag(h.event(),'search','tavily');assert.equal(h.captures.has(7),true);
 f.ui.dragMove(h.event({pointerId:8,clientY:999}));assert.deepEqual(plain(f.ui.orderDraft.value.search),['tavily','deepseek']);
 f.ui.dragMove(h.event({clientY:999}));assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);assert(!Object.hasOwn(f.ui.orderDraft.value,'fetch'));
 f.ui.finishDrag(h.event());assert.equal(f.ui.dragging.value,undefined);assert.equal(h.captures.has(7),false);assert.equal(f.calls.length,1);
 f.ui.beginDrag(h.event(),'search','tavily');f.ui.dragMove(h.event({clientY:-1}));assert.deepEqual(plain(f.ui.orderDraft.value.search),['tavily','deepseek']);
 f.ui.finishDrag(h.event(),true);assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);assert.equal(f.calls.length,1);
});

test('keyboard sorting preserves the focused handle and respects boundaries, modifiers and busy mutations',async t=>{
 const f=await fixture(t);const h=dragHarness(f.ui);let prevented=0;
 const key=(value,id='tavily',patch={})=>f.ui.reorderKey({key:value,preventDefault:()=>prevented++,...patch},'search',id);
 key('ArrowUp');assert.deepEqual(plain(f.ui.orderDraft.value.search),['tavily','deepseek']);
 key('End');await nextTick();assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);assert.match(h.focused.at(-1),/search:tavily/);
 key('Home');await nextTick();assert.deepEqual(plain(f.ui.orderDraft.value.search),['tavily','deepseek']);
 key('ArrowDown','tavily',{altKey:true});key('Tab');assert.deepEqual(plain(f.ui.orderDraft.value.search),['tavily','deepseek']);assert.equal(prevented,3);
 await f.ui.moveProvider('deepseek',-1);const saving=f.ui.saveOrder();key('Home');f.ui.beginDrag(h.event(),'search','tavily');assert.equal(f.ui.dragging.value,undefined);assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);
 await receipt(f,saving,status({version:2,search:{order:['deepseek','tavily']}}));
});

test('a nonadvancing write receipt cannot confirm a provider save or clear its submitted credential',async t=>{
 const f=await fixture(t);select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='must-retain';f.ui.draft.value.enabled=true;
 const saving=f.ui.saveSearch();await settle(f.calls.at(-1),status({version:1,search:{order:['deepseek'],providers:[provider('deepseek',configured())]}}));
 assert.equal(await saving,false);assert.equal(f.ui.draft.value.apiKey,'must-retain');assert.equal(f.events.some(([name])=>name==='notice'),false);
});

test('a second pointer cannot replace the drag owner or its original cancellation snapshot',async t=>{
 const f=await fixture(t);const h=dragHarness(f.ui);
 f.ui.beginDrag(h.event(),'search','tavily');f.ui.dragMove(h.event({clientY:999}));
 f.ui.beginDrag(h.event({pointerId:8}),'search','deepseek');assert.equal(f.ui.dragging.value.pointerId,7);assert.equal(f.ui.dragging.value.id,'tavily');assert.equal(h.captures.has(8),false);
 f.ui.finishDrag(h.event({pointerId:8}),true);assert.equal(f.ui.dragging.value.pointerId,7);
 f.ui.cancelDrag();assert.equal(f.ui.dragging.value,undefined);assert.deepEqual(plain(f.ui.orderDraft.value.search),['tavily','deepseek']);assert.equal(h.captures.size,0);assert.equal(f.calls.length,1);
});

test('Escape cancels the active drag and restores its order without a persistence request',async t=>{
 const f=await fixture(t);const h=dragHarness(f.ui);let prevented=0;
 f.ui.beginDrag(h.event(),'search','tavily');f.ui.dragMove(h.event({clientY:999}));
 f.ui.reorderKey({key:'Escape',preventDefault:()=>prevented++},'search','tavily');
 assert.equal(prevented,1);assert.equal(f.ui.dragging.value,undefined);assert.deepEqual(plain(f.ui.orderDraft.value.search),['tavily','deepseek']);assert.equal(h.captures.size,0);assert.equal(f.calls.length,1);
});

test('visibility cancellation responds only to a hidden document, preserving visible drag state',async t=>{
 const document={hidden:false,addEventListener(){},removeEventListener(){}};
 const f=await fixture(t,status(),{globals:{document}});const h=dragHarness(f.ui);
 f.ui.beginDrag(h.event(),'search','tavily');f.ui.dragMove(h.event({clientY:999}));
 f.ui.visibilityChanged();assert.equal(f.ui.dragging.value.pointerId,7);assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);
 document.hidden=true;f.ui.visibilityChanged();assert.equal(f.ui.dragging.value,undefined);assert.deepEqual(plain(f.ui.orderDraft.value.search),['tavily','deepseek']);assert.equal(h.captures.size,0);assert.equal(f.calls.length,1);
});

test('active drag rejects every persistence action until pointerup without committing its interim order',async t=>{
 const f=await fixture(t,status({fetch:{providers:[],order:[]}}));select(f.ui,'search','deepseek');f.ui.draft.value.apiKey='local-key';f.ui.draft.value.enabled=true;const h=dragHarness(f.ui);
 f.ui.beginDrag(h.event(),'search','tavily');f.ui.dragMove(h.event({clientY:999}));assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);
 for(const action of [()=>f.ui.saveOrder(),()=>f.ui.saveSearch(),()=>f.ui.saveSearch(true),()=>f.ui.removeProvider('deepseek'),()=>f.ui.setOperationEnabled(false)])assert.equal(await action(),false);
 assert.equal(f.calls.length,1);assert.equal(f.ui.dragging.value.pointerId,7);assert.equal(f.ui.busy.value,false);assert.equal(f.ui.draft.value.apiKey,'local-key');
 f.ui.finishDrag(h.event());const saving=f.ui.saveOrder();expectWrite(f.calls[1],{operation:'search',action:'reorder',order:['deepseek','tavily'],expectedVersion:1});
 await receipt(f,saving,status({version:2,search:{order:['deepseek','tavily']},fetch:{providers:[],order:[]}}));
});

test('pointer capture belongs to the stable settings container rather than the reordered handle',async t=>{
 const f=await fixture(t);const h=dragHarness(f.ui),containerCaptures=new Set(),releases=[];
 Object.assign(f.ui.orderElement.value,{setPointerCapture:id=>containerCaptures.add(id),hasPointerCapture:id=>containerCaptures.has(id),releasePointerCapture:id=>{releases.push(id);containerCaptures.delete(id);}});
 const container=f.ui.orderElement.value;
 f.ui.beginDrag(h.event(),'search','tavily');assert.equal(f.ui.dragging.value.element,container);assert.equal(containerCaptures.has(7),true);assert.equal(h.captures.size,0);
 f.ui.dragMove(h.event({clientY:999}));assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);assert.equal(f.ui.dragging.value.element,container);assert.equal(containerCaptures.has(7),true);
 f.ui.finishDrag(h.event());assert.equal(f.ui.dragging.value,undefined);assert.deepEqual(releases,[7]);assert.equal(containerCaptures.size,0);assert.deepEqual(plain(f.ui.orderDraft.value.search),['deepseek','tavily']);assert.equal(f.calls.length,1);
});

test('search settings expose only the Client search editor',async t=>{
 const f=await fixture(t);
 assert.deepEqual(plain(f.ui.operationIds),['search']);
 assert.deepEqual(Object.keys(f.ui.drafts.value),['search']);
 const text=await readFile(new URL('../src/ui/components/SearchSettings.vue',import.meta.url),'utf8');
 assert.doesNotMatch(text,/网页抓取|打开 DSH|guiDisabled/);
});
