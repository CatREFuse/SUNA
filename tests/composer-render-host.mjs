/** Isolated Vue host and bounded CSS cascade evaluator; no layout/paint or native top-layer emulation. */
import fs from 'node:fs/promises';
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import * as Vue from 'vue';
import {Download, Maximize, RotateCw, X, ZoomIn, ZoomOut} from '@lucide/vue';
import {parse,compileScript,compileStyle} from '@vue/compiler-sfc';
import postcss from 'postcss';
import {transform} from 'lightningcss';
import * as attachmentHelpers from '../src/ui/composer-attachments.mjs';
import * as motionTokens from '../src/ui/send-motion-tokens.mjs';
import * as geometryHelpers from '../src/ui/composer-geometry.mjs';
const base=new URL('../',import.meta.url);
export const scope='data-v-composer-clip';
export const descriptor=parse(await fs.readFile(new URL('src/ui/components/ChatComposer.vue',base),'utf8')).descriptor;
const compiledStyle=compileStyle({source:descriptor.styles.map(style=>style.content).join('\n'),filename:'ChatComposer.vue',id:scope,scoped:true});
if(compiledStyle.errors.length)throw new AggregateError(compiledStyle.errors,'Composer style compilation failed');
export const css=compiledStyle.code;
const selectorCache=new Map();
function selectors(value){if(!selectorCache.has(value)){let parsed;transform({filename:'selector.css',code:Buffer.from(`${value}{--test:1}`),visitor:{Rule(rule){if(rule.type==='style')parsed=rule.value.selectors;}}});selectorCache.set(value,parsed);}return selectorCache.get(value);}
const has=(node,name)=>node?.props?.[name]!==undefined&&node?.props?.[name]!==null;
function simple(component,node){
 if(!node)return false;
 if(component.type==='universal')return true;
 if(component.type==='type')return node.tag===component.name;
 if(component.type==='class')return String(node.props?.class??'').split(/\s+/).includes(component.name);
 if(component.type==='id')return node.props?.id===component.name;
 if(component.type==='attribute'){if(!has(node,component.name))return false;if(!component.operation)return true;if(component.operation.operator==='equal')return String(node.props[component.name])===component.operation.value;throw Error(`Unsupported attribute operation ${JSON.stringify(component.operation)}`);}
 if(component.type==='pseudo-class'){
  if(['is','where'].includes(component.kind))return component.selectors.some(selector=>matches(selector,node));
  if(component.kind==='not')return !component.selectors.some(selector=>matches(selector,node));
  if(component.kind==='disabled')return !!node.props?.disabled;
  if(['hover','focus','focus-visible','focus-within','active'].includes(component.kind))return false;
  throw Error(`Unsupported relevant pseudo-class ${component.kind}`);
 }
 if(component.type==='pseudo-element')return false;
 throw Error(`Unsupported relevant selector ${JSON.stringify(component)}`);
}
function matches(selector,node){
 const at=selector.findLastIndex(component=>component.type==='combinator'),tail=selector.slice(at+1);if(!tail.every(component=>simple(component,node)))return false;if(at<0)return true;
 const left=selector.slice(0,at),kind=selector[at].value;
 if(kind==='child')return matches(left,node.parent);
 if(kind==='descendant'){for(let parent=node.parent;parent;parent=parent.parent)if(matches(left,parent))return true;return false;}
 throw Error(`Unsupported relevant combinator ${kind}`);
}
function specificity(selector){
 const result=[0,0,0,0];
 for(const part of selector){if(part.type==='id')result[1]++;else if(part.type==='class'||part.type==='attribute')result[2]++;else if(part.type==='type'||part.type==='pseudo-element')result[3]++;else if(part.type==='pseudo-class'){if(part.kind==='where')continue;if(part.selectors){const max=part.selectors.map(specificity).sort(compare).at(-1);max.forEach((value,index)=>result[index]+=value);}else result[2]++;}}
 return result;
}
const compare=(a,b)=>{for(let i=0;i<a.length;i++)if(a[i]!==b[i])return a[i]-b[i];return 0};
function mediaActive(rule,environment){
 for(let parent=rule.parent;parent;parent=parent.parent){if(parent.type!=='atrule')continue;if(parent.name!=='media')throw Error(`Unsupported relevant at-rule ${parent.name}`);
  let queries;transform({filename:'media.css',code:Buffer.from(`@media ${parent.params}{.x{--test:1}}`),visitor:{Rule(node){if(node.type==='media')queries=node.value.query.mediaQueries;}}});
  const active=queries.some(query=>{if(query.qualifier||query.mediaType!=='all')throw Error('Unsupported media qualifier');const condition=query.condition;if(condition?.type!=='feature'||condition.value.type!=='plain')throw Error('Unsupported media condition');const {name,value}=condition.value;if(name==='prefers-reduced-motion')return environment.reduce===(value.value==='reduce');if(name==='prefers-color-scheme')return environment.theme===value.value;throw Error(`Unsupported relevant media feature ${name}`);});
  if(!active)return false;
 }
 return true;
}
function duration(value,property){
 let parsed;transform({filename:'transition.css',code:Buffer.from(`.x{${property}:${value}}`),visitor:{Declaration(declaration){parsed=declaration;}}});
 const milliseconds=time=>time.type==='seconds'?time.value*1000:time.value;
 if(parsed.property==='transition-duration')return parsed.value.map(milliseconds);
 if(parsed.property==='transition')return parsed.value.map(item=>milliseconds(item.duration));
 if(parsed.property==='unparsed'){
  const groups=[[]];for(const token of parsed.value.value){if(token.type==='token'&&token.value.type==='comma')groups.push([]);else groups.at(-1).push(token);}
  return groups.map(group=>milliseconds(group.find(token=>token.type==='time')?.value??{type:'seconds',value:0}));
 }
 throw Error('Unexpected parsed transition value');
}
export function cascade(node,environment={reduce:false,theme:'dark'},extra=''){
 const winners=new Map();let order=0;
 function offer(property,value,important,specific){const candidate={value,important:!!important,specific,order:++order},old=winners.get(property);if(!old||Number(candidate.important)>Number(old.important)||candidate.important===old.important&&(compare(candidate.specific,old.specific)>0||compare(candidate.specific,old.specific)===0&&candidate.order>old.order))winners.set(property,candidate);}
 function declaration(prop,value,important,specific){
  if(prop==='overflow'){const values=postcss.list.space(value);offer('overflow-x',values[0],important,specific);offer('overflow-y',values[1]??values[0],important,specific);}
  else if(prop==='overflow-x'||prop==='overflow-y'||prop==='overflow-clip-margin')offer(prop,value,important,specific);
  else if(prop==='transition')offer('transition-duration',duration(value,prop),important,specific);
  else if(prop==='transition-duration')offer(prop,duration(value,prop),important,specific);
 }
 postcss.parse(css+extra).walkRules(rule=>{
  const relevant=rule.nodes.filter(item=>item.type==='decl'&&['overflow','overflow-x','overflow-y','overflow-clip-margin','transition','transition-duration'].includes(item.prop));if(!relevant.length||!mediaActive(rule,environment))return;
  const selected=selectors(rule.selector).filter(selector=>matches(selector,node));if(!selected.length)return;
  const specific=selected.map(specificity).sort(compare).at(-1);for(const item of relevant)declaration(item.prop,item.value,item.important,specific);
 });
 for(const [prop,value]of Object.entries(node.style??{})){if(['overflow','overflow-x','overflow-y','overflow-clip-margin','transition','transition-duration'].includes(prop))declaration(prop,value,false,[1,0,0,0]);}
 return Object.fromEntries([...winners].map(([name,winner])=>[name,winner.value]));
}
export function cloneState(node,changes={}){return {tag:node.tag,parent:node.parent,props:{...node.props,...changes},style:{...node.style}};}
export const tick=async()=>{await Vue.nextTick();await Vue.nextTick();await Vue.nextTick()};
export async function host(t){
 const previous=Object.fromEntries(['document','window','Document','ShadowRoot'].map(key=>[key,globalThis[key]]));
 const focusCalls=[],popoverCalls=[],modalCalls=[],states=[];let fieldHeight=20;
 class TestDocument extends EventTarget{}class TestShadowRoot{}
 class ResizeObserver{observe(){}disconnect(){}}
 const document=new TestDocument();globalThis.Document=TestDocument;globalThis.ShadowRoot=TestShadowRoot;globalThis.document=document;
 const window=Object.assign(new EventTarget(),{innerWidth:800,innerHeight:600});globalThis.window=window;
 function descendants(node,predicate,result=[]){if(predicate(node))result.push(node);for(const child of node.children??[])descendants(child,predicate,result);return result;}
 function element(tag){const listeners=new Map();return Vue.markRaw({open:tag==='dialog'?false:undefined,tag,tagName:tag.toUpperCase(),props:{},style:{},children:[],parent:null,value:'',defaultValue:'',type:tag==='textarea'?'textarea':'',isConnected:true,
  get scrollHeight(){return tag==='textarea'?fieldHeight:0},get offsetHeight(){return this.props.class?.includes('attachments')?88:72},get parentNode(){return this.parent},get textContent(){return (this.text??'')+this.children.map(child=>child.textContent??child.text??'').join('')},
  addEventListener(name,listener){listeners.set(name,listener)},removeEventListener(name){listeners.delete(name)},getRootNode:()=>document,
  contains(node){for(let current=node;current;current=current.parent)if(current===this)return true;return false},querySelectorAll(selector){return descendants(this,node=>selectors(selector).some(parsed=>matches(parsed,node)))},
  getBoundingClientRect:()=>({left:20,top:400,bottom:428,right:48,width:28,height:28}),focus(options){document.activeElement=this;focusCalls.push({node:this,options})},select(){},click(){this.props.onClick?.({currentTarget:this,target:this})},
  showPopover(){this.popoverOpen=true;popoverCalls.push(['open',this])},hidePopover(){this.popoverOpen=false;popoverCalls.push(['close',this])},showModal(){this.open=true;modalCalls.push(['open',this])},close(){this.open=false;modalCalls.push(['close',this])}});}
 const html=element('html'),body=element('body'),mount=element('div');html.props['data-theme']='dark';body.parent=html;html.children.push(body);mount.parent=body;body.children.push(mount);document.activeElement=body;
 function insert(child,parent,anchor){if(child.parent){const index=child.parent.children.indexOf(child);if(index>=0)child.parent.children.splice(index,1)}child.parent=parent;const at=anchor?parent.children.indexOf(anchor):-1;if(at<0)parent.children.push(child);else parent.children.splice(at,0,child)}
 const renderer=Vue.createRenderer({createElement:element,createText:text=>({text}),createComment:comment=>({comment}),insert,remove(node){const at=node.parent?.children.indexOf(node)??-1;if(at>=0)node.parent.children.splice(at,1);node.parent=null;node.isConnected=false},setText(node,text){node.text=text},setElementText(node,text){node.text=text;node.children=[]},parentNode:node=>node.parent,nextSibling:node=>node.parent?.children[node.parent.children.indexOf(node)+1],querySelector:selector=>selector==='body'?body:null,setScopeId(node,id){node.props[id]=''},patchProp(node,key,old,value){node.props[key]=value;if(key==='style')Object.assign(node.style,value);if(key==='value')node.value=value??'';if((key==='class'||key==='style')&&String(node.props.class??'').split(/\s+/).includes('chat-composer'))states.push({className:node.props.class,height:node.style.height,snap:node.props['data-snap-height']})}});
 const Icon={props:['name','size'],setup:props=>()=>Vue.h('svg',{'data-icon':props.name,width:props.size,height:props.size})};
 const compilerFs={fileExists:existsSync,readFile:file=>readFileSync(file,'utf8')};
 function evaluate(descriptor,dependencies){const module={exports:{}};vm.runInNewContext(ts.transpileModule(compileScript(descriptor,{id:'composer-clip',inlineTemplate:true,fs:compilerFs}).content,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,{module,exports:module.exports,require(name){if(name==='vue')return Vue;if(name==='@lucide/vue')return {Download,Maximize,RotateCw,X,ZoomIn,ZoomOut};if(dependencies[name])return {__esModule:true,default:dependencies[name]};if(name==='../composer-attachments.mjs')return attachmentHelpers;if(name==='../composer-geometry.mjs')return geometryHelpers;if(name==='../send-motion-tokens.mjs')return motionTokens;throw Error(`Unexpected composer dependency ${name}`)},document,window,innerWidth:window.innerWidth,innerHeight:window.innerHeight,ResizeObserver,Event,matchMedia:()=>({matches:true}),location:{origin:'http://localhost'},setTimeout,clearTimeout});return module.exports.default;}
 const modal=evaluate(parse(await fs.readFile(new URL('src/ui/components/Modal.vue',base),'utf8')).descriptor,{'./Icon.vue':Icon});
 async function readComponent(name){
  const file=new URL('src/ui/components/'+name+'.vue',base);
  return parse(await fs.readFile(file,'utf8'),{filename:fileURLToPath(file)}).descriptor;
 }
 const imageViewer=evaluate(await readComponent('ImageViewer'),{});
 const openImageViewer=evaluate(await readComponent('OpenImageViewer'),{'./ImageViewer.vue':imageViewer});
 const composer=evaluate(descriptor,{'./Icon.vue':Icon,'./Modal.vue':modal,'./OpenImageViewer.vue':openImageViewer});composer.__scopeId=scope;
 const props=Vue.reactive({text:'',attachments:[],active:true,conversationKey:'isolated',attachmentsAvailable:true,captureAvailable:true}),exposed=Vue.ref(),events=[];
 const app=renderer.createApp({setup:()=>()=>Vue.h(composer,{...props,ref:exposed,'onUpdate:text':value=>props.text=value,onPreview:key=>events.push(['preview',key])})});app.mount(mount);
 t.after(()=>{app.unmount();for(const [key,value]of Object.entries(previous))if(value===undefined)delete globalThis[key];else globalThis[key]=value});await tick();
 const nodes=predicate=>descendants(body,predicate),form=nodes(node=>node.tag==='form')[0],shell=nodes(node=>String(node.props?.class??'').split(/\s+/).includes('chat-composer'))[0];
 const click=node=>{if(!node)throw Error('Expected clickable host node');for(const handler of Array.isArray(node.props.onClick)?node.props.onClick:[node.props.onClick])handler({currentTarget:node,target:node})};
 return {html,body,mount,props,form,shell,exposed,states,nodes,click,events,popoverCalls,modalCalls,focusCalls,setFieldHeight(value){fieldHeight=value},ancestors(node){const result=[];for(let parent=node.parent;parent;parent=parent.parent)result.push(parent);return result}};
}
