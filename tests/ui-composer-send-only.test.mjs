// The 2026-11-05 attachment menu replaces the earlier send-only requirement.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {nextTick,ref,watch} from 'vue';
import {parse} from '@vue/compiler-sfc';
import {baseParse} from '@vue/compiler-dom';

const source=await readFile(new URL('../src/ui/App.vue',import.meta.url),'utf8');
const composerSource=await readFile(new URL('../src/ui/components/ChatComposer.vue',import.meta.url),'utf8');
const walk=node=>[node,...(node.children??[]).flatMap(walk)];
const elements=code=>walk(baseParse(parse(code).descriptor.template.content)).filter(node=>node.type===1);
const attribute=(node,name)=>node.props.find(prop=>prop.type===6&&prop.name===name)?.value?.content;
const binding=(node,name)=>node.props.find(prop=>prop.type===7&&prop.name==='bind'&&prop.arg?.content===name)?.exp?.content;
const event=(node,name)=>node.props.find(prop=>prop.type===7&&prop.name==='on'&&prop.arg?.content===name)?.exp?.content;
const app=elements(source),component=elements(composerSource),composer=app.find(node=>node.tag==='ChatComposer');

test('the main chat delegates input, attachment drafts, reply and real actions to the shared composer',()=>{
 assert.ok(composer);assert.equal(app.some(node=>node.tag==='form'&&attribute(node,'class')==='composer'),false);
 assert.equal(binding(composer,'attachments'),'composerAttachments');assert.equal(binding(composer,'reply'),'composerReply');
 assert.equal(binding(composer,'conversation-key'),'selected');assert.ok(binding(composer,'attachments-available'),'old backend capability gate must reach file/image actions');
 assert.equal(binding(composer,'voice-available'),'voiceAvailable');
 for(const [name,handler] of Object.entries({files:'insertFiles',detach:'detachAttachment',capture:'captureAttachment','clear-reply':'clearReply',send:'send'}))assert.equal(event(composer,name),handler);
 assert.equal(event(composer,'keydown'),undefined,'IME and Enter have one owner in the child component');
});

test('sending, Channel identity, upload readiness and read-only guards remain connected',()=>{
 const base={designPreview:false,currentReadOnly:false,workspace:{sending:{}},selected:'current',awaitingReplyHistory:false,channelSendBlocked:false,attachmentSendError:'',directPolicy:{unavailable:''},nativePickerPending:false,attachmentIntakePending:false,composerAttachments:[]};
 const evaluate=(name,patch={})=>Boolean(vm.runInNewContext(binding(composer,name),{...base,...patch}));
 assert.equal(evaluate('disabled'),false);assert.equal(evaluate('disabled',{designPreview:true}),true);assert.equal(evaluate('disabled',{currentReadOnly:true}),true);
 assert.equal(evaluate('sending',{workspace:{sending:{current:true}}}),true);
 assert.equal(evaluate('send-disabled'),false);assert.equal(evaluate('send-disabled',{channelSendBlocked:true}),true);
 assert.equal(evaluate('send-disabled',{awaitingReplyHistory:true}),true);assert.equal(evaluate('send-disabled',{nativePickerPending:true}),true);
 assert.equal(evaluate('send-disabled',{attachmentIntakePending:true}),true);
 assert.equal(evaluate('send-disabled',{attachmentSendError:'当前渠道不支持文件'}),true);
 for(const status of ['uploading','error'])assert.equal(evaluate('send-disabled',{composerAttachments:[{status}]}),true);
});

test('composer owns one textarea, native multi-file pickers and a send button without duplicate keyboard submit handlers',()=>{
 assert.equal(component.filter(node=>node.tag==='textarea').length,1);
 const inputs=component.filter(node=>node.tag==='input'&&attribute(node,'type')==='file');assert.equal(inputs.length,2);
 assert.ok(inputs.every(node=>node.props.some(prop=>prop.type===6&&prop.name==='multiple')));assert.equal(inputs.filter(node=>attribute(node,'accept')==='image/*').length,1);
 const textarea=component.find(node=>node.tag==='textarea');assert.equal(event(textarea,'keydown'),'textKey');
 const send=component.find(node=>node.tag==='button'&&attribute(node,'type')==='submit');assert.equal(binding(send,'aria-label'),'sendLabel');
 const label=binding(composer,'send-label');assert.equal(vm.runInNewContext(label,{directPolicy:{supported:false,busy:false}}),'发送消息');assert.equal(vm.runInNewContext(label,{directPolicy:{supported:true,busy:true}}),'补充消息');assert.equal(binding(send,'disabled'),'submitDisabled');
});

test('composer capability refresh keeps the active recording eligibility until an authoritative scope change',async()=>{
 const registration=source.match(/\n(watch\(\[selected,\(\)=>state\.value\.capabilities\?\.composerAttachmentsV1\][\s\S]+?)\nconst attachmentsAvailable=/)?.[1];
 assert.ok(registration);
 const selected=ref('original'),state=ref({capabilities:{composerAttachmentsV1:true}}),inputConfiguration=ref(null),inputConfigurationPending=ref(false),requests=[];
 const loadInputConfiguration=()=>requests.push({id:selected.value,retained:inputConfiguration.value});
 vm.runInNewContext(registration,{watch,selected,state,inputConfiguration,inputConfigurationPending,loadInputConfiguration});
 const allowed={attachments:{files:true}};
 assert.deepEqual(requests.splice(0),[{id:'original',retained:null}]);
 inputConfiguration.value=allowed;
 state.value={capabilities:{composerAttachmentsV1:true}};
 await nextTick();
 assert.equal(inputConfiguration.value.attachments.files,true);
 assert.deepEqual(requests.splice(0),[{id:'original',retained:allowed}]);
 selected.value='next';
 await nextTick();
 assert.equal(inputConfiguration.value,null);
 assert.deepEqual(requests.splice(0),[{id:'next',retained:null}]);
 inputConfiguration.value=allowed;
 state.value={capabilities:{composerAttachmentsV1:false}};
 await nextTick();
 assert.equal(inputConfiguration.value,null);
 assert.deepEqual(requests.splice(0),[{id:'next',retained:null}]);
});
