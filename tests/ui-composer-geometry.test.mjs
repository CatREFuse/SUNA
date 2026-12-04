import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import * as Vue from 'vue';
import {parse,compileScript,compileTemplate,compileStyle} from '@vue/compiler-sfc';
import {parse as parseTemplate} from '@vue/compiler-dom';
import postcss from 'postcss';
import {transform} from 'lightningcss';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as attachments from '../src/ui/composer-attachments.mjs';
import * as geometry from '../src/ui/composer-geometry.mjs';
const file='components/ChatComposer.vue';
const source=await fs.readFile(new URL('../src/ui/components/ChatComposer.vue',import.meta.url),'utf8'),descriptor=parse(source).descriptor;
const oracle={};
for(const name of ['Nht','Aht','jht'])oracle[name]=vm.runInNewContext((await fs.readFile(new URL(`../artifacts/grok-animation-fidelity-20261106/full-geometry-mapping/${name}.source.js`,import.meta.url),'utf8'))+`;${name}`);
const tick=async()=>{await Vue.nextTick();await Vue.nextTick()};
// Drain all real Vue microtasks (queueLayoutMeasure + measure's two awaits), without simulating frames.
const drain=async()=>{await new Promise(setImmediate);await Vue.nextTick()};
async function fixture(t,extra={},options={}){
 const f=await componentFixture(t,file,{text:'one line',attachments:[],active:true,conversationKey:'a',...extra},{modules:{'../composer-attachments.mjs':attachments,'../composer-geometry.mjs':geometry,...options.modules},globals:{location:{origin:'http://fixture.invalid'},...options.globals}});
 for(const name of ['root','shell','content','fieldHost','trailing'])assert.ok(f.ui[name],`candidate must expose the real ${name} setup ref`);
 const dimensions={raw:20,content:20,field:20,trailing:28};
 f.ui.root.value={form:true};f.ui.shell.value={shell:true};f.ui.content.value={get offsetHeight(){return dimensions.content}};f.ui.fieldHost.value={get offsetHeight(){return Math.min(120,dimensions.field)}};f.ui.trailing.value={get offsetWidth(){return dimensions.trailing}};
 f.ui.textarea.value={value:extra.text??'one line',style:{},get scrollHeight(){return dimensions.raw},get offsetHeight(){return dimensions.field}};
 await f.ui.measure();return {...f,dimensions};
}
function end(f,target=f.ui.shell.value,propertyName='height'){f.ui.frameTransitionEnd({target,propertyName});}
async function measure(f,dimensions={},source='edit'){Object.assign(f.dimensions,dimensions);await f.ui.measure(source);await tick();}
function expected(f,expanded){return oracle.jht(expanded,oracle.Nht({textScrollHeightPx:f.dimensions.raw,contentOffsetHeightPx:f.dimensions.content,fieldOffsetHeightPx:f.dimensions.field}));}
function nodes(node,predicate,result=[]){if(predicate(node))result.push(node);for(const child of node.children??[])nodes(child,predicate,result);return result;}
const template=parseTemplate(descriptor.template.content);
const refNode=name=>nodes(template,node=>node.type===1&&node.props?.some(prop=>prop.type===6&&prop.name==='ref'&&prop.value?.content===name))[0];
function binding(node,name,f){const prop=node.props.find(prop=>prop.type===7&&prop.name==='bind'&&prop.arg?.content===name);if(!prop)return undefined;const context=Object.fromEntries(Object.entries({...f.ui,...f.props}).map(([key,value])=>[key,Vue.unref(value)]));return vm.runInNewContext(`(${prop.exp.content})`,context);}
function fieldClass(f){return Vue.normalizeClass([refNode('fieldHost').props.find(prop=>prop.type===6&&prop.name==='class')?.value?.content,binding(refNode('fieldHost'),'class',f)]);}

test('raw 120 stays non-scrolling while raw 121 scrolls only at the bounded field host',async t=>{
 const f=await fixture(t);await measure(f,{raw:120});assert.equal(f.ui.height.value,expected(f,true));const at120=fieldClass(f);
 await measure(f,{raw:121});assert.equal(f.ui.height.value,expected(f,true));const at121=fieldClass(f);
 assert.notEqual(at120,at121,'the exact >120 branch must survive as a host class');assert.equal(f.ui.height.value,176,'text cap remains 120 despite retaining the original raw 121');
});
test('content/field measurements match frozen Nht across variable media, quote, and zero-measure fallbacks',async t=>{
 const f=await fixture(t,{attachments:[{key:'image',name:'image.png',kind:'image',status:'ready'}],reply:{messageId:'q',text:'quoted'}});
 for(const dimensions of [{raw:20,content:92,field:20},{raw:20,content:139,field:20},{raw:40,content:249,field:40},{raw:121,content:276,field:120},{raw:300,content:410,field:240},{raw:40,content:0,field:40},{raw:40,content:100,field:0}]){
  await measure(f,dimensions);assert.equal(f.ui.height.value,expected(f,true),JSON.stringify(dimensions));
 }
 assert.equal(f.props.attachments.length,1);assert.equal(f.props.reply.messageId,'q');
});
test('layout intent preserves an expanded empty editor while an edit may collapse it',async t=>{
 const f=await fixture(t);f.props.text='two\nlines';f.ui.textarea.value.value=f.props.text;await measure(f,{raw:40,content:40,field:40});end(f);assert.equal(f.ui.heightSnap.value,true);
 f.props.text='';f.ui.textarea.value.value='';await tick();
 // The explicit source=layout rule is evaluated against an already expanded frame.
 f.ui.autoExpanded.value=true;f.ui.expanded.value=true;await measure(f,{raw:20,content:20,field:20},'layout');assert.equal(f.ui.expanded.value,true);assert.equal(f.ui.height.value,expected(f,true));
 await measure(f,{},'edit');assert.equal(f.ui.expanded.value,false);assert.equal(f.ui.height.value,44);assert.equal(f.ui.heightSnap.value,false);
});
test('first expansion settles only on the shell height event and IME follows the original snap policy',async t=>{
 const f=await fixture(t);f.props.text='two\nlines';f.ui.textarea.value.value=f.props.text;await measure(f,{raw:40,content:40,field:40});assert.equal(f.ui.heightSnap.value,false);
 end(f,f.ui.root.value);end(f,f.ui.shell.value,'border-radius');assert.equal(f.ui.heightSnap.value,false,'form/descendant/other transitions cannot settle the shell');
 end(f);assert.equal(f.ui.heightSnap.value,true);await measure(f,{raw:60,content:60,field:60});assert.equal(f.ui.heightSnap.value,true);
 f.props.text='';f.ui.textarea.value.value='';await measure(f,{raw:20,content:20,field:20});assert.equal(f.ui.expandedSettled.value,false);
 f.ui.composing.value=true;f.props.text='组合\n输入';f.ui.textarea.value.value=f.props.text;await measure(f,{raw:40,content:40,field:40});assert.equal(f.ui.heightSnap.value,true);f.ui.compositionEnd();await tick();assert.equal(f.ui.composing.value,false);assert.equal(f.ui.heightSnap.value,true);
});
test('same-height restoration can retain settling while a different target cannot fabricate transition completion',async t=>{
 for(const same of [true,false]){
  const f=await fixture(t);f.props.text='two\nlines';f.ui.textarea.value.value=f.props.text;await measure(f,{raw:40,content:40,field:40});end(f);const first=f.ui.height.value;
  f.props.text='other\ndraft';f.ui.textarea.value.value=f.props.text;Object.assign(f.dimensions,{raw:same?40:80,content:same?40:80,field:same?40:80});f.props.conversationKey='b';await tick();await f.ui.measure();
  assert.equal(f.ui.height.value,expected(f,true));assert.equal(f.ui.heightSnap.value,same);assert.equal(f.ui.height.value===first,same);
 }
});
test('an A-to-B-to-A stale measure cannot write after its second await even though the key matches again',async t=>{
 let pause=false;const pending=[];
 const f=await fixture(t,{text:'two\nlines'},{modules:{vue:{...Vue,nextTick:()=>pause?new Promise(resolve=>pending.push(resolve)):Vue.nextTick()}}});await measure(f,{raw:40,content:40,field:40});end(f);const baseline=f.ui.height.value;
 pause=true;Object.assign(f.dimensions,{raw:80,content:80,field:80});const stale=f.ui.measure('layout');assert.equal(pending.length,1);pending.shift()();for(let i=0;i<8&&!pending.length;i++)await Promise.resolve();assert.ok(pending.length);const release=pending.shift();
 f.props.conversationKey='b';await Vue.nextTick();f.props.conversationKey='a';f.props.text='';f.ui.textarea.value.value='';Object.assign(f.dimensions,{raw:20,content:20,field:20});await Vue.nextTick();pause=false;release();await stale;assert.equal(f.ui.height.value,baseline);
 for(let i=0;i<12&&pending.length;i++){pending.splice(0).forEach(resolve=>resolve());await tick();}await f.ui.measure();assert.equal(f.ui.height.value,44);assert.equal(f.ui.heightSnap.value,false);
});
test('trailing width is measured without adding unsupported controls and disabled/IME submission rules remain intact',async t=>{
 const sent=[],captured=[],f=await fixture(t,{text:'draft',onSend:()=>sent.push('send'),onCapture:()=>captured.push('capture'),attachmentsAvailable:false,captureAvailable:true});
 await measure(f,{trailing:73});assert.equal(f.ui.trailingWidth.value,73);assert.deepEqual(Array.from(f.ui.enabledMenu()),[2]);f.ui.menuAction(0);f.ui.menuAction(1);f.ui.menuAction(2);assert.deepEqual(captured,['capture']);
 assert.equal(f.ui.submit(),true);assert.equal(sent.length,1);f.ui.composing.value=true;assert.equal(f.ui.submit(),false);f.ui.composing.value=false;f.props.sending=true;await tick();assert.equal(f.ui.submit(),false);assert.equal(f.props.text,'draft');
});

test('newer measurement of the same slot invalidates an older second-await commit',async t=>{
 let pause=false;const pending=[];
 const f=await fixture(t,{text:'two\nlines'},{modules:{vue:{...Vue,nextTick:()=>pause?new Promise(resolve=>pending.push(resolve)):Vue.nextTick()}}});await measure(f,{raw:40,content:40,field:40});
 pause=true;Object.assign(f.dimensions,{raw:80,content:80,field:80});const older=f.ui.measure();pending.shift()();for(let i=0;i<8&&!pending.length;i++)await Promise.resolve();const releaseOlder=pending.shift();assert.equal(typeof releaseOlder,'function');
 Object.assign(f.dimensions,{raw:40,content:40,field:40});const newer=f.ui.measure();assert.ok(pending.length);pending.shift()();for(let i=0;i<8&&!pending.length;i++)await Promise.resolve();const releaseNewer=pending.shift();assert.equal(typeof releaseNewer,'function');pause=false;releaseNewer();await newer;const target=f.ui.height.value;releaseOlder();await older;assert.equal(target,96);assert.equal(f.ui.height.value,target,'old raw80 cannot overwrite the new raw40 target');
});
test('hidden and disposed lifecycle invalidate pending geometry without erasing controlled content',async t=>{
 for(const disposed of [false,true]){
  let pause=false,unmount;const pending=[];const forwarding={after(callback){let done=false;unmount=()=>{if(!done){done=true;callback()}};t.after(unmount)}};
  const f=await fixture(disposed?forwarding:t,{text:'two\nlines'},{modules:{vue:{...Vue,nextTick:()=>pause?new Promise(resolve=>pending.push(resolve)):Vue.nextTick()}}});await measure(f,{raw:40,content:40,field:40});const before=f.ui.height.value;
  pause=true;Object.assign(f.dimensions,{raw:80,content:80,field:80});const stale=f.ui.measure();assert.ok(pending.length);if(disposed)unmount();else{f.props.active=false;await Vue.nextTick()}
  pause=false;pending.splice(0).forEach(resolve=>resolve());await stale;assert.equal(f.ui.height.value,before);assert.equal(f.props.text,'two\nlines');
 }
});
test('intrinsic support leaves auto-height to CSS while fallback writes raw height and preserves host scroll',async t=>{
 for(const supported of [false,true]){
  const calls=[],f=await fixture(t,{}, {globals:{CSS:{supports(...args){calls.push(args);return supported}}}});assert.deepEqual(calls,[['field-sizing','content']]);assert.equal(f.ui.intrinsicField,supported);
  const writes=[];f.ui.fieldHost.value.scrollTop=57;f.ui.textarea.value.style=new Proxy({height:supported?'auto':'20px'},{set(target,key,value){if(key==='height'){writes.push(value);if(value==='20px')f.ui.fieldHost.value.scrollTop=0}target[key]=value;return true}});
  await measure(f,{raw:121,content:120,field:121});assert.equal(f.ui.rawTextHeight.value,121);assert.equal(f.ui.height.value,176);assert.equal(f.ui.fieldHost.value.scrollTop,57);
  assert.deepEqual(writes,supported?[]:['20px','121px']);assert.equal(binding(refNode('textarea'),'style',f).height,supported?'auto':'121px');
 }
});
test('observer subscriptions differ by intrinsic support and batch changed signatures into one real measure',async t=>{
 for(const intrinsic of [false,true]){
  const observers=[],mounted=[];
  const f=await fixture(t,{}, {modules:{vue:{...Vue,onMounted:callback=>mounted.push(callback)}},globals:{CSS:{supports:()=>intrinsic},ResizeObserver:class{constructor(callback){this.callback=callback;this.observed=[];observers.push(this)}observe(node){this.observed.push(node)}disconnect(){}}}});
  // The existing fixture has a null host. Deliver its actual source mounted hook only after refs exist,
  // just as the real template does; this verifies observer registration/callbacks, not browser reflow.
  assert.equal(mounted.length,1);mounted[0]();await drain();assert.equal(observers.length,1);const observer=observers[0];
  assert.deepEqual(observer.observed,[f.ui.root.value,f.ui.content.value,f.ui.trailing.value,f.ui.textarea.value,...(!intrinsic?[f.ui.fieldHost.value]:[])]);
  const entries=[{target:f.ui.root.value,contentRect:{width:800,height:44}},{target:f.ui.content.value,contentRect:{width:700,height:20}},{target:f.ui.textarea.value,contentRect:{width:700,height:20}},{target:f.ui.trailing.value,contentRect:{width:28,height:28}}];
  const before=f.ui.measureRevision;observer.callback(entries);entries[1].contentRect.height=21;entries[3].contentRect.width=29;observer.callback(entries.slice(1));observer.callback(entries);await drain();assert.equal(f.ui.measureRevision,before+1,'multiple changed callbacks in the same Vue turn coalesce');
  const baseline=f.ui.measureRevision;observer.callback(entries);await drain();assert.equal(f.ui.measureRevision,baseline,'identical signatures do not form a measurement loop');
  observer.callback([{target:f.ui.root.value,contentRect:{width:800,height:160}}]);await drain();assert.equal(f.ui.measureRevision,baseline,'shell expansion does not retrigger root-height measurement');
  Object.assign(f.dimensions,{raw:121,content:120,field:121});observer.callback([{target:f.ui.textarea.value,contentRect:{width:680,height:121}}]);await drain();assert.equal(f.ui.rawTextHeight.value,121);assert.equal(f.ui.height.value,176);assert.equal(fieldClass(f).includes('is-scrollable'),true);
  const afterField=f.ui.measureRevision;observer.callback([{target:f.ui.textarea.value,contentRect:{width:600,height:121}}]);await drain();assert.equal(f.ui.measureRevision,afterField,'pad width animation alone does not loop a stable intrinsic height');
  observer.callback([{target:f.ui.fieldHost.value,contentRect:{width:650,height:120}}]);await drain();assert.equal(f.ui.measureRevision,afterField+(intrinsic?0:1),'only fallback uses host effective width as an extra measurement signal');
  const afterHost=f.ui.measureRevision;observer.callback([{target:f.ui.fieldHost.value,contentRect:{width:650.2,height:120}}]);await drain();assert.equal(f.ui.measureRevision,afterHost,'host width noise below .5px is ignored');
  Object.assign(f.dimensions,{content:214,trailing:73});const beforeMedia=f.ui.measureRevision;observer.callback([{target:f.ui.content.value,contentRect:{height:214,width:600}}]);observer.callback([{target:f.ui.trailing.value,contentRect:{width:73,height:28}}]);await drain();assert.equal(f.ui.measureRevision,beforeMedia+1);assert.equal(f.ui.height.value,expected(f,true));assert.equal(f.ui.trailingWidth.value,73);
  await measure(f,{trailing:0});assert.equal(f.ui.trailingWidth.value,73,'unmeasurable trailing controls retain their last measured width');
 }
});

test('slot switching clears A scroll synchronously and an old pending measure cannot restore it into B',async t=>{
 let pause=false;const pending=[];const f=await fixture(t,{text:'two\nlines'},{modules:{vue:{...Vue,nextTick:()=>pause?new Promise(resolve=>pending.push(resolve)):Vue.nextTick()}}});await measure(f,{raw:121,content:120,field:121});f.ui.fieldHost.value.scrollTop=180;
 pause=true;const stale=f.ui.measure();assert.ok(pending.length);f.props.conversationKey='b';await Vue.nextTick();assert.ok(pending.length,'source measure continuations are still paused after parent-to-child prop delivery');assert.equal(f.ui.fieldHost.value.scrollTop,0,'the child sync watcher resets scroll during prop delivery before its queued measurement can resume');
 pause=false;for(let i=0;i<12&&pending.length;i++){pending.splice(0).forEach(resolve=>resolve());await tick();}await stale;assert.equal(f.ui.fieldHost.value.scrollTop,0);f.ui.fieldHost.value.scrollTop=64;await f.ui.measure();assert.equal(f.ui.fieldHost.value.scrollTop,64,'ordinary same-slot remeasurement preserves its own current scroll');
});
test('shell background focus excludes existing controls and respects inactive state',async t=>{
 const f=await fixture(t),calls=[];f.ui.textarea.value.focus=options=>calls.push(options);const selector='button,a,input,textarea,[role=menu]';
 f.ui.focusShell({target:{closest(value){assert.equal(value,selector);return null}}});assert.equal(calls.length,1);assert.equal(calls[0].preventScroll,true);
 for(const tag of ['button','a','input','textarea','menu'])f.ui.focusShell({target:{closest(value){assert.equal(value,selector);return {tag}}}});assert.equal(calls.length,1,'control/menu clicks do not transfer focus to textarea');
 f.props.active=false;await tick();f.ui.focusShell({target:{closest:()=>null}});assert.equal(calls.length,1);
});

const scope='data-v-geometry-candidate';
const styleResult=compileStyle({source:descriptor.styles.map(style=>style.content).join('\n'),id:scope,filename:'ChatComposer.candidate.vue',scoped:true});assert.deepEqual(styleResult.errors,[]);
const stylesheet=postcss.parse(styleResult.code),selectorCache=new Map();
function selectorAst(selector){if(!selectorCache.has(selector)){let result;transform({filename:'selector.css',code:Buffer.from(`${selector}{--test:1}`),visitor:{Rule(rule){if(rule.type==='style')result=rule.value.selectors}}});selectorCache.set(selector,result)}return selectorCache.get(selector)}
function selectorQuery(query){return selectorAst(compileStyle({source:`${query}{--test:1}`,id:scope,filename:'query.css',scoped:true}).code.split('{')[0]).map(value=>JSON.stringify(value))}
function cssFor(queries,{reduce=false}={}){
 const selected=new Set(queries.flatMap(selectorQuery)),result={},priorities=new Map();let order=0;
 stylesheet.walkRules(rule=>{
  let media=false;for(let parent=rule.parent;parent;parent=parent.parent)if(parent.type==='atrule'){assert.equal(parent.name,'media');assert.equal(parent.params.replace(/\s+/g,''),'(prefers-reduced-motion:reduce)');media=true}if(media&&!reduce)return;
  const match=selectorAst(rule.selector).filter(selector=>selected.has(JSON.stringify(selector)));if(!match.length)return;
  const specificity=Math.max(...match.map(selector=>selector.reduce((sum,item)=>sum+(item.type==='id'?100:item.type==='class'||item.type==='attribute'?10:item.type==='type'?1:0),0)));
  for(const decl of rule.nodes){if(decl.type!=='decl')continue;const priority=[decl.important?1:0,specificity,++order],old=priorities.get(decl.prop);if(!old||priority[0]>old[0]||priority[0]===old[0]&&(priority[1]>old[1]||priority[1]===old[1]&&priority[2]>old[2])){priorities.set(decl.prop,priority);result[decl.prop]=decl.value}}
 });return result;
}
const classNode=name=>nodes(template,node=>node.type===1&&node.props?.some(prop=>prop.type===6&&prop.name==='class'&&prop.value?.content.split(/\s+/).includes(name)))[0];
const parents=new Map();(function index(node){for(const child of node.children??[]){parents.set(child,node);index(child)}})(template);
function isAncestor(ancestor,node){for(let parent=parents.get(node);parent;parent=parents.get(parent))if(parent===ancestor)return true;return false}

test('candidate template compiles and assigns shell, clipped pad, nonshrinking content, field host and absolute actions to distinct layers',()=>{
 const script=compileScript(descriptor,{id:'geometry-template'}),compiled=compileTemplate({source:descriptor.template.content,filename:'ChatComposer.candidate.vue',id:scope,compilerOptions:{bindingMetadata:script.bindings}});assert.deepEqual(compiled.errors,[]);
 const form=refNode('root'),shell=refNode('shell'),pad=classNode('chat-composer-pad'),content=refNode('content'),field=refNode('fieldHost'),actions=classNode('chat-composer-controls');
 assert.equal(form.tag,'form');assert.equal(shell.tag,'div');assert.equal(parents.get(shell),form);assert.equal(parents.get(pad),shell);assert.equal(parents.get(content),pad);assert.equal(isAncestor(content,field),true);assert.equal(parents.get(refNode('textarea')),field);
 assert.equal(parents.get(refNode('replyRow')),content);assert.equal(parents.get(refNode('attachmentRow')),content);assert.equal(parents.get(actions),shell);assert.equal(isAncestor(pad,actions),false);assert.equal(isAncestor(actions,refNode('plus')),true);assert.equal(parents.get(refNode('trailing')),actions);
 const teleport=nodes(template,node=>node.tag==='Teleport')[0],modal=nodes(template,node=>node.tag==='Modal')[0];assert.equal(parents.get(teleport),template);assert.equal(parents.get(modal),template);assert.equal(isAncestor(shell,teleport),false);assert.equal(isAncestor(shell,modal),false);
 const base=cssFor(['.chat-composer']),padCss=cssFor(['.chat-composer-pad']),contentCss=cssFor(['.chat-composer-content']);assert.equal(base.overflow,'clip');assert.equal(base.border,'.5px solid var(--sand-border-secondary-translucent)');assert.equal(base['overflow-clip-margin'],undefined);assert.equal(cssFor(['.chat-composer-form']).overflow,undefined);
 assert.equal(padCss.height,'100%');assert.equal(padCss.overflow,'clip');assert.equal(padCss['overflow-clip-margin'],'border-box');assert.equal(contentCss['flex-shrink'],'0');assert.equal(contentCss.gap,'8px');assert.equal(contentCss['align-items'],'stretch');assert.equal(contentCss.overflow,undefined);
 const misplaced=[];stylesheet.walkDecls('order',decl=>{const parsed=selectorAst(decl.parent.selector);if(parsed.some(selector=>selector.some(part=>part.type==='class'&&['chat-composer-reply','chat-composer-attachments','chat-composer-field-direction','chat-composer-field-host','chat-composer-textarea'].includes(part.name))))misplaced.push(decl.parent.selector)});assert.deepEqual(misplaced,[],'old grid/flex order overrides cannot move text ahead of its attachments');
});
test('compiled CSS keeps independent pad motion, strict host-only scroll, expanded reach and shell-bottom action anchors',()=>{
 for(const reduce of [false,true]){
  const pad=cssFor(['.chat-composer-pad','.is-expanded .chat-composer-pad'],{reduce});assert.equal(pad['justify-content'],'flex-start');assert.equal(pad['padding-block'],'8px 48px');assert.equal(pad['padding-inline'],'12px');assert.equal(pad.transition,'padding 300ms var(--spring-fast)');if(reduce){assert.equal(pad['transition-duration'],'120ms');assert.equal(pad['transition-timing-function'],'ease')}
  const snap=cssFor(['.chat-composer','.chat-composer[data-snap-height]'],{reduce});assert.equal(snap['transition-duration'],reduce?'0ms,120ms,150ms,150ms':'0ms,300ms,150ms,150ms');assert.equal(pad.overflow,'clip');
 }
 const compact=cssFor(['.chat-composer-pad']);assert.equal(compact['justify-content'],'center');assert.equal(compact['padding-block'],'0');assert.equal(compact['padding-inline'],'44px calc(16px + var(--composer-trailing,28px))');
 const host=cssFor(['.chat-composer-field-host']);assert.equal(host['min-height'],'20px');assert.equal(host['max-height'],'120px');assert.equal(host['overflow-y'],undefined);assert.equal(cssFor(['.chat-composer-field-host','.chat-composer-field-host.is-scrollable'])['overflow-y'],'auto');
 const textarea=cssFor(['.chat-composer-textarea']);assert.equal(textarea.overflow,'hidden');assert.equal(textarea['field-sizing'],'content');assert.equal(textarea['overflow-anchor'],'none');const reach=cssFor(['.chat-composer-field-host','.is-expanded .chat-composer-field-host']);assert.equal(reach.width,'calc(100% + 12px)');assert.equal(reach['margin-inline-start'],'-12px');assert.equal(reach['padding-inline-start'],'12px');
 const actions=cssFor(['.chat-composer-controls']);assert.equal(actions.position,'absolute');assert.equal(actions['inset-inline'],'8px');assert.equal(actions.bottom,'0');assert.equal(actions.height,'44px');assert.equal(actions['pointer-events'],'none');const expandedActions=cssFor(['.chat-composer-controls','.is-expanded .chat-composer-controls']);assert.equal(expandedActions.bottom,'8px');assert.equal(expandedActions.height,'28px');assert.equal(cssFor(['.composer-leading'])['pointer-events'],'auto');assert.equal(cssFor(['.composer-trailing'])['pointer-events'],'auto');
});

test('composer preserves the captured contract plus the current attachment and send controls',async()=>{
 const before=parse(await fs.readFile(new URL('../artifacts/grok-animation-fidelity-20261106/geometry-candidate/before/src/ui/components/ChatComposer.vue',import.meta.url),'utf8')).descriptor;
 function contracts(descriptor){const ast=ts.createSourceFile('Composer.ts',descriptor.scriptSetup.content,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS),result={};function visit(node){if(ts.isCallExpression(node)&&ts.isIdentifier(node.expression)&&['defineProps','defineEmits','withDefaults'].includes(node.expression.text)){const name=node.expression.text;result[name]=name==='withDefaults'?node.arguments[1]?.getText(ast):node.typeArguments?.[0]?.getText(ast)}ts.forEachChild(node,visit)}visit(ast);return result}
 const expected=contracts(before);
 expected.defineProps=expected.defineProps.replace('sendDisabled?:boolean','sendLabel?:string;sendDisabled?:boolean').replace('attachmentsAvailable?:boolean','attachmentsAvailable?:boolean;attachmentsPending?:boolean').replace('active?:boolean','nativePickerAvailable?:boolean;nativePickerBusy?:boolean;nativePickerUnknown?:boolean;active?:boolean').replace('conversationKey?:string','conversationKey?:string;voiceAvailable?:boolean');
 expected.defineEmits=expected.defineEmits.replace('preview:[key:string]','retry:[key:string];preview:[key:string]').replace('send:[]',"nativeFiles:[source:'file'|'image'];cancelNative:[];resumeNative:[];send:[]");
 expected.withDefaults=expected.withDefaults.replace('sendDisabled:false',"sendLabel:'发送消息',sendDisabled:false");
 assert.deepEqual(contracts(descriptor),expected);const shell=refNode('shell'),form=refNode('root');assert.equal(form.tag,'form');assert.equal(shell.tag,'div');assert.ok(shell.props.some(prop=>prop.type===7&&prop.name==='on'&&prop.arg?.content==='transitionend'));assert.equal(form.props.some(prop=>prop.type===7&&prop.name==='on'&&prop.arg?.content==='transitionend'),false);
});

// The public measure promise must follow a superseding same-slot measurement.
test('awaiting measure waits for a newer same-slot geometry result rather than returning before it commits',async t=>{
 let pause=false;const pending=[];
 const f=await fixture(t,{text:'two\nlines'},{modules:{vue:{...Vue,nextTick:()=>pause?new Promise(resolve=>pending.push(resolve)):Vue.nextTick()}}});await measure(f,{raw:40,content:40,field:40});
 pause=true;Object.assign(f.dimensions,{raw:80,content:80,field:80});let returned=false;const older=f.ui.measure().then(()=>returned=true);pending.shift()();for(let i=0;i<8&&!pending.length;i++)await Promise.resolve();const oldCommit=pending.shift();
 Object.assign(f.dimensions,{raw:60,content:60,field:60});const latest=f.ui.measure();assert.equal(pending.length,1);oldCommit();for(let i=0;i<8;i++)await Promise.resolve();assert.equal(returned,false);
 pause=false;pending.splice(0).forEach(resolve=>resolve());await latest;await older;assert.equal(returned,true);assert.equal(f.ui.height.value,116);
});
