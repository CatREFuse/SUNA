import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import * as Vue from 'vue';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import {parse,compileTemplate} from '@vue/compiler-sfc';
import ts from 'typescript';
import {renderToString} from '@vue/server-renderer';
import {componentFixture,settle} from './vue-setup-fixture.mjs';

const plain=value=>JSON.parse(JSON.stringify(value));
const tool=(patch={})=>({id:'extension:random-id',name:'Future Native Tool',description:'Discovered dynamically',configuredEnabled:false,effectiveEnabled:false,registered:true,available:true,...patch});
const snapshot=(patch={})=>({version:3,targetId:'fixture-target',generation:'fixture-generation',catalogRevision:'catalog-7',status:'connected',tools:[tool()],...patch});
const runtime=(patch={})=>({ok:true,status:'connected',mode:'bundled',version:'fixture-v1',...patch});
async function fixture(t,{native=true,active=false,disabled=false,developer=false,runtimeStatus=runtime()}={}){
 const writes=[];const f=await componentFixture(t,'components/RuntimeNativeTools.vue',{active,disabled,developer,runtime:runtimeStatus},{window:{sandbook:native?{setRuntimeNativeTools:body=>new Promise((resolve,reject)=>writes.push({body,resolve,reject}))}:undefined}});
 return {...f,writes};
}
async function load(f,next=snapshot()){const pending=f.ui.load();await settle(f.calls.at(-1),next);assert.equal(await pending,true);}

test('native tools use the runtime directory dynamically and filter by discovered name or description',async t=>{
 const f=await fixture(t);assert.equal(f.calls.length,0);await load(f,snapshot({tools:[tool(),tool({id:'second-unique',name:'Another SDK Tool',description:'Searchable description'})]}));assert.deepEqual(f.calls.map(call=>({url:call.url,body:call.body})),[{url:'/runtime/native-tools',body:undefined}]);assert.deepEqual(plain(f.ui.tools.value).map(item=>item.id),['extension:random-id','second-unique']);
 f.ui.query.value='searchable';assert.deepEqual(f.ui.tools.value.map(item=>item.id),['second-unique']);f.ui.query.value='future';assert.equal(f.ui.tools.value[0].name,'Future Native Tool');f.ui.query.value='unknown';assert.equal(f.ui.tools.value.length,0);assert.equal(f.writes.length,0);
});

test('disconnected, unsupported, unavailable and connected empty catalogs remain distinct without runtime start requests',async t=>{
 for(const [status,label]of [['disconnected','DSH 未连接'],['unsupported','当前 DSH 不支持原生工具管理'],['unavailable',undefined],['connected','']]){
  const f=await fixture(t);await load(f,snapshot({status,tools:[]}));if(label===undefined)assert.ok(f.ui.statusLabel.value);else assert.equal(f.ui.statusLabel.value,label);assert.equal(f.ui.state.value.status,status);assert.equal(f.ui.state.value.tools.length,0);assert.equal(f.ui.connected.value,status==='connected');assert.equal(f.calls.length,1);assert.equal(f.writes.length,0);
 }
 const f=await fixture(t);const reading=f.ui.load();f.calls[0].reject(new Error('catalog network failure'));assert.equal(await reading,false);assert.equal(f.ui.state.value,undefined);assert.match(f.ui.error.value,/catalog network failure/);assert.equal(f.calls.length,1);
});

test('configured switch and effective execution state remain distinct and unavailable tools may only be disabled',async t=>{
 const f=await fixture(t);const off=tool({configuredEnabled:false,effectiveEnabled:true}),on=tool({id:'on',configuredEnabled:true,effectiveEnabled:false});await load(f,snapshot({tools:[off,on]}));assert.equal(f.ui.toolStatus(off),'已关闭，仍在生效');assert.equal(f.ui.toolStatus(on),'已启用，尚未生效');
 const unavailable=tool({available:false,registered:false});assert.equal(f.ui.canChange(unavailable),false);assert.equal(await f.ui.change(unavailable,true),false);assert.equal(f.writes.length,0);
 const configured=tool({available:false,configuredEnabled:true,effectiveEnabled:false});assert.equal(f.ui.canChange(configured),true);const saving=f.ui.change(configured,false);assert.equal(f.writes[0].body.changes[0].enabled,false);f.writes[0].resolve(snapshot({version:4,tools:[{...configured,configuredEnabled:false}]}));assert.equal(await saving,true);assert.equal(f.ui.canChange(f.ui.state.value.tools[0]),false);
});

test('native changes bind CAS version, runtime target, generation and catalog and are not optimistic',async t=>{
 const f=await fixture(t);await load(f);const before=plain(f.ui.state.value),saving=f.ui.change(f.ui.state.value.tools[0],true);assert.deepEqual(plain(f.writes[0].body),{expectedVersion:3,targetId:'fixture-target',generation:'fixture-generation',catalogRevision:'catalog-7',changes:[{id:'extension:random-id',enabled:true}]});assert.deepEqual(plain(f.ui.state.value),before);assert.equal(f.ui.pending.value,true);
 assert.equal(await f.ui.change(f.ui.state.value.tools[0],true),false);assert.equal(await f.ui.load(),false);assert.equal(f.writes.length,1);assert.equal(f.calls.length,1);
 f.writes[0].resolve(snapshot({version:4,tools:[tool({configuredEnabled:true,effectiveEnabled:false})]}));assert.equal(await saving,true);assert.equal(f.ui.state.value.version,4);assert.equal(f.ui.state.value.tools[0].configuredEnabled,true);assert.equal(f.ui.state.value.tools[0].effectiveEnabled,false);assert.equal(f.ui.pending.value,false);assert.equal(f.events.filter(event=>event[0]==='refresh').length,1);
});

test('failed native CAS leaves prior configuration intact and permits an explicit fresh read',async t=>{
 const f=await fixture(t);await load(f);const before=plain(f.ui.state.value),saving=f.ui.change(f.ui.state.value.tools[0],true);f.writes[0].reject(new Error('VERSION_CONFLICT'));assert.equal(await saving,false);assert.deepEqual(plain(f.ui.state.value),before);assert.equal(f.ui.pending.value,false);assert.match(f.ui.error.value,/VERSION_CONFLICT/);assert.equal(f.calls.length,1);
 await load(f,snapshot({version:5}));assert.equal(f.ui.error.value,'');assert.equal(f.ui.state.value.version,5);
});

test('browser-only contexts cannot write and disconnected or disabled contexts cannot enable or start runtime',async t=>{
 const browser=await fixture(t,{native:false});await load(browser);assert.equal(browser.ui.writable.value,false);assert.equal(browser.ui.canChange(browser.ui.state.value.tools[0]),false);assert.equal(await browser.ui.change(browser.ui.state.value.tools[0],true),false);assert.equal(browser.calls.length,1);
 const unavailable=await fixture(t,{runtimeStatus:runtime({ok:false,status:'stopped'})});await load(unavailable);assert.equal(unavailable.ui.connected.value,false);assert.equal(await unavailable.ui.change(unavailable.ui.state.value.tools[0],true),false);assert.equal(unavailable.writes.length,0);
 const disabled=await fixture(t,{active:true,disabled:true});assert.equal(disabled.calls.length,0);assert.equal(await disabled.ui.load(),false);disabled.props.disabled=false;await nextTick();assert.equal(disabled.calls.length,1);await settle(disabled.calls[0],snapshot());
});

for(const field of ['targetId','generation'])test(`a write receipt from a different ${field} is rejected and requires fresh catalog state`,async t=>{
 const f=await fixture(t);await load(f);const saving=f.ui.change(f.ui.state.value.tools[0],true);f.writes[0].resolve(snapshot({[field]:'different-instance',tools:[tool({configuredEnabled:true})]}));assert.equal(await saving,false);assert.equal(f.ui.state.value,undefined);assert.match(f.ui.error.value,/实例已改变/);assert.equal(f.events.filter(event=>event[0]==='refresh').length,0);
});

test('late reads cannot overwrite a deactivated component or a new runtime identity',async t=>{
 const f=await fixture(t,{active:true});assert.equal(f.calls.length,1);f.props.active=false;await nextTick();await settle(f.calls[0],snapshot());assert.equal(f.ui.state.value,undefined);assert.equal(f.ui.pending.value,false);
 f.props.active=true;await nextTick();assert.equal(f.calls.length,2);f.props.runtime=runtime({version:'fixture-v2'});await nextTick();assert.equal(f.calls.length,3);await settle(f.calls[2],snapshot({generation:'new-generation'}));await settle(f.calls[1],snapshot());assert.equal(f.ui.state.value.generation,'new-generation');assert.equal(f.ui.pending.value,false);
});

test('runtime identity changes during a write discard the receipt and refresh only after the pending write settles',async t=>{
 const f=await fixture(t,{active:true});await settle(f.calls[0],snapshot());const saving=f.ui.change(f.ui.state.value.tools[0],true);f.props.runtime=runtime({version:'fixture-v2'});await nextTick();assert.equal(f.ui.state.value,undefined);assert.equal(f.ui.pending.value,true);assert.equal(f.calls.length,1);
 f.writes[0].resolve(snapshot({version:4,tools:[tool({configuredEnabled:true})]}));assert.equal(await saving,false);assert.equal(f.calls.length,2);assert.equal(f.events.filter(event=>event[0]==='refresh').length,0);await settle(f.calls[1],snapshot({generation:'new-generation',version:8}));assert.equal(f.ui.state.value.generation,'new-generation');assert.equal(f.ui.pending.value,false);
});

test('deactivation during writes blocks stale updates and waits for activation before rereading',async t=>{
 const f=await fixture(t,{active:true});await settle(f.calls[0],snapshot());const saving=f.ui.change(f.ui.state.value.tools[0],true);f.props.active=false;await nextTick();f.writes[0].resolve(snapshot({version:4,tools:[tool({configuredEnabled:true})]}));assert.equal(await saving,false);assert.equal(f.ui.state.value,undefined);assert.equal(f.calls.length,1);f.props.active=true;await nextTick();assert.equal(f.calls.length,2);await settle(f.calls[1],snapshot({version:8}));assert.equal(f.ui.state.value.version,8);
});


async function renderTools(ui,props){
 const {descriptor}=parse(await fs.readFile(new URL('../src/ui/components/RuntimeNativeTools.vue',import.meta.url),'utf8'));const result=compileTemplate({source:descriptor.template.content,filename:'RuntimeNativeTools.vue',id:'native-tools'});assert.deepEqual(result.errors,[]);
 const compiled=ts.transpileModule(result.code,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,module={exports:{}};vm.runInNewContext(compiled,{module,exports:module.exports,require:()=>Vue});
 const app=Vue.createSSRApp({props:['active','runtime','disabled','developer'],render:module.exports.render,setup:()=>({...ui})},props);app.component('Icon',{render:()=>Vue.h('span')});app.component('ToggleSwitch',{props:['modelValue','disabled'],render(){return Vue.h('button',{'data-configured':String(this.modelValue),disabled:this.disabled});}});app.config.warnHandler=()=>{};return renderToString(app);
}

for(const status of ['disconnected','unsupported','unavailable'])test(`${status} tools remain visible and permit only explicit withdrawal of configured permissions`,async t=>{
 const f=await fixture(t,{runtimeStatus:runtime({ok:false,status:'stopped'})});const configured=tool({configuredEnabled:true,effectiveEnabled:false,available:false}),unconfigured=tool({id:'off-tool',name:'Off Tool',configuredEnabled:false,effectiveEnabled:false,available:true});await load(f,snapshot({status,tools:[configured,unconfigured]}));
 const html=await renderTools(f.ui,f.props);assert.ok(html.includes('Future Native Tool'));assert.ok(html.includes('Off Tool'));assert.ok(html.includes('data-configured="true"'));assert.equal(f.ui.canChange(configured),true);assert.equal(f.ui.canChange(unconfigured),false);assert.equal(await f.ui.change(unconfigured,true),false);assert.equal(f.writes.length,0);
 const before=plain(f.ui.state.value),saving=f.ui.change(configured,false);assert.deepEqual(plain(f.writes[0].body),{expectedVersion:3,targetId:'fixture-target',generation:'fixture-generation',catalogRevision:'catalog-7',changes:[{id:configured.id,enabled:false}]});assert.deepEqual(plain(f.ui.state.value),before);
 f.writes[0].resolve(snapshot({status,version:4,tools:[{...configured,configuredEnabled:false},unconfigured]}));assert.equal(await saving,true);assert.equal(f.ui.state.value.tools[0].configuredEnabled,false);assert.equal(f.ui.canChange(f.ui.state.value.tools[0]),false);assert.equal(await f.ui.change(f.ui.state.value.tools[0],true),false);assert.equal(f.writes.length,1);assert.equal(f.calls.length,1);
});

test('offline withdrawal preserves null generation and catalog bindings through native CAS confirmation',async t=>{
 const f=await fixture(t,{runtimeStatus:runtime({ok:false,status:'stopped'})});const configured=tool({configuredEnabled:true,effectiveEnabled:false,available:false});await load(f,snapshot({status:'disconnected',generation:null,catalogRevision:null,tools:[configured]}));
 const saving=f.ui.change(f.ui.state.value.tools[0],false);assert.deepEqual(plain(f.writes[0].body),{expectedVersion:3,targetId:'fixture-target',generation:null,catalogRevision:null,changes:[{id:configured.id,enabled:false}]});assert.equal(f.ui.state.value.tools[0].configuredEnabled,true);
 f.writes[0].resolve(snapshot({status:'disconnected',version:4,generation:null,catalogRevision:null,tools:[{...configured,configuredEnabled:false}]}));assert.equal(await saving,true);assert.equal(f.ui.state.value.version,4);assert.equal(f.ui.state.value.generation,null);assert.equal(f.ui.state.value.catalogRevision,null);assert.equal(f.ui.state.value.tools[0].configuredEnabled,false);
});


test('unavailable tool reasons describe actual capabilities without exposing raw codes in normal UI',async t=>{
 const f=await fixture(t);await load(f,snapshot({tools:[
  tool({id:'ui',available:false,reason:'native.ui_backend_unavailable'}),
  tool({id:'host',available:false,reason:'native.host_management_unavailable'}),
  tool({id:'unknown',available:false,reason:'native.future_capability_unavailable'}),
 ]}));
 const html=await renderTools(f.ui,f.props);
 assert.ok(html.includes('当前运行环境不支持此工具的界面交互。'));
 assert.ok(html.includes('当前运行环境不支持管理 DSH 服务或插件。'));
 assert.ok(html.includes('工具不可用'));
 assert.equal(html.includes('native.'),false);
 assert.equal(html.includes('开发者详情'),false);
 assert.equal(f.ui.canChange(f.ui.state.value.tools[0]),false);
 assert.equal(f.writes.length,0);
});

test('developer details disclose the original reason while preserving friendly copy and escaping unknown input',async t=>{
 const f=await fixture(t,{developer:true});const reason='native.future_<script>unavailable</script>';
 await load(f,snapshot({tools:[tool({available:false,reason})]}));
 const html=await renderTools(f.ui,f.props);
 assert.ok(html.includes('工具不可用'));
 assert.ok(html.includes('<summary>开发者详情</summary>'));
 assert.ok(html.includes('native.future_&lt;script&gt;unavailable&lt;/script&gt;'));
 assert.equal(html.includes('<script>'),false);
 assert.equal(html.includes('<details open'),false);
 assert.equal(f.writes.length,0);
});

test('reason mappings cover the actual native catalog and policy codes with safe unknown fallback',async t=>{
 const f=await fixture(t);
 const sources=await Promise.all(['../plugins/suna-dsh/native-tools.mjs','../plugins/suna-dsh/native-preset.mjs','../src/runtime/native-tools-policy.mjs','../src/runtime/dsh-runtime.mjs'].map(file=>fs.readFile(new URL(file,import.meta.url),'utf8')));
 const codes=new Set(sources.flatMap(source=>[...source.matchAll(/['"](native\.[a-z_]+|BRIDGE_UNSUPPORTED|BRIDGE_NATIVE_AUTH_UNSUPPORTED|RUNTIME_DISCONNECTED|TOOL_NOT_REGISTERED)['"]/g)].map(match=>match[1])));
 assert.ok(codes.size>=23);
 for(const code of codes){const copy=f.ui.toolReason(code);assert.notEqual(copy,'工具不可用',code);assert.equal(copy.includes(code),false,code);}
 assert.equal(f.ui.toolReason('toString'),'工具不可用');assert.equal(f.ui.toolReason('unknown'),'工具不可用');
});

test('only a connected registered and available Harness web_fetch appears as a fetch option',async t=>{
 const f=await fixture(t);
 const fetchTool=tool({id:'native:web_fetch',name:'web_fetch'});
 const legacy=tool({id:'native:webfetch',name:'webfetch'});
 for(const [status,tools,visible] of [
   ['connected',[],false],['connected',[legacy],false],
   ['connected',[{...fetchTool,registered:false}],false],
   ['connected',[{...fetchTool,available:false}],false],
   ['connected',[fetchTool],true],['disconnected',[fetchTool,legacy],false]
 ]){
   await load(f,snapshot({status,tools}));
   const html=await renderTools(f.ui,f.props);
   assert.equal(html.includes('web_fetch'),visible);
   assert(!html.includes('webfetch'));
 }
});
