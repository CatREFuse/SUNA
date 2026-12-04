import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as sidebarNavigation from '../src/ui/sidebar-navigation.mjs';
import * as conversationState from '../src/ui/conversation-state.mjs';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import {parse,compileTemplate,compileScript} from '@vue/compiler-sfc';
import {parse as parseTemplate} from '@vue/compiler-dom';
import ts from 'typescript';
import * as Vue from 'vue';
import {renderToString} from '@vue/server-renderer';
import {channelConversationName,channelPlatformName} from '../src/core/channel-display.mjs';

const group={id:'conversation-id',channel:'onebot',title:'12345',kind:'group',participantIds:['role'],channelTarget:{platform:'qq',externalTargetId:'12345'},display:{channel:{platform:'qq',accountLabel:'账号名称',groupId:'12345',groupName:'真实群名'}}};
test('conversation list and accessible names use unified names and friendly platform/account labels',async t=>{
  const {ui}=await componentFixture(t,'components/ConversationList.vue',{scope:'channel',conversations:[group],characters:[{id:'role',name:'角色'}],selected:'',query:'',kind:'all',drafts:{},busyIds:[],errorIds:[],loading:false},{conversationState,modules:{'../sidebar-navigation.mjs':sidebarNavigation}});
  assert.equal(ui.conversationName(group),'真实群名');
  assert.equal(ui.channelDescription(group),'角色 · QQ · 账号名称');
  assert.equal(ui.conversationName({...group,title:'手动标题',channelTitleSource:'custom'}),'手动标题');
  assert.equal(ui.conversationName({...group,kind:'direct',display:{channel:{platform:'qq',peerId:'12345',peerName:'真实联系人'}}}),'真实联系人');
  assert.equal(ui.conversationName({...group,display:undefined}),'QQ 群聊（名称未获取）');
  assert.equal(ui.conversationName({...group,channel:'desktop',kind:'direct'}),'角色');
});
test('plugin channel selectors retain stable IDs as values while labels use readable names',async t=>{
  const {ui,props}=await componentFixture(t,'components/PluginConfigFields.vue',{schema:{target:{type:'channel-conversation'}},modelValue:{target:group.id},state:{characters:[],conversations:[group,{...group,id:'unknown',display:undefined}]}});
  const field=props.schema.target;
  assert.deepEqual(JSON.parse(JSON.stringify(ui.options('target',field))),[{value:'',label:'未选择'},{value:group.id,label:'真实群名'},{value:'unknown',label:'QQ 群聊（名称未获取）'}]);
  props.modelValue.target='deleted-private-channel-id';
  assert.equal(ui.options('target',field)[0].label,'会话不可用（当前值不可选）');
  assert.equal(ui.options('target',field)[0].value,'deleted-private-channel-id');
});
test('details context never presents fallback target IDs and keeps private names separate',async t=>{
  const {ui,props}=await componentFixture(t,'components/ConversationDetails.vue',{state:{characters:[],conversations:[group],activity:[],settings:{developerMode:false}},conversation:group,tab:'groups',active:false,overlayBlocked:false});
  assert.equal(ui.channelName.value,'真实群名');
  props.conversation={...group,display:undefined};await nextTick();
  assert.equal(ui.channelName.value,'QQ 群聊（名称未获取）');
  props.conversation={...group,kind:'direct',display:{channel:{platform:'qq',peerName:'真实联系人',groupName:'同号群'}}};await nextTick();
  assert.equal(ui.channelName.value,'真实联系人');
});
test('permission conversation choices distinguish duplicate readable names without exposing transport IDs',async t=>{
  const accountId='private-account-id',conversation={...group,channelTarget:{...group.channelTarget,accountId}};
  const {ui}=await componentFixture(t,'components/PermissionSettings.vue',{state:{settings:{},characters:[{id:'role',name:'角色'}],conversations:[conversation,{...conversation,id:'second-internal-id'},{...conversation,id:'unresolved-internal-id',display:undefined}]},characterId:'role',active:false});
  ui.accountId.value=accountId;await nextTick();const options=JSON.parse(JSON.stringify(ui.conversationOptions.value));
  assert.deepEqual(options.map(option=>option.value),['',group.id,'second-internal-id','unresolved-internal-id']);
  const known=options.slice(1,3).map(option=>option.label);assert.equal(new Set(known).size,2);assert.match(known[0],/真实群名.*群聊.*1/);assert.match(known[1],/真实群名.*群聊.*2/);assert.equal(options[3].label,'QQ 群聊（名称未获取）');
  assert.equal(options.some(option=>/private-account-id|conversation-id|second-internal-id|unresolved-internal-id|12345/.test(option.label)),false);
});
test('actual App header and ConversationTitle render only readable names with group-only editing',async()=>{
  const {descriptor}=parse(await fs.readFile(new URL('../src/ui/App.vue',import.meta.url),'utf8'));
  const findHeader=node=>node.tag==='header'&&node.props?.some(prop=>prop.name==='class'&&prop.value?.content==='chat-header')?node:(node.children??[]).map(findHeader).find(Boolean);
  const header=findHeader(parseTemplate(descriptor.template.content));assert.ok(header);
  const result=compileTemplate({source:header.loc.source,filename:'App.vue',id:'header-regression'});assert.deepEqual(result.errors,[]);
  function evaluateModule(content,require){const module={exports:{}};vm.runInNewContext(ts.transpileModule(content,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{module,exports:module.exports,require});return module.exports;}
  const headerRender=evaluateModule(result.code,()=>Vue).render;
  const titleDescriptor=parse(await fs.readFile(new URL('../src/ui/components/ConversationTitle.vue',import.meta.url),'utf8')).descriptor;
  const tooltip={props:['label'],setup:(props,{slots})=>()=>Vue.h('button',{'aria-label':props.label},slots.default?.())};
  const avatar={props:['person','markState'],setup:()=>()=>Vue.h('img',{'data-avatar':'CharacterAvatar',alt:''})};
  const title=evaluateModule(compileScript(titleDescriptor,{id:'title-regression',inlineTemplate:true}).content,name=>{if(name==='vue')return Vue;if(name==='../api')return {request(){throw Error('SSR must never write')}};if(name==='./WorkCard.vue')return {default:{render:()=>null}};if(name==='./WorkIndicator.vue')return {default:{render:()=>Vue.h('span','工作中')}};if(name==='./CharacterAvatar.vue')return {default:avatar};if(name==='./TooltipButton.vue')return {default:tooltip};throw Error(`Unexpected title dependency: ${name}`)}).default;
  // Evaluate the actual App computed expression, so regression coverage includes its wiring.
  const ast=ts.createSourceFile('App.ts',descriptor.scriptSetup.content,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
  let expression;for(const statement of ast.statements)if(ts.isVariableStatement(statement))for(const declaration of statement.declarationList.declarations)if(declaration.name.getText(ast)==='conversationName')expression=declaration.initializer.getText(ast);
  assert.ok(expression);
  async function render(current){
    const participants=[{name:'内部角色'}],workspace={scope:current.channel==='desktop'?'desktop':'channel'};
    const conversationName=vm.runInNewContext(expression,{computed:Vue.computed,current:Vue.ref(current),participants:Vue.ref(participants),workspace,channelConversationName}).value;
    const app=Vue.createSSRApp({render:headerRender,setup:()=>({current,participants,headingPerson:participants[0],headingWork:[],workspace,panelVisible:false,designPreview:false,conversationName,personMarkState:()=> 'idle'})});
    app.component('TooltipButton',tooltip);app.component('ConversationTitle',title);
    for(const name of ['CharacterAvatar','ChannelConversationAvatar'])app.component(name,{render:()=>Vue.h('img',{'data-avatar':name})});
    app.config.warnHandler=()=>{};return renderToString(app);
  }
  function heading(html,name){
    assert.match(html,/<button[^>]*class="conversation-heading"[^>]*>/);
    assert.ok(html.includes(`<span class="conversation-name">${name}</span>`),'title pill exposes its readable name');
    assert.equal((html.match(/data-avatar="CharacterAvatar"/g)??[]).length,1,'one compact title avatar, no repeated member details');
    assert.doesNotMatch(html,/<h1|12345|conversation-id|participant-line|aria-label="undefined"/);
  }
  const direct=await render({...group,version:1,kind:'direct',display:{channel:{platform:'qq',peerId:'12345',peerName:'真实联系人'}}});
  heading(direct,'真实联系人');assert.doesNotMatch(direct,/修改群聊名字/);
  const namedGroup=await render({...group,version:1});heading(namedGroup,'真实群名');assert.match(namedGroup,/aria-label="修改群聊名字"/);
  const unknownGroup=await render({...group,display:undefined,version:1});heading(unknownGroup,'QQ 群聊（名称未获取）');assert.match(unknownGroup,/aria-label="修改群聊名字"/);
  const desktop=await render({...group,channel:'desktop',kind:'direct',version:1});heading(desktop,'内部角色');assert.doesNotMatch(desktop,/修改群聊名字/);
});
