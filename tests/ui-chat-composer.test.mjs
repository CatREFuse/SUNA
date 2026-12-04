import test from 'node:test';
import assert from 'node:assert/strict';
import * as Vue from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as attachments from '../src/ui/composer-attachments.mjs';

const create=(t,props={})=>componentFixture(t,'components/ChatComposer.vue',{text:'',attachments:[],...props},{modules:{'../composer-attachments.mjs':attachments},globals:{location:{origin:'http://fixture.invalid'}}});
function key(name,extra={}){return {key:name,keyCode:13,isComposing:false,shiftKey:false,prevented:false,stopped:false,preventDefault(){this.prevented=true},stopPropagation(){this.stopped=true},...extra};}

test('composer preserves controlled drafts, sends Enter once, allows Shift+Enter, and does not intercept IME commit',async t=>{
 const sent=[],f=await create(t,{text:'draft',onSend:()=>sent.push('send')});
 const enter=key('Enter');f.ui.textKey(enter);assert.equal(enter.prevented,true);assert.equal(sent.length,1);assert.equal(f.props.text,'draft');
 const multiline=key('Enter',{shiftKey:true});f.ui.textKey(multiline);assert.equal(multiline.prevented,false);assert.equal(sent.length,1);
 for(const event of [key('Enter',{isComposing:true}),key('Enter',{keyCode:229})]){f.ui.textKey(event);assert.equal(event.prevented,false);}
 f.ui.composing.value=true;const commit=key('Enter');f.ui.textKey(commit);assert.equal(commit.prevented,false);assert.equal(sent.length,1);
 f.ui.compositionEnd();f.props.sending=true;await Vue.nextTick();f.ui.textKey(key('Enter'));assert.equal(sent.length,1,'inflight send blocks duplicate submission');
 f.ui.textModel.value='next draft';assert.equal(f.props.text,'draft','child does not mutate parent-owned text');
});

test('sending keeps file selection usable; disabled and canceled selections emit nothing; same file can be reselected',async t=>{
 const changes=[],file=new File(['sample'],'sample.txt',{type:'text/plain'}),f=await create(t,{sending:true,onFiles:(files,source)=>changes.push({files,source})});
 const input={files:[file],value:'fake-native-selection'};
 f.ui.chooseFiles({target:input},'file');assert.equal(input.value,'');assert.equal(changes.length,1);assert.equal(changes[0].files[0],file);assert.equal(changes[0].source,'file');
 input.value='same-again';f.ui.chooseFiles({target:input},'file');assert.equal(changes.length,2);assert.equal(input.value,'');
 f.ui.chooseFiles({target:{files:[],value:''}},'image');assert.equal(changes.length,2);
 f.props.disabled=true;await Vue.nextTick();input.value='blocked';f.ui.chooseFiles({target:input},'image');assert.equal(changes.length,2);assert.equal(input.value,'');
});

test('menu skips unavailable screenshot action, wraps navigation, restores trigger on Escape, and routes real picker actions',async t=>{
 let focus=-1,restored=0,hidden=0,captured=0,files=0,images=0;
 const f=await create(t,{onCapture:()=>captured++});
 f.ui.plus.value={getBoundingClientRect:()=>({left:20,top:500,bottom:528}),focus:()=>restored++};
 f.ui.menu.value={offsetHeight:110,showPopover(){},hidePopover(){hidden++},querySelectorAll:()=>[0,1,2].map(index=>({focus:()=>focus=index}))};
 f.ui.fileInput.value={click:()=>files++};f.ui.imageInput.value={click:()=>images++};
 await f.ui.openMenu();assert.equal(focus,0);f.ui.menuKey(key('ArrowUp'));assert.equal(focus,1);f.ui.menuKey(key('Home'));assert.equal(focus,0);f.ui.menuKey(key('End'));assert.equal(focus,1);
 const escape=key('Escape');f.ui.menuKey(escape);assert.equal(f.ui.menuOpen.value,false);assert.equal(restored,1);assert.equal(escape.stopped,true);
 f.ui.menuAction(0);f.ui.menuAction(1);f.ui.menuAction(2);assert.equal(files,1);assert.equal(images,1);assert.equal(captured,0);
 f.props.captureAvailable=true;await Vue.nextTick();await f.ui.openMenu('last');assert.equal(focus,2);f.ui.menuAction(2);assert.equal(captured,1);assert.ok(hidden>0);
});

test('compact height remains 44; attachments, reply and multiline content expand; text height is capped',async t=>{
 const f=await create(t,{text:'one line'}),field={value:'one line',scrollHeight:20,style:{},get offsetHeight(){return Number.parseFloat(this.style.height??'20')}};
 f.ui.textarea.value=field;await f.ui.measure();assert.equal(f.ui.height.value,44);assert.equal(f.ui.expanded.value,false);
 f.props.attachments=[{key:'image',name:'a.png',kind:'image',status:'ready'}];f.ui.attachmentRow.value={offsetHeight:88};f.ui.content.value={offsetHeight:114};await f.ui.measure();assert.equal(f.ui.expanded.value,true);assert.equal(f.ui.height.value,170);
 f.props.reply={messageId:'reply',senderName:'Person',text:'quoted'};f.ui.replyRow.value={offsetHeight:44};f.ui.content.value.offsetHeight=164;await f.ui.measure();assert.equal(f.ui.height.value,220);
 f.props.attachments=[];f.props.reply=undefined;field.value='a\nb';field.scrollHeight=300;f.ui.content.value.offsetHeight=120;await f.ui.measure();assert.equal(f.ui.textHeight.value,300);assert.equal(f.ui.height.value,176);
});

test('attachment removal is controlled and conversation changes close local menus/previews without deleting drafts',async t=>{
 const removed=[],seen=[],items=[{key:'a',name:'a.png',kind:'image',status:'ready',previewUrl:'blob:owned'}],f=await create(t,{text:'keep',attachments:items,onDetach:id=>removed.push(id),onPreview:id=>seen.push(id)});
 f.ui.showPreview(items[0]);assert.equal(f.ui.previewKey.value,'a');assert.deepEqual(seen,['a']);f.ui.detach('a');assert.deepEqual(removed,['a']);assert.equal(f.props.attachments.length,1);
 f.ui.showPreview(items[0]);f.ui.menuOpen.value=true;f.props.conversationKey='other';await Vue.nextTick();assert.equal(f.ui.previewKey.value,'');assert.equal(f.ui.menuOpen.value,false);assert.equal(f.props.text,'keep');
});

test('display helper permits local image previews but rejects executable or cross-origin content',()=>{
 const origin='http://fixture.invalid';
 assert.equal(attachments.composerPreviewUrl('/api/assets/image',origin),'http://fixture.invalid/api/assets/image');
 assert.equal(attachments.composerPreviewUrl('blob:local-file',origin),'blob:local-file');
 assert.equal(attachments.composerPreviewUrl('data:image/png;base64,AA==',origin),'data:image/png;base64,AA==');
 for(const unsafe of ['javascript:alert(1)','file:///etc/passwd','data:text/html;base64,AA==','https://remote.invalid/image.png'])assert.equal(attachments.composerPreviewUrl(unsafe,origin),'');
 assert.equal(attachments.attachmentSize(1024),'1.0 KB');assert.equal(attachments.attachmentSize(-1),'');
});

test('a late native file selection stays assigned to the conversation that opened the picker',async t=>{
 const received=[],file=new File(['image'],'image.png',{type:'image/png'}),f=await create(t,{conversationKey:'original',onFiles:(...args)=>received.push(args)});
 f.ui.fileInput.value={click(){}};f.ui.menuAction(0);
 f.props.conversationKey='new-conversation';await Vue.nextTick();
 f.ui.chooseFiles({target:{files:[file],value:'native-selection'}},'file');
 assert.equal(received.length,1);assert.equal(received[0][2],'original');assert.equal(f.props.conversationKey,'new-conversation');
});

test('old backend attachment capability disables file and image actions independently of screenshot support',async t=>{
 let files=0,capture=0;const f=await create(t,{attachmentsAvailable:false,captureAvailable:true,onCapture:()=>capture++});
 f.ui.fileInput.value={click:()=>files++};f.ui.imageInput.value={click:()=>files++};
 f.ui.menuAction(0);f.ui.menuAction(1);f.ui.menuAction(2);assert.equal(files,0);assert.equal(capture,1);assert.deepEqual(Array.from(f.ui.enabledMenu()),[2]);
});

test('paste and drop stage exact File objects once while native text and IME stay owned by textarea',async t=>{
 const seen=[],file=new File(['original'],'sample.txt',{type:'text/plain'}),
   image=new File(['png'],'image.png',{type:'image/png'}),f=await create(t,{conversationKey:'initial',onFiles:(...args)=>seen.push(args)});
 const event=(key,transfer)=>({[key]:transfer,defaultPrevented:false,preventDefault(){this.defaultPrevented=true}});
 const textual={types:['text/plain','text/uri-list'],items:[{kind:'string'}],files:[]};
 f.ui.textarea.value={value:'',style:{},scrollHeight:20,offsetHeight:20};
 const pasteText=event('clipboardData',textual),dropText={...event('dataTransfer',textual),target:f.ui.textarea.value};
 const dropOntoShell=event('dataTransfer',textual);
 f.ui.dragOverFiles(dropOntoShell);f.ui.dropFiles(dropOntoShell);
 assert.equal(dropOntoShell.defaultPrevented,true);
 f.ui.compositionStart();
 f.ui.pasteFiles(pasteText);f.ui.dragOverFiles(dropText);f.ui.dropFiles(dropText);
 assert.equal(f.ui.composing.value,true);
 assert.equal(pasteText.defaultPrevented,false);assert.equal(dropText.defaultPrevented,false);assert.equal(seen.length,0);
 f.ui.compositionEnd();

 const pasted=event('clipboardData',{types:['Files','text/html'],items:[{kind:'file',getAsFile:()=>image},{kind:'file',getAsFile:()=>file}],files:[]});
 f.ui.pasteFiles(pasted);
 assert.equal(pasted.defaultPrevented,true);assert.deepEqual(Array.from(seen[0][0]),[image,file]);
 assert.deepEqual(seen[0].slice(1),['file','initial']);

 f.props.conversationKey='next';await Vue.nextTick();
 const transfer={types:['Files'],items:[{kind:'file',getAsFile:()=>image}],files:[image],dropEffect:'none'};
 const dragged=event('dataTransfer',transfer);
 f.ui.dragOverFiles(dragged);assert.equal(transfer.dropEffect,'copy');
 f.ui.dropFiles(dragged);assert.equal(dragged.defaultPrevented,true);
 assert.equal(seen[1][0].length,1);assert.equal(seen[1][0][0],image);
 assert.equal(seen[1][2],'next');

 const fallback=event('dataTransfer',{types:['Files'],items:[{kind:'file',getAsFile:()=>null}],files:[file]});
 f.ui.dropFiles(fallback);assert.equal(seen[2][0][0],file);
 f.props.active=false;await Vue.nextTick();
 f.ui.dropFiles(dragged);f.ui.pasteFiles(pasted);assert.equal(seen.length,3);
});

test('file transfer waits for an in-flight conversation capability and respects disabled states',async t=>{
 const seen=[],file=new File(['content'],'fixture.txt'),f=await create(t,{conversationKey:'warming',attachmentsAvailable:false,attachmentsPending:true,onFiles:(...args)=>seen.push(args)});
 const transfer={types:['Files'],files:[file],dropEffect:'none'};
 const event={dataTransfer:transfer,preventDefault(){}};
 f.ui.dragOverFiles(event);assert.equal(transfer.dropEffect,'copy');
 f.ui.dropFiles(event);
 assert.equal(seen[0][2],'warming');
 f.props.attachmentsPending=false;await Vue.nextTick();
 f.ui.dragOverFiles(event);assert.equal(transfer.dropEffect,'none');
 f.ui.dropFiles(event);assert.equal(seen.length,1);
 f.props.attachmentsAvailable=true;f.props.disabled=true;await Vue.nextTick();
 f.ui.dropFiles(event);assert.equal(seen.length,1);
});
