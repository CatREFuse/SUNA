import * as outgoingStatus from '../src/ui/outgoing-message-status.mjs';
import * as localRoleUi from '../src/ui/local-role-ui.mjs';
import * as replyMotion from '../src/ui/reply-motion.mjs';
import * as directInputState from '../src/ui/direct-input-state.mjs';
import * as sendTokens from '../src/ui/send-motion-tokens.mjs';
import * as schedulerProjection from '../src/ui/channel-scheduler-projection.mjs';
import * as hookMessageUi from '../src/ui/hook-message-ui.mjs';
/** Real compiled Vue render host; records insertion attributes, no browser paint. */
import fs from 'node:fs/promises';import vm from 'node:vm';import ts from 'typescript';import * as Vue from 'vue';import {parse,compileScript,compileStyle} from '@vue/compiler-sfc';
const base=new URL('../',import.meta.url);
export const descriptor=parse(await fs.readFile(new URL('src/ui/components/MessageTimeline.vue',base),'utf8')).descriptor;
export const style=compileStyle({source:descriptor.styles.find(style=>style.scoped).content,id:'data-v-row',scoped:true}).code;
export const tick=async()=>{for(let i=0;i<6;i++)await Vue.nextTick()};
export async function host(t,{messages=[],active=true,hidden=false,reduced=false,...overrides}={}){
 const wind=new EventTarget();
 const doc=Object.assign(new EventTarget(),{hidden}),media=Object.assign(new EventTarget(),{matches:reduced}),insertions=[];
 let clock=0;const frames=new Set();const raf=callback=>{frames.add(callback);return callback};const cancel=callback=>frames.delete(callback);
 const descendants=root=>[root,...(root.children??[]).flatMap(descendants)];
 const node=tag=>Vue.markRaw({tag,style:{removeProperty(key){delete this[key]}},get dataset(){return {renderKey:this.props['data-render-key']}},classList:{contains:()=>false},getBoundingClientRect:()=>({top:0,bottom:40}),props:{},children:[],parent:null,clientHeight:400,scrollTop:0,isConnected:true,querySelector(selector){return this.querySelectorAll(selector)[0]},querySelectorAll(selector){return descendants(this).filter(n=>selector.includes('data-render-key')?n.props?.['data-render-key']:selector.split(',').some(part=>String(n.props?.class??'').split(' ').includes(part.trim().replace(/^\./,''))))}});
 function insert(child,parent,anchor){if(child.parent){const at=child.parent.children.indexOf(child);if(at>=0)child.parent.children.splice(at,1)}child.parent=parent;const at=anchor?parent.children.indexOf(anchor):-1;if(at<0)parent.children.push(child);else parent.children.splice(at,0,child);insertions.push({node:child,props:{...child.props}})}
 const renderer=Vue.createRenderer({createElement:node,createText:text=>({text,getBoundingClientRect:()=>({top:0,bottom:0})}),createComment:text=>({text,getBoundingClientRect:()=>({top:0,bottom:0})}),insert,remove(n){const i=n.parent?.children.indexOf(n)??-1;if(i>=0)n.parent.children.splice(i,1);n.isConnected=false;n.parent=null},setText(n,text){n.text=text},setElementText(n,text){n.text=text},parentNode:n=>n.parent,nextSibling:n=>n.parent?.children[n.parent.children.indexOf(n)+1],patchProp(n,k,o,v){n.props[k]=v},setScopeId(n,k){n.props[k]=''}});
 class FollowController{constructor(){this.initialized=true;this.pinned=true}setActive(){}restore(){}capture(){}cancel(){}contentChanged(){}onResize(){}destroy(){}immediate(){}}
 const module={exports:{}};
 const compiled=ts.transpileModule(compileScript(descriptor,{id:'data-v-row',inlineTemplate:true}).content,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
 const stub={setup:()=>()=>Vue.h('span')};
 vm.runInNewContext(compiled,{module,exports:module.exports,require(name){if(name==='vue')return Vue;if(name==='../outgoing-message-status.mjs')return outgoingStatus;if(name==='../local-role-ui.mjs')return localRoleUi;if(name==='../reply-motion.mjs')return replyMotion;if(name==='../direct-input-state.mjs')return directInputState;if(name==='../send-motion-tokens.mjs')return sendTokens;if(name.endsWith('.vue'))return {__esModule:true,default:stub};if(name==='../grok-motion.mjs')return {FollowController,motionConstants:{actionDismiss:300,loadingReveal:300},holdTranscript(){return {cancel(){},ready(){}}}};if(name==='../conversation-state.mjs')return {conversationTime:()=>'',messageOnRight:m=>m.sender.type==='human'};if(name==='../round-message-association.mjs')return {roundMessages:()=>new Map()};if(name==='../channel-scheduler-projection.mjs')return schedulerProjection;if(name==='../hook-message-ui.mjs')return hookMessageUi;throw Error(name)},requestAnimationFrame:raf,cancelAnimationFrame:cancel,document:doc,window:wind,matchMedia:()=>media,setTimeout,clearTimeout,navigator:{}});
 const props=Vue.reactive({messages,active,conversation:{id:'a',kind:'direct',channel:'desktop'},characters:[],activeRuns:[],pending:[],...overrides});const root=node('root'),exposed=Vue.ref();const app=renderer.createApp({setup:()=>()=>Vue.h(module.exports.default,{...props,ref:exposed})});app.mount(root);t.after(()=>app.unmount());await tick();
 const all=()=>{const out=[];function walk(n){out.push(n);for(const c of n.children??[])walk(c)}walk(root);return out};const entries=()=>all().filter(n=>n.props?.class==='entry-content message-inner');
 return {api:()=>exposed.value,props,root,insertions,entries,doc,media,resize:async()=>{wind.dispatchEvent(new Event('resize'));await tick()},unmount:()=>app.unmount(),hide:async value=>{doc.hidden=value;doc.dispatchEvent(new Event('visibilitychange'));await tick()},reduce:async value=>{media.matches=value;media.dispatchEvent(new Event('change'));await tick()},end(){for(const now of [clock,clock+480,clock+960]){const batch=[...frames];frames.clear();for(const callback of batch)callback(now)}clock+=1000}};
}
export const message=(id,extra={})=>({id,conversationId:'a',sender:{id:'owner',type:'human',name:'我'},text:id,status:'delivered',createdAt:'2026-11-06T00:00:00Z',...extra});
