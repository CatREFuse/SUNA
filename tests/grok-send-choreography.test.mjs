import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import {parse} from '@vue/compiler-sfc';

const source=await fs.readFile(new URL('../src/ui/App.vue',import.meta.url),'utf8');
const script=parse(source).descriptor.scriptSetup.content;
const ast=ts.createSourceFile('App.vue.ts',script,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
const names=new Set(['send','invalidateSendAnimation','sendVisibilityChanged']);
const declarations=new Set(['sendAnimation','sendAnimationRevision']);
const functions=ast.statements.filter(node=>ts.isFunctionDeclaration(node)&&names.has(node.name?.text));
const variables=ast.statements.filter(node=>ts.isVariableStatement(node)&&node.declarationList.declarations.some(item=>ts.isIdentifier(item.name)&&declarations.has(item.name.text)));
const watchers=ast.statements.filter(node=>ts.isExpressionStatement(node)&&ts.isCallExpression(node.expression)&&node.expression.expression.getText(ast)==='watch'&&/invalidateSendAnimation|activeSendAnimation/.test(node.expression.arguments[1]?.getText(ast)??''));
assert.equal(functions.length,3,'test executes current production send and invalidation functions');
assert.equal(variables.length,2,'revision and animation ownership protect deferred visual setup');
assert.equal(watchers.length,2,'selection and same-conversation visibility invalidation remain wired');
const included=new Set([...functions,...variables,...watchers]);
const production=ast.statements.filter(node=>included.has(node)).map(node=>node.getText(ast)).join('\n');
const code=ts.transpileModule(production,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const flush=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};

/** The exact App send and visibility watchers run here. Only their boundaries are
 * controlled: controller, Vue ticks/layout, animation and the already-tested outbox.
 * Like the real controller, dispatch awaits whatever onPrepared actually returns.
 */
function harness({receipts=true,composerCleared=true,skipPrepared=false,nullMotion=false,throwMotion=false}={}){
 const ticks=[],measures=[],preparedReturns=[],dispatches=[],enqueue=[],marks=[],reconciliations=[],scrolls=[],bindings=[];
 const transport=deferred(),animationFinished=deferred(),animations=[],animationRequests=[],reads=[];
 const payload={requestId:'request-a',conversationId:'conversation-a',text:'real draft'};
 const rowContent={isConnected:true},row={dataset:{renderKey:'render-a'},querySelector:selector=>selector==='.entry-content'?rowContent:null};
 const context={
  awaitingReplyHistory:{value:false},nativePickerPending:{value:false},directPolicy:{value:{unavailable:''}},rememberDirectReceipt(){},designPreview:false,current:{value:{id:'conversation-a',channel:'desktop'}},selected:{value:'conversation-a'},workspace:{sending:{}},
  channelSendBlocked:{value:false},attachmentSendError:{value:''},composerAttachments:{value:[{key:'image-a',name:'a.png',kind:'image',status:'ready'}]},
  channelSender:{value:{id:'character-a',name:'Character A'}},channelSenderId:{value:'character-a'},inputCapabilities:{value:{messageSendReceiptsV1:receipts}},
  composerView:{value:{root:{isConnected:true},shell:{isConnected:true},startMorph(){return {finish(){}}},measure(){const gate=deferred();measures.push(gate);return gate.promise;}}},
  chatSection:{value:true},workspaceSize:{value:{narrow:false}},mobileChat:{value:true},document:{hidden:false},state:{value:{messages:[]}},
  timelineView:{value:{scrollToEnd:options=>scrolls.push(options),reserveSendMorph:()=>({release(){}})}},timeline:{value:{querySelectorAll:()=>[row]}},
  nextTick(){const gate=deferred();ticks.push(gate);return gate.promise;},
  createSendAnimation(source){animationRequests.push(source);if(throwMotion)throw Error('visual-only failure');if(nullMotion)return null;const entry={cancelled:false,cancels:0,plays:[],cancel(){this.cancelled=true;this.cancels++;},play(target){if(this.cancelled)return Promise.resolve();this.plays.push(target);return animationFinished.promise;}};animations.push(entry);return entry;},
  outbox:{enqueue(...args){enqueue.push(args);return {renderKey:'render-a'};},mark(...args){marks.push(args);},reconcile(...args){reconciliations.push(args);}},
  conversationController:{async send(id,options){
   const preparedPayload={...payload,conversationId:id,requestId:id==='conversation-a'?'request-a':`request-${id}`};
   if(!skipPrepared){const result=options.onPrepared({payload:preparedPayload,composerCleared});preparedReturns.push(result);await result;}
   dispatches.push(id);const result=await transport.promise;if(!skipPrepared)options.onResult(result,{payload:preparedPayload});return result;
  }},
  watch(target,callback){bindings.push({target,callback});},readVisible(){reads.push('visible');},cancelCapture(){},captureRoleOpen:{value:false},measureComposer(){},
 };
 vm.createContext(context);vm.runInContext(code+'\nthis.invokeSend=send;this.activeEntry=()=>null;this.animationRevision=()=>sendAnimationRevision;this.dispatchVisibility=sendVisibilityChanged;',context);
 const selectedWatcher=bindings.find(item=>item.target===context.selected)?.callback;
 const visibilityWatcher=bindings.find(item=>typeof item.target==='function')?.callback;
 return {context,ticks,measures,preparedReturns,dispatches,enqueue,marks,reconciliations,scrolls,animations,animationRequests,reads,transport,animationFinished,rowContent,
  send:()=>context.invokeSend(),active:()=>context.activeEntry(),
  switchConversation(id){context.selected.value=id;context.current.value={id,channel:'desktop'};selectedWatcher?.();},
  hideChat(){context.chatSection.value=false;visibilityWatcher?.(false);},
  mobile(value){context.workspaceSize.value.narrow=true;context.mobileChat.value=value;visibilityWatcher?.(context.chatSection.value&&value);},
  documentVisible(value){context.document.hidden=!value;context.dispatchVisibility();},
  ack(receipt={acceptance:'persisted',status:'delivered'}){transport.resolve(receipt);},
  async render(){let budget=12;while((ticks.length||measures.length)&&budget--){if(ticks.length)ticks.shift().resolve();else measures.shift().resolve();await flush();}assert.ok(budget>0,'visual continuation must settle without an unbounded frame loop');},

 };
}

test('onPrepared synchronously enqueues and marks; rendering and measurement never gate transport',async()=>{
 const h=harness();assert.equal(h.send(),undefined);await flush();assert.equal(h.preparedReturns[0],undefined);assert.equal(h.enqueue.length,1);assert.equal(h.marks[0][2],'sending');assert.deepEqual(h.dispatches,['conversation-a']);assert.equal(h.animationRequests.length,1);h.ticks.shift().resolve();await flush();assert.equal(h.measures.length,1);h.ack();await flush();assert.equal(h.reconciliations.length,1);await h.render();assert.equal(h.animations[0].plays.length,1);
});
test('fast acknowledgement preserves the single morph continuation without replay or forced scroll',async()=>{
 const h=harness();h.send();h.ack();await flush();await h.render();assert.equal(h.animations[0].plays.length,1);assert.equal(h.animationRequests.length,1);assert.equal(h.reconciliations.length,1);
});
test('late rejection remains scoped to original conversation after switching and does not scroll it',async()=>{
 const h=harness();h.send();h.switchConversation('conversation-b');await h.render();assert.equal(h.scrolls.length,0);h.ack({acceptance:'rejected',status:'failed',error:'late'});await flush();assert.equal(h.marks.at(-1)[0],'conversation-a');assert.equal(h.marks.at(-1)[2],'failed');assert.equal(h.context.selected.value,'conversation-b');
});
test('unprepared, unavailable receipts or uncleared composer never schedule reset/scroll',async()=>{
 for(const options of [{skipPrepared:true},{receipts:false},{composerCleared:false}]){const h=harness(options);h.send();h.ack();await flush();assert.equal(h.ticks.length,0);assert.equal(h.measures.length,0);assert.equal(h.scrolls.length,0);assert.equal(h.animationRequests.length,0);assert.equal(h.dispatches.length,1);}
});
test('A to B to A, mobile return, and document hide retire deferred reset continuations',async()=>{
 for(const invalidate of [h=>{h.switchConversation('conversation-b');h.switchConversation('conversation-a')},h=>{h.mobile(false);h.mobile(true)},h=>{h.documentVisible(false);h.documentVisible(true)}]){const h=harness();h.send();h.ticks.shift().resolve();await flush();assert.equal(h.measures.length,1);invalidate(h);h.measures.shift().resolve();await flush();assert.equal(h.scrolls.length,0);assert.equal(h.ticks.length,0);h.ack();await flush();}
});
test('replaced or disconnected composer is not measured by an older reset ticket',async()=>{
 for(const change of ['ref','root']){const h=harness();h.send();if(change==='ref')h.context.composerView.value={root:{isConnected:true},shell:{isConnected:true},startMorph(){return {finish(){}}},measure(){throw Error('wrong composer')}};else h.context.composerView.value.root.isConnected=false;await h.render();assert.equal(h.measures.length,0);assert.equal(h.scrolls.length,0);h.ack();await flush();}
});
test('after measurement a retired ticket cannot scroll; a newer ticket remains independent',async()=>{
 const h=harness();h.send();h.ticks.shift().resolve();await flush();h.measures.shift().resolve();await flush();assert.equal(h.ticks.length,1);h.switchConversation('conversation-b');h.switchConversation('conversation-a');h.ticks.shift().resolve();await flush();assert.equal(h.scrolls.length,0);h.ack();await flush();h.send();await h.render();assert.equal(h.animations.at(-1).plays.length,1);assert.equal(h.animationRequests.length,2);
});

 test('a visual capture failure never rejects dispatch or changes receipt reconciliation',async()=>{const h=harness({throwMotion:true});h.send();await flush();assert.deepEqual(h.dispatches,['conversation-a']);h.ack();await h.render();assert.equal(h.reconciliations.length,1);assert.equal(h.scrolls.length,1)});
