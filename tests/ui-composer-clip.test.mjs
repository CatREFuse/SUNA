import test from 'node:test';
import assert from 'node:assert/strict';
import {baseParse} from '@vue/compiler-dom';
import {cascade,cloneState,scope,descriptor,css,host,tick} from './composer-render-host.mjs';

function clipped(node,environment){const computed=cascade(node,environment);assert.equal(computed['overflow-x'],'clip');assert.equal(computed['overflow-y'],'clip');return computed;}

test('compiled scoped shell clipping applies in compact, first-expanded and settled states across both themes and reduced motion',async t=>{
 const f=await host(t);assert.equal(f.shell.style.height,'44px');assert.equal(f.shell.props[scope],'');
 const compact=cloneState(f.shell);f.states.length=0;f.setFieldHeight(40);f.props.text='第一行\n第二行';await tick();await f.exposed.value.measure();await tick();
 const early=f.states.find(state=>state.className?.includes('is-expanded')&&state.height==='44px');assert.ok(early,'actual Vue patches expanded children while the numeric outer frame still holds 44px');assert.ok(Number.parseFloat(f.shell.style.height)>=96,'the real measurement function targets at least 96px after expansion');
 const first=cloneState(f.shell,{class:early.className,'data-snap-height':early.snap});first.style.height='44px';
 const transition=Object.entries(f.shell.props).find(([key])=>key.toLowerCase()==='ontransitionend')[1];transition({target:f.shell,propertyName:'height'});await tick();assert.equal(f.shell.props['data-snap-height'],true);
 const settled=cloneState(f.shell);
 for(const theme of ['light','dark'])for(const reduce of [false,true]){
  f.html.props['data-theme']=theme;
  for(const [name,node]of [['compact',compact],['first-expanded',first],['settled',settled]]){
   const computed=clipped(node,{theme,reduce});assert.deepEqual(computed['transition-duration'],name==='settled'?[0,reduce?120:300,150,150]:[reduce?120:300,reduce?120:300,150,150],`${name}/${theme}/${reduce?'reduce':'normal'} retains the original height/radius/color timing`);
  }
 }
});

test('cascade evaluation includes scoped attributes, specificity, source order and important shorthand resets',async t=>{
 const f=await host(t),node=cloneState(f.shell,{class:'chat-composer is-expanded is-handoff'});
 const reduced=cascade(node,{reduce:true,theme:'dark'});assert.deepEqual(reduced['transition-duration'],[0],'important handoff shorthand resets durations despite later normal reduced-motion longhands');assert.equal(reduced['overflow-x'],'clip');
 assert.equal(cascade(node,{reduce:false},`.chat-composer[${scope}]{overflow:hidden}`)['overflow-x'],'hidden');
 assert.equal(cascade(node,{reduce:false},`.chat-composer[${scope}]{overflow:hidden!important}.chat-composer.is-expanded[${scope}]{overflow:visible}`)['overflow-x'],'hidden','importance beats a later more specific normal rule');
 assert.equal(cascade(node,{reduce:false},`.chat-composer[${scope}]{overflow:hidden!important}.chat-composer.is-expanded[${scope}]{overflow:clip!important}`)['overflow-x'],'clip','specificity resolves equally important rules');
 const unscoped=cloneState(node,{[scope]:undefined});assert.equal(cascade(unscoped)['overflow-x'],undefined,'scoped attributes are required for a match');
 assert.equal(cascade(node,{reduce:false},`@media(prefers-reduced-motion:reduce){.chat-composer[${scope}]{overflow:hidden}}`)['overflow-x'],'clip');
 assert.equal(cascade(node,{reduce:true},`@media(prefers-reduced-motion:reduce){.chat-composer[${scope}]{overflow:hidden}}`)['overflow-x'],'hidden','media activation participates in source-order cascade');
});

test('form API remains separate from the numeric clipped shell and pad owns its own clipping margin',async t=>{
 const f=await host(t);assert.equal(f.exposed.value.root,f.form);assert.equal(f.exposed.value.shell,f.shell);assert.notEqual(f.form,f.shell);
 assert.equal(f.shell.parent,f.form);assert.equal(f.form.style.height,undefined);assert.equal(f.shell.style.height,'44px');
 const pad=f.nodes(node=>node.props?.class==='chat-composer-pad')[0],computed=cascade(pad,{reduce:false,theme:'dark'});assert.equal(pad.parent,f.shell);assert.equal(computed['overflow-x'],'clip');assert.equal(computed['overflow-y'],'clip');assert.equal(computed['overflow-clip-margin'],'border-box');
 assert.equal(cascade(f.shell,{reduce:false})['overflow-clip-margin'],undefined,'inner pad margin must not be mechanically applied to the frame');
 const flat=node=>[node,...(node.children??[]).flatMap(flat)];const elements=flat(baseParse(descriptor.template.content)).filter(node=>node.type===1);const ref=name=>elements.find(node=>node.props.some(p=>p.type===6&&p.name==='ref'&&p.value?.content===name));
 assert.equal(ref('root').tag,'form');assert.equal(ref('shell').tag,'div');assert.ok(ref('shell').props.some(p=>p.type===7&&p.name==='on'&&p.arg?.content==='transitionend'));
});

test('actual Vue Teleport menu and real image viewer are outside the form clipping ancestry and keep their state behavior',async t=>{
 const f=await host(t),plus=f.nodes(node=>node.tag==='button'&&node.props['aria-label']==='插入附件')[0];f.click(plus);await tick();
 let menu=f.nodes(node=>node.props?.role==='menu')[0];assert.ok(menu);assert.equal(menu.parent,f.body,'Vue Teleport inserted the menu into the actual configured body host');assert.equal(f.ancestors(menu).includes(f.form),false);assert.equal(menu.popoverOpen,true);assert.equal(plus.props['aria-expanded'],true);clipped(f.shell,{reduce:false,theme:'dark'});
 f.click(plus);await tick();assert.equal(f.nodes(node=>node.props?.role==='menu').length,0);assert.equal(plus.props['aria-expanded'],false);
 f.props.attachments=[{key:'image',name:'isolated.png',kind:'image',status:'ready',previewUrl:'http://localhost/isolated.png',mime:'image/png',size:8}];await tick();
 const preview=f.nodes(node=>node.tag==='button'&&node.props['aria-label']==='预览附件：isolated.png')[0];preview.focus();f.click(preview);await tick();
 const dialog=f.nodes(node=>node.tag==='dialog')[0],image=f.nodes(node=>node.tag==='img'&&node.props.alt==='isolated.png')[0];assert.equal(dialog.open,true,'the image viewer invokes the isolated host showModal API');assert.equal(dialog.props['aria-label'],'图片预览');assert.ok(image);assert.equal(f.ancestors(image).includes(dialog),true);assert.equal(f.ancestors(dialog).includes(f.form),false);assert.equal(f.nodes(node=>node.props?.role==='menu').length,0);assert.deepEqual(f.events,[['preview','image']]);clipped(f.shell,{reduce:true,theme:'light'});
 f.click(f.nodes(node=>node.tag==='button'&&node.props['aria-label']==='关闭图片预览')[0]);await tick();assert.equal(dialog.open,false);assert.equal(f.nodes(node=>node.tag==='img'&&node.props.alt==='isolated.png').length,0);assert.equal(f.props.attachments.length,1,'closing preview leaves the draft attachment in place');
 f.click(plus);await tick();menu=f.nodes(node=>node.props?.role==='menu')[0];assert.equal(menu.parent,f.body);assert.equal(f.ancestors(menu).includes(f.form),false);assert.equal(menu.popoverOpen,true);clipped(f.shell,{reduce:true,theme:'dark'});
});
