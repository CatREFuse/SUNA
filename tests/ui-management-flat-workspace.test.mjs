import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import {parse,compileScript} from '@vue/compiler-sfc';
import {parse as parseTemplate} from '@vue/compiler-dom';
import * as Vue from 'vue';
import postcss from 'postcss';

const source=await readFile(new URL('../src/ui/components/ManagementWorkspace.vue',import.meta.url),'utf8'),descriptor=parse(source).descriptor;
function evaluate(code,require){const module={exports:{}};vm.runInNewContext(ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,{module,exports:module.exports,require});return module.exports;}
const settings=evaluate(await readFile(new URL('../src/ui/settings-navigation.ts',import.meta.url),'utf8'),name=>{throw Error(`Unexpected settings navigation dependency: ${name}`)});
const Icon={props:['name','size'],setup:props=>()=>Vue.h('svg',{'data-icon':props.name,width:props.size,height:props.size,'aria-hidden':'true'})};
const TooltipButton={props:['label','icon'],setup:props=>()=>Vue.h('button',{'aria-label':props.label,type:'button'})};
const component=evaluate(compileScript(descriptor,{id:'flat-workspace',inlineTemplate:true}).content,name=>{if(name==='vue')return Vue;if(name==='../settings-navigation')return settings;if(name==='./Icon.vue')return {__esModule:true,default:Icon};if(name==='./TooltipButton.vue')return {__esModule:true,default:TooltipButton};throw Error(`Unexpected workspace import: ${name}`)}).default;
const tick=async()=>{await Vue.nextTick();await Vue.nextTick()};
function descendants(node,predicate,result=[]){if(predicate(node))result.push(node);for(const child of node.children??[])descendants(child,predicate,result);return result;}
async function fixture(t,initial={}){
 const events=[],scrolls=[],focuses=[],props=Vue.reactive({section:'characters',settingsPage:'appearance',nativeMac:false,...initial});
 function element(tag){return Vue.markRaw({tag,props:{},children:[],parent:null,text:'',get textContent(){return this.text+this.children.map(child=>child.textContent??child.text??'').join('')},querySelector(selector){assert.equal(selector,'[aria-current=page]');return descendants(this,node=>node.props?.['aria-current']==='page')[0]??null},scrollIntoView(options){scrolls.push({node:this,id:this.props.id,options,section:props.section,settingsPage:props.settingsPage})},focus(){focuses.push(this)}});}
 const renderer=Vue.createRenderer({createElement:element,createText:text=>({text}),createComment:text=>({comment:text}),insert(child,parent,anchor){if(child.parent){const old=child.parent.children.indexOf(child);if(old>=0)child.parent.children.splice(old,1)}child.parent=parent;const at=anchor?parent.children.indexOf(anchor):-1;if(at<0)parent.children.push(child);else parent.children.splice(at,0,child)},remove(child){const at=child.parent?.children.indexOf(child)??-1;if(at>=0)child.parent.children.splice(at,1)},setText(node,text){node.text=text},setElementText(node,text){node.text=text;node.children=[]},parentNode:node=>node.parent,nextSibling(node){return node.parent?.children[node.parent.children.indexOf(node)+1]},patchProp(node,key,old,value){node.props[key]=value},setScopeId(){}});
 const root=element('root'),draft=Vue.ref('尚未保存的修改');let draftMounts=0;
 const Draft={setup(){draftMounts++;return()=>Vue.h('input',{value:draft.value})}};
 const app=renderer.createApp({setup:()=>()=>Vue.h(component,{...props,onNavigate:id=>events.push(['navigate',id]),onSettings:id=>events.push(['settings',id]),onConversation:()=>events.push(['conversation'])},{default:()=>Vue.h(Draft)})});
 app.mount(root);t.after(()=>app.unmount());await tick();
 const nodes=predicate=>descendants(root,predicate),nav=nodes(node=>node.tag==='nav')[0],buttons=()=>descendants(nav,node=>node.tag==='button');
 function click(node){assert.ok(node);for(const handler of Array.isArray(node.props.onClick)?node.props.onClick:[node.props.onClick]){assert.equal(typeof handler,'function');handler({})}}
 return {root,props,events,scrolls,focuses,nodes,nav,buttons,click,draft,get draftMounts(){return draftMounts}};
}

test('actual workspace renders three management pages and eleven shared settings in one navigation, without brand or generic settings',async t=>{
 const f=await fixture(t),buttons=f.buttons();assert.equal(buttons.length,14);assert.deepEqual(buttons.slice(0,3).map(button=>button.textContent),['角色','频道','插件']);assert.deepEqual(buttons.slice(3).map(button=>button.textContent),Array.from(settings.settingsPages,page=>page.label));
 assert.equal(f.nodes(node=>node.props?.class==='management-brand').length,0);assert.equal(buttons.some(button=>button.textContent==='设置'),false);assert.equal(f.root.textContent.includes('沙之书'),false);
 assert.equal(f.nodes(node=>node.tag==='nav').length,1);assert.equal(f.nav.props['aria-label'],'管理与设置');
 for(let i=0;i<3;i++)f.click(buttons[i]);for(let i=3;i<buttons.length;i++)f.click(buttons[i]);
 assert.deepEqual(f.events,[['navigate','characters'],['navigate','channels'],['navigate','plugins'],...Array.from(settings.settingsPages,page=>['settings',page.id])]);
 f.click(f.nodes(node=>node.tag==='button'&&node.props['aria-label']==='打开对话窗口')[0]);assert.deepEqual(f.events.at(-1),['conversation']);
 assert.equal(f.buttons().filter(button=>button.props['aria-current']==='page')[0].textContent,'角色','click emits intent; parent acceptance owns highlight');assert.equal(f.focuses.length,0);
});

test('external settings selection updates real ids and nearest scroll without focusing or remounting content',async t=>{
 const f=await fixture(t);f.scrolls.length=0;const content=f.nodes(node=>node.props?.class==='management-content')[0],input=f.nodes(node=>node.tag==='input')[0];f.draft.value='保留编辑';
 f.props.section='settings';f.props.settingsPage='developer';await tick();let selected=f.buttons().filter(button=>button.props['aria-current']==='page');assert.equal(selected.length,1);assert.equal(selected[0].props.id,'management-settings-developer-nav');assert.equal(selected[0].props['aria-controls'],'settings-general');
 assert.ok(f.scrolls.length>0);assert.ok(f.scrolls.every(entry=>entry.node===selected[0]&&entry.options.block==='nearest'&&entry.options.inline==='nearest'));assert.equal(f.focuses.length,0);
 f.scrolls.length=0;f.props.settingsPage='appearance';f.props.settingsPage='prompts';await tick();selected=f.buttons().filter(button=>button.props['aria-current']==='page');assert.equal(selected.length,1);assert.equal(selected[0].props.id,'management-settings-prompts-nav');assert.equal(selected[0].props['aria-controls'],'settings-prompts');assert.ok(f.scrolls.every(entry=>entry.node===selected[0]),'rapid external targets scroll only to the committed current page');
 f.props.section='plugins';await tick();assert.equal(f.buttons().filter(button=>button.props['aria-current']==='page')[0].textContent,'插件');assert.equal(f.draftMounts,1);assert.equal(f.nodes(node=>node.props?.class==='management-content')[0],content);assert.equal(f.nodes(node=>node.tag==='input')[0],input);assert.equal(input.props.value,'保留编辑');assert.equal(f.focuses.length,0);
});

test('all shared settings aria-controls point to actual SettingsView panel ids and unrelated props do not scroll selection',async t=>{
 const f=await fixture(t,{section:'settings',settingsPage:'appearance'});
 const view=parse(await readFile(new URL('../src/ui/views/SettingsView.vue',import.meta.url),'utf8')).descriptor;
 function staticIds(node,result=[]){for(const prop of node.props??[])if(prop.type===6&&prop.name==='id'&&prop.value)result.push(prop.value.content);for(const child of node.children??[])staticIds(child,result);return result;}
 const ids=new Set(staticIds(parseTemplate(view.template.content)));
 assert.equal(settings.settingsPages.length,11);assert.equal(new Set(settings.settingsPages.map(page=>page.id)).size,11);
 for(const button of f.buttons().slice(3)){assert.ok(ids.has(button.props['aria-controls']),`real panel exists for ${button.props.id}`);assert.ok(button.props.id.startsWith('management-settings-'))}
 f.scrolls.length=0;f.props.developerMode=true;await tick();assert.equal(f.scrolls.length,0,'scalar watcher is independent of unrelated snapshot props');assert.equal(f.focuses.length,0);
});

test('bounded navigation owns scrolling while footer and native drag space remain outside it',async t=>{
 const f=await fixture(t,{nativeMac:true}),footer=f.nodes(node=>node.tag==='footer')[0],aside=f.nodes(node=>node.tag==='aside')[0];assert.equal(footer.parent,aside);assert.notEqual(footer.parent,f.nav);assert.equal(f.nodes(node=>node.props?.class==='management-drag-space')[0].parent,aside);
 const css=postcss.parse(descriptor.styles.map(style=>style.content).join('\n'));
 const declarations=selector=>{const result={};css.walkRules(rule=>{if(rule.selector===selector&&!rule.parent.type.includes('atrule'))for(const declaration of rule.nodes??[])if(declaration.type==='decl')result[declaration.prop]=declaration.value});return result};
 const nav=declarations('.management-navigation nav'),footerCss=declarations('.management-footer'),drag=declarations('.management-drag-space'),nativeDrag=declarations('.native-management .management-drag-space');
 assert.equal(nav.flex,'1');assert.equal(nav['min-height'],'0');assert.equal(nav['overflow-y'],'auto');assert.equal(nav['overflow-x'],'hidden');assert.equal(footerCss.flex,'none');assert.equal(footerCss['margin-top'],'auto');assert.equal(drag.height,'20px');assert.equal(nativeDrag.height,'52px');
 assert.equal(declarations('.native-management.management-workspace,.native-management .management-navigation').background,'transparent','existing native material remains exposed');
 f.props.section='settings';f.props.settingsPage='developer';await tick();assert.equal(f.nodes(node=>node.tag==='footer')[0],footer);assert.equal(f.focuses.length,0);
});
