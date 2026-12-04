import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import * as Vue from 'vue';
import {parse,compileTemplate} from '@vue/compiler-sfc';
import {renderToString} from '@vue/server-renderer';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as conversationState from '../src/ui/conversation-state.mjs';

async function details(t,{layout='vertical',developerMode=true,tab='logs',collapsed={},conversation}={}){
 const updates=[];
 return componentFixture(t,'components/ConversationDetails.vue',{
  state:{characters:[],conversations:[],activity:[],settings:{developerMode}},
  conversation:conversation??{id:'group',kind:'group',channel:'desktop',participantIds:[]},
  tab,active:true,overlayBlocked:false,preferences:{layout,collapsed,perRound:true,open:true},
  'onUpdate:preferences':value=>updates.push(value),
 },{modules:{'../conversation-state.mjs':conversationState}});
}
async function rendered(f){
 const source=await fs.readFile(new URL('../src/ui/components/ConversationDetails.vue',import.meta.url),'utf8');
 const {descriptor}=parse(source),compiled=compileTemplate({source:descriptor.template.content,filename:'ConversationDetails.vue',id:'composition'});
 assert.deepEqual(compiled.errors,[]);
 const code=ts.transpileModule(compiled.code,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,module={exports:{}};
 vm.runInNewContext(code,{module,exports:module.exports,require:()=>Vue});
 const app=Vue.createSSRApp({props:['state','conversation','tab','active','overlayBlocked','preferences'],setup:()=>({...f.ui}),render:module.exports.render},f.props);
 for(const name of ['Icon','CharacterAvatar','PetRenderer','GroupSchedulerControls'])app.component(name,{render:()=>Vue.h('span')});
 app.component('ChannelReplyControls',{props:['conversation','active'],render(){return Vue.h('div',{'data-channel-reply':this.conversation.id,'data-active':String(this.active)})}});
 app.component('PermissionSettings',{props:['conversationId','characterId','active'],render(){return Vue.h('div',{'data-scope':this.conversationId,'data-role':this.characterId,'data-active':String(this.active)})}});
 app.component('FixedClip',{inheritAttrs:false,props:['open','axis','width','height','collapsedSize'],render(){return Vue.h('section',this.$attrs,this.$slots.default?.({presented:true}));}});
 app.component('TooltipButton',{inheritAttrs:false,props:['label'],render(){return Vue.h('button',{'aria-label':this.label,...this.$attrs});}});
 app.component('ConversationUsageDashboard',{props:['showTurnUsage'],render(){return Vue.h('div',{'data-usage-marker':String(this.showTurnUsage)},'每轮消耗');}});
 app.component('ConversationObservability',{render:()=>Vue.h('div',{'data-log-marker':'true'})});
 app.config.warnHandler=()=>{};
 return renderToString(app);
}

function ancestry(html,attribute){
 const ast=parse(`<template>${html}</template>`).descriptor.template.ast;
 let found;
 function visit(node,parents=[]){
  if(node.type===1&&node.props?.some(prop=>prop.type===6&&prop.name===attribute))found=[...parents,node];
  for(const child of node.children??[])visit(child,[...parents,node]);
 }
 visit(ast);return found;
}
function hasClass(node,name){return node.props?.some(prop=>prop.type===6&&prop.name==='class'&&prop.value?.content.split(/\s+/).includes(name));}


test('usage controls and log content exist only once, inside the log tab panel',async t=>{const f=await details(t);const html=await rendered(f),path=ancestry(html,'data-usage-marker');assert.ok(path.some(n=>hasClass(n,'details-logs')));assert.equal((html.match(/data-usage-marker/g)??[]).length,1);assert.ok(html.indexOf('data-usage-marker')<html.indexOf('data-log-marker'));assert.ok(html.includes('data-usage-marker="true"'));assert.ok(html.includes('role="tablist"'));assert.ok(html.includes('role="tabpanel"'));assert.equal(html.includes('侧栏布局'),false);});
test('disabling developer mode removes the complete log subtree',async t=>{const f=await details(t,{developerMode:false});const html=await rendered(f);assert.equal(html.includes('data-usage-marker'),false);assert.equal(html.includes('data-log-marker'),false);assert.equal(f.ui.available('logs'),false);});
test('closed panels stay inert and the opener can return focus to the selected visible tab',async t=>{const f=await details(t,{tab:'details'});const html=await rendered(f);assert.ok(html.includes('aria-label="关闭侧栏"'));const path=ancestry(html,'data-log-marker');assert.ok(path.some(n=>hasClass(n,'details-logs')&&n.props.some(p=>p.type===6&&p.name==='inert')));const selectors=[],focused=[];f.ui.panel.value={querySelector(selector){selectors.push(selector);return{focus:options=>focused.push(options)}}};f.ui.focusSelectedTab();assert.deepEqual(selectors,['[role=tab][aria-selected=true]']);assert.equal(focused.length,1);assert.equal(focused[0].preventScroll,true);f.ui.panel.value=undefined;assert.doesNotThrow(()=>f.ui.focusSelectedTab());});

test('Channel templates mount the reply control for both conversation kinds inside their scoped settings panel',async t=>{
 for(const kind of ['direct','group']){
  const f=await details(t,{tab:'settings',conversation:{id:'channel-'+kind,title:'当前频道',channel:'onebot',kind,participantIds:['a'],scheduler:{enabled:false}}});
  f.props.state.characters=[{id:'a',name:'角色'}];
  await Vue.nextTick();
  const html=await rendered(f),path=ancestry(html,'data-channel-reply');
  assert.equal((html.match(/data-channel-reply/g)??[]).length,1);
  assert.ok(path.some(node=>hasClass(node,'details-content')));
  assert.ok(html.includes('data-scope="channel-'+kind+'"'));
  assert.equal(html.includes('动态</button>'),false);
 }
});
