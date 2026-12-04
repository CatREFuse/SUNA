import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import * as Vue from 'vue';
import {parse,compileStyle,compileTemplate} from '@vue/compiler-sfc';
import {parse as templateParse} from '@vue/compiler-dom';
import postcss from 'postcss';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as geometry from '../src/ui/composer-geometry.mjs';

// Real setup, reactive prop delivery, template expressions and compiled scoped CSS.
// Geometry reads below are controlled inputs, not a browser layout/pixel simulation.
const source=await fs.readFile(new URL('../src/ui/components/ChatComposer.vue',import.meta.url),'utf8');
const descriptor=parse(source).descriptor;
const drain=async()=>{await new Promise(setImmediate);await Vue.nextTick()};
async function fixture(t,props={},options={}){
 const f=await componentFixture(t,'components/ChatComposer.vue',{text:'one line',attachments:[],active:true,conversationKey:'a',...props},{modules:{'../composer-geometry.mjs':geometry,...options.modules},globals:{location:{origin:'http://fixture.invalid'}}});
 const d={raw:20,content:20,field:20};
 f.ui.root.value={tagName:'FORM'};f.ui.shell.value={tagName:'DIV'};
 f.ui.content.value={get offsetHeight(){return d.content}};
 f.ui.fieldHost.value={scrollTop:0};f.ui.trailing.value={offsetWidth:28};
 f.ui.textarea.value={value:props.text??'one line',style:{},get scrollHeight(){return d.raw},get offsetHeight(){return d.field}};
 return {...f,d};
}
async function measure(f,d={},source='edit'){Object.assign(f.d,d);await f.ui.measure(source)}
function end(f,target=f.ui.shell.value,propertyName='height'){f.ui.frameTransitionEnd({target,propertyName})}
async function switchTo(f,key,text='restored\ndraft',raw=40){f.ui.textarea.value.value=text;Object.assign(f.d,{raw,field:raw,content:raw});f.props.text=text;f.props.conversationKey=key;await Vue.nextTick();await f.ui.measure();await drain()}
function assertHold(f,expected){assert.equal(f.ui.restoreHold.value,expected);assert.equal(f.ui.formHoldsOpenHeight.value,expected)}

test('ordinary initial editing expansion never acquires the restore-only form hold',async t=>{
 const f=await fixture(t);assert.equal(f.ui.restoreMeasurePending,false);assertHold(f,false);await measure(f);
 f.ui.textarea.value.value='first\nedit';await measure(f,{raw:40,field:40,content:40});
 assert.equal(f.ui.height.value,96);assert.equal(f.ui.heightSnap.value,false);assertHold(f,false);
 await measure(f,{raw:80,field:80,content:80},'layout');assert.equal(f.ui.height.value,136);assertHold(f,false);
 end(f);assert.equal(f.ui.heightSnap.value,true);assertHold(f,false);
});

test('initial known attachment or reply is expanded and settled at 76 before actual content measurement',async t=>{
 for(const payload of [{attachments:[{key:'i',name:'i.png',kind:'image',status:'ready'}]},{reply:{messageId:'q',text:'quoted'}}]){
  const f=await fixture(t,payload);assert.equal(f.ui.expanded.value,true);assert.equal(f.ui.expandedSettled.value,true);assert.equal(f.ui.height.value,76);assert.equal(f.ui.heightSnap.value,true);assertHold(f,false);
  await measure(f,{raw:20,content:139,field:20});assert.equal(f.ui.height.value,195);assert.equal(f.ui.heightSnap.value,true);assertHold(f,false);
 }
});

test('payload added after empty mount is an ordinary transition, not a fabricated initial settlement',async t=>{
 const f=await fixture(t,{text:''});await measure(f);
 f.props.attachments=[{key:'i',name:'i.png',kind:'image',status:'ready'}];await measure(f,{raw:20,content:114,field:20});
 assert.equal(f.ui.height.value,170);assert.equal(f.ui.expanded.value,true);assert.equal(f.ui.heightSnap.value,false);assertHold(f,false);
 end(f);assert.equal(f.ui.heightSnap.value,true);
});

test('slot restoration holds only its first unsettled expanded frame until own height end',async t=>{
 const f=await fixture(t);await measure(f);await switchTo(f,'b');assert.equal(f.ui.height.value,96);assertHold(f,true);assert.equal(f.ui.restoreMeasurePending,false);
 end(f,{},'height');end(f,f.ui.shell.value,'border-radius');assertHold(f,true);
 await measure(f,{raw:80,content:80,field:80},'layout');assert.equal(f.ui.height.value,136);assertHold(f,true);
 end(f);assertHold(f,false);assert.equal(f.ui.heightSnap.value,true);
 // Even an artificial collapse/new edit cannot consume the old slot token again.
 f.ui.textarea.value.value='';await measure(f,{raw:20,content:20,field:20});
 f.ui.textarea.value.value='later\nedit';await measure(f,{raw:40,content:40,field:40});assert.equal(f.ui.heightSnap.value,false);assertHold(f,false);
});

test('a compact restore consumes its token without holding a later ordinary expansion',async t=>{
 const f=await fixture(t);await measure(f);await switchTo(f,'b','',20);assert.equal(f.ui.height.value,44);assert.equal(f.ui.restoreMeasurePending,false);assertHold(f,false);
 f.ui.textarea.value.value='later\nedit';await measure(f,{raw:40,content:40,field:40});assert.equal(f.ui.heightSnap.value,false);assertHold(f,false);
});

test('IME and collapse release a restored form hold synchronously and never resurrect it',async t=>{
 for(const action of ['ime','collapse']){
  const f=await fixture(t);await measure(f);await switchTo(f,'b');assertHold(f,true);
  if(action==='ime'){f.ui.composing.value=true;assertHold(f,false);assert.equal(f.ui.heightSnap.value,true);f.ui.composing.value=false;await measure(f);assertHold(f,false)}
  else{f.ui.textarea.value.value='';f.props.text='';await measure(f,{raw:20,field:20,content:20});assert.equal(f.ui.expanded.value,false);assert.equal(f.ui.height.value,44);assertHold(f,false)}
 }
});

test('identical stable restored frame snaps without hold; changed or unsettled frames retain hold',async t=>{
 for(const variant of ['same','changed','unsettled']){
  const f=await fixture(t);await measure(f);f.ui.textarea.value.value='a\nb';await measure(f,{raw:40,field:40,content:40});if(variant!=='unsettled')end(f);
  await switchTo(f,'b','c\nd',variant==='changed'?80:40);
  assert.equal(f.ui.heightSnap.value,variant==='same');assertHold(f,variant!=='same');assert.equal(f.ui.height.value,variant==='changed'?136:96);
 }
});

test('hidden restoration keeps its unconsumed token; stale A-B-A continuation cannot consume final slot hold',async t=>{
 let paused=false;const pending=[];
 const f=await fixture(t,{}, {modules:{vue:{...Vue,nextTick:()=>paused?new Promise(resolve=>pending.push(resolve)):Vue.nextTick()}}});await measure(f);
 paused=true;const stale=f.ui.measure();assert.ok(pending.length);
 f.props.active=false;f.props.conversationKey='b';await Vue.nextTick();
 f.props.conversationKey='a';f.props.text='final\ndraft';f.ui.textarea.value.value='final\ndraft';Object.assign(f.d,{raw:80,field:80,content:80});await Vue.nextTick();
 assert.equal(f.ui.restoreMeasurePending,true);assertHold(f,false);const before=f.ui.height.value;
 paused=false;pending.splice(0).forEach(resolve=>resolve());await stale;await drain();
 assert.equal(f.ui.height.value,before);assert.equal(f.ui.restoreMeasurePending,true,'inactive or generation-stale measurements cannot spend the restore token');assertHold(f,false);
 f.props.active=true;await Vue.nextTick();await f.ui.measure();assert.equal(f.ui.height.value,136);assertHold(f,true);assert.equal(f.ui.restoreMeasurePending,false);
 end(f);assertHold(f,false);
});

function nodes(node,predicate,result=[]){if(predicate(node))result.push(node);for(const child of node.children??[])nodes(child,predicate,result);return result}
const template=templateParse(descriptor.template.content);
const refNode=name=>nodes(template,node=>node.type===1&&node.props?.some(prop=>prop.type===6&&prop.name==='ref'&&prop.value?.content===name))[0];
function binding(node,name,f){const prop=node.props.find(prop=>prop.type===7&&prop.name==='bind'&&prop.arg?.content===name);const context=Object.fromEntries(Object.entries({...f.ui,...f.props}).map(([k,v])=>[k,Vue.unref(v)]));return vm.runInNewContext(`(${prop.exp.content})`,context)}
test('real template and compiled CSS retain form API, target min-height, and bottom-aligned numeric shell',async t=>{
 const compiled=compileTemplate({source:descriptor.template.content,filename:'ChatComposer.vue',id:'restore-frame',compilerOptions:{bindingMetadata:undefined}});assert.deepEqual(compiled.errors,[]);
 const form=refNode('root'),shell=refNode('shell');assert.equal(form.tag,'form');assert.equal(shell.tag,'div');assert.ok(form.children.includes(shell));
 assert.ok(form.props.some(p=>p.type===7&&p.name==='on'&&p.arg?.content==='submit'&&p.modifiers.some(m=>(m.content??m)==='prevent')));
 let sends=0;const f=await fixture(t,{onSend:()=>sends++});await measure(f);assert.equal(binding(form,'style',f).minHeight,undefined);assert.equal(binding(shell,'style',f).height,'44px');
 await switchTo(f,'b');assert.equal(binding(form,'style',f).minHeight,'96px');assert.equal(binding(form,'data-holds-open-height',f),true);assert.equal(binding(shell,'style',f).height,'96px');
 end(f);assert.equal(binding(form,'style',f).minHeight,undefined);assert.equal(binding(form,'data-holds-open-height',f),undefined);assert.equal(binding(shell,'style',f).height,'96px');
 const style=compileStyle({source:descriptor.styles.map(s=>s.content).join('\n'),id:'data-v-restore-frame',filename:'ChatComposer.vue',scoped:true});assert.deepEqual(style.errors,[]);
 const rules=[];postcss.parse(style.code).walkRules(rule=>{if(rule.selector.includes('data-holds-open-height'))rules.push(rule)});
 const hold=rules.find(r=>!r.selector.includes(' .chat-composer'));assert.ok(hold.selector.includes('[data-v-restore-frame]'),'inspect compiled scoped selector');
 const declarations=Object.fromEntries(hold.nodes.filter(n=>n.type==='decl').map(n=>[n.prop,n.value]));assert.equal(declarations.display,'flex');assert.equal(declarations['flex-direction'],'column');assert.equal(declarations['justify-content'],'flex-end');
 const anchor=rules.find(r=>r.selector.includes(' .chat-composer'));assert.equal(anchor.nodes.find(n=>n.prop==='anchor-name').value,'--sand-composer-frame');
 assert.equal(f.ui.root.value.tagName,'FORM');assert.equal(typeof f.ui.focus,'function');assert.equal(typeof f.ui.measure,'function');assert.equal(f.ui.submit(),true);assert.equal(sends,1);
});
