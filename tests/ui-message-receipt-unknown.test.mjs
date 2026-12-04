import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {parse,compileTemplate} from '@vue/compiler-sfc';
import {parse as parseTemplate} from '@vue/compiler-dom';
import ts from 'typescript';
import * as Vue from 'vue';
import {renderToString} from '@vue/server-renderer';
import {createConversationOutbox} from '../src/ui/conversation-outbox.mjs';

const timeline=parse(await readFile(new URL('../src/ui/components/MessageTimeline.vue',import.meta.url),'utf8')).descriptor;
const app=parse(await readFile(new URL('../src/ui/App.vue',import.meta.url),'utf8')).descriptor;
function find(node,predicate){if(predicate(node))return node;for(const child of node.children??[]){const found=find(child,predicate);if(found)return found;}}
const footer=find(parseTemplate(timeline.template.content),node=>node.type===1&&node.props?.some(prop=>prop.name==='class'&&prop.value?.content==='message-footer')&&node.loc.source.includes('queryReceipt'));
assert.ok(footer,'actual message footer exists');
function evaluate(code,context={}){const module={exports:{}};vm.runInNewContext(ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{module,exports:module.exports,require:()=>Vue,...context});return module.exports;}
const footerResult=compileTemplate({source:footer.loc.source,filename:'MessageTimeline.vue',id:'unknown-footer'});assert.deepEqual(footerResult.errors,[]);
const footerRender=evaluate(footerResult.code).render;
const timelineAst=ts.createSourceFile('MessageTimeline.ts',timeline.scriptSetup.content,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
const deliveryIssueNode=timelineAst.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='hasDeliveryIssue');
assert.ok(deliveryIssueNode,'actual timeline receipt visibility guard exists');
const appAst=ts.createSourceFile('App.ts',app.scriptSetup.content,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
const queryNode=appAst.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='queryMessageReceipt');assert.ok(queryNode);
const snapshotWatch=appAst.statements.find(node=>ts.isExpressionStatement(node)&&ts.isCallExpression(node.expression)&&node.expression.expression.getText(appAst)==='watch'&&node.expression.arguments[0]?.getText(appAst).includes('state.value.messages'));assert.ok(snapshotWatch);
const baseMessage=(extra={})=>({id:'canonical',conversationId:'original-conversation',requestId:'original-request',status:'unknown',sender:{id:'role',name:'角色',type:'character'},role:'assistant',createdAt:'2026-11-05T00:00:00Z',text:'已持久化的内容',...extra});
async function renderFooter(message,{canQueryReceipt=true}={}){
 const inputFor=()=>undefined;
 const {hasDeliveryIssue}=evaluate(deliveryIssueNode.getText(timelineAst)+'\nexports.hasDeliveryIssue=hasDeliveryIssue;',{inputFor});
 const events=[],context={message,canQueryReceipt,inputFor,hasDeliveryIssue,visibleInputFor:()=>undefined,associatedRounds:new Map(),emit:(...args)=>events.push(args)};
 let vnode;const instance=Vue.createSSRApp({render(){vnode=footerRender.call(this,this,[]);return vnode},setup:()=>context});instance.component('RoundUsage',{render:()=>null});
 const html=await renderToString(instance);
 function buttons(node,result=[]){if(!node||typeof node!=='object')return result;if(node.type==='button')result.push(node);if(Array.isArray(node.children))for(const child of node.children)buttons(child,result);return result;}
 return {html,events,buttons:buttons(vnode)};
}
function queryFixture(t,{capability=true,initial=[]}={}){
 const state=Vue.ref({messages:initial}),calls=[],toasts=[],actions=[],entries=Vue.reactive([]),outbox=createConversationOutbox({entries}),inputCapabilities=Vue.ref({messageSendReceiptsV1:capability});
 const request=(url,body,method)=>new Promise((resolve,reject)=>calls.push({url,body,method,resolve,reject}));
 let refreshed=[];const refresh=async()=>{actions.push('refresh');state.value={messages:refreshed};};
 const historyScope=Vue.ref('original-conversation'),historyPages=Vue.reactive(new Map());
 const context={state,outbox,historyScope,historyPages,inputCapabilities,request,refresh,rememberDirectReceipt(){},toast:text=>toasts.push(text),friendlyError:error=>error.message,watch:Vue.watch};
 const query=evaluate(queryNode.getText(appAst)+'\nexports.queryMessageReceipt=queryMessageReceipt;',context).queryMessageReceipt;
 const scope=Vue.effectScope();scope.run(()=>evaluate(snapshotWatch.getText(appAst),context));t.after(()=>scope.stop());
 return {query,state,calls,toasts,actions,outbox,entries,inputCapabilities,setRefreshed:messages=>refreshed=messages};
}
const receipt=message=>({conversationId:message.conversationId,requestId:message.requestId,acceptance:'persisted',status:'unknown',deliveryUncertain:true,messageIds:[message.id],messages:[message],message});

test('only failure and uncertainty render actionable local error footers',async()=>{
 for(const status of ['preparing','sending','accepted'])assert.doesNotMatch((await renderFooter(baseMessage({localPending:true,localStatus:status}))).html,/message-footer/);
 for(const [localStatus,label] of [['failed','发送失败'],['unknown','发送结果待确认']])assert.ok((await renderFooter(baseMessage({localPending:true,localStatus,status:'sending'}))).html.includes(label));
});

test('canonical unknown and delivery-uncertain messages retain an accessible readonly query action',async()=>{
 for(const message of [baseMessage(),baseMessage({status:'delivered',deliveryUncertain:true})]){
  const rendered=await renderFooter(message);assert.match(rendered.html,/发送结果待确认/);assert.match(rendered.html,/>检查状态<\/button>/);assert.equal(rendered.buttons.length,1);
  rendered.buttons[0].props.onClick({});assert.equal(rendered.events.length,1);assert.equal(rendered.events[0][0],'queryReceipt');assert.equal(rendered.events[0][1],message,'the original DTO, including request identity, is emitted');
 }
 const noCapability=await renderFooter(baseMessage(),{canQueryReceipt:false});assert.match(noCapability.html,/发送结果待确认/);assert.equal(noCapability.buttons.length,0);
 const noId=await renderFooter(baseMessage({requestId:undefined}));assert.match(noId.html,/发送结果待确认/);assert.equal(noId.buttons.length,0);
 const delivered=await renderFooter(baseMessage({status:'delivered'}));assert.doesNotMatch(delivered.html,/发送结果待确认|查询发送结果/);
 const sending=await renderFooter(baseMessage({status:'sending'}));assert.doesNotMatch(sending.html,/message-footer/);assert.doesNotMatch(sending.html,/发送结果待确认/);
});

test('actual App query uses the original escaped conversation/request IDs and never posts or sends',async t=>{
 const f=queryFixture(t),message=baseMessage({conversationId:'original/conversation',requestId:'original?request'}),pending=f.query(message);
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].url,'/conversations/original%2Fconversation/send-requests/original%3Frequest');assert.equal(f.calls[0].body,undefined);assert.equal(f.calls[0].method,undefined,'api.request with no body performs GET');
 f.setRefreshed([message]);f.calls[0].resolve(receipt(message));await pending;
 assert.deepEqual(f.actions,['refresh']);assert.deepEqual(f.toasts,['发送结果仍待确认']);assert.equal(f.calls.length,1);assert.equal(f.state.value.messages[0].conversationId,message.conversationId);
 f.inputCapabilities.value.messageSendReceiptsV1=false;await f.query(message);await f.query(baseMessage({requestId:undefined}));assert.equal(f.calls.length,1,'capability and identity guards produce no network call');
});

test('foreign and failed query results neither reconcile another request nor dispatch a retry',async t=>{
 for(const patch of [{conversationId:'other-conversation'},{requestId:'other-request'}]){
  const f=queryFixture(t),message=baseMessage(),entry=f.outbox.enqueue({text:message.text,requestId:message.requestId},{id:message.conversationId},{id:'role',name:'角色',type:'character'});f.outbox.mark(message.conversationId,message.requestId,'unknown');
  const pending=f.query(message);f.calls[0].resolve({...receipt(message),...patch});await pending;
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].body,undefined);assert.deepEqual(f.actions,[]);assert.deepEqual(f.toasts,['发送回执不匹配']);assert.equal(entry.confirmed,false);assert.equal(entry.status,'unknown');
 }
 const f=queryFixture(t),pending=f.query(baseMessage());f.calls[0].reject(new Error('只读查询失败'));await pending;assert.deepEqual(f.toasts,['只读查询失败']);assert.deepEqual(f.actions,[]);assert.equal(f.calls.length,1);
});

test('canonical refresh takes over the local echo with its render key while unknown presentation remains visible',async t=>{
 const f=queryFixture(t),message=baseMessage(),entry=f.outbox.enqueue({text:message.text,requestId:message.requestId},{id:message.conversationId},{id:'role',name:'角色',type:'character'});
 f.outbox.mark(message.conversationId,message.requestId,'unknown');const local=f.outbox.messages(message.conversationId,[]);assert.equal(local.length,1);assert.equal(local[0].localPending,true);assert.equal(local[0].renderKey,entry.renderKey);
 const pending=f.query(message);f.setRefreshed([message]);f.calls[0].resolve(receipt(message));await pending;
 const projected=f.outbox.messages(message.conversationId,f.state.value.messages);assert.equal(projected.length,1);assert.equal(projected[0].id,message.id);assert.equal(projected[0].localPending,false);assert.equal(projected[0].renderKey,entry.renderKey);assert.equal(projected[0].status,'unknown');
 const rendered=await renderFooter(projected[0]);assert.match(rendered.html,/发送结果待确认/);assert.equal(rendered.buttons.length,1);rendered.buttons[0].props.onClick({});assert.equal(rendered.events[0][1].requestId,'original-request');
 // Replacing the snapshot executes App's actual synchronous watcher, not a hand-written reconciliation copy.
 f.state.value={messages:[{...message,deliveryUncertain:true,status:'accepted'}]};const refreshed=f.outbox.messages(message.conversationId,f.state.value.messages);assert.equal(refreshed.length,1);assert.equal(refreshed[0].renderKey,entry.renderKey);assert.equal(refreshed[0].localPending,false);
 const retained=await renderFooter(refreshed[0]);assert.match(retained.html,/发送结果待确认/);assert.equal(retained.buttons.length,1);assert.equal(f.calls.filter(call=>call.body!==undefined).length,0);
});
