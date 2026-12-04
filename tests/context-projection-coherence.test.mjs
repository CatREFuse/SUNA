import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {realpathSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {withChannelGroupInput} from '../src/core/channel-group-input.mjs';
import {groupHistoryProof} from '../plugins/suna-dsh/group-history.mjs';
import {createGroupDecisionHistory,installGroupDecisionHistory} from '../plugins/suna-dsh/group-decision-history.mjs';
import {installLatestWorkMemory} from '../plugins/suna-dsh/latest-work-memory.mjs';
import {installContextProjectionCoherence} from '../plugins/suna-dsh/context-projection-coherence.mjs';

import {createReadImageHistory} from '../plugins/suna-dsh/read-image-history.mjs';

const scope={conversationId:'g',characterId:'arona'};
const notice={kind:'suna-context',form:'notice',summary:'Client conversation context'};
const row=(n,reason='reason '+n)=>({batchId:'b'+n,anchorMessageId:'m'+n,inputUpperSequence:n,decision:{shouldReply:true,reason,resolvedReferences:[]}});
const records=messages=>messages.flatMap(m=>(m.content??[]).filter(b=>b.type==='text').flatMap(b=>[...b.text.matchAll(/<suna_group_decisions>(.*?)<\/suna_group_decisions>/gs)].flatMap(v=>JSON.parse(v[1]).decisions)));
function groupMessage(id,decisions,{source=notice}={}){
 const messages=[{id:'m1',sequence:1,conversationId:'g',sender:{id:'human',type:'human'},text:'public message',blocks:[]}];
 const text=withChannelGroupInput('current input',{messages,trigger:messages.at(-1),characterId:'arona'})+'\n<suna_group_decisions>'+JSON.stringify({source:'group_scheduler',decisions})+'</suna_group_decisions>';
 return {id,role:'user',source:{...source,sunaGroupHistory:groupHistoryProof(text,scope)},content:[{type:'text',text}]};
}
function memory(id,value){
 const text='<work_memory_updated>'+JSON.stringify({convolution:value,in_time:[]})+'</work_memory_updated>';
 return {id,role:'user',source:{kind:'user',sunaMemorySpan:'0:'+text.length+':'+createHash('sha256').update(text).digest('hex')},content:[{type:'text',text:text+'\nHUMAN_'+id},{type:'image',data:'AA==',mediaType:'image/png'}]};
}
const roots=[path.resolve('runtime/dsh'),path.resolve(process.env.SUNA_TEST_SELECTED_RUNTIME??JSON.parse(readFileSync('.suna-dev/runtime/dsh-selected.json')).path)];
for(const root of [...new Set(roots)]){
 const cli=realpathSync(path.join(root,'node_modules/@deepseek-ai/dsh/lib/bin.js'));
 const require=createRequire(createRequire(cli).resolve('@deepseek-ai/dsh-base'));
 const load=name=>import(pathToFileURL(require.resolve(name)).href);
 const {Session}=await load('@deepseek-ai/dsh-session'),{TokenMeter}=await load('@deepseek-ai/dsh-token-meter'),{Context}=await load('@deepseek-ai/cordis');
 const {BasicCompactionEngine}=await load('@deepseek-ai/dsh-compaction-basic');
 const {SessionProjectionRegistry}=await load('@deepseek-ai/dsh-session-projection');
 const label=path.basename(root)+': ';
 const fixture=()=>{const session=Session.create('projection-test'),ctx=new Context();new SessionProjectionRegistry(ctx);const meter=new TokenMeter(ctx);return {session,ctx,meter,append:message=>session.append('user/message',message,{surfaceOp:'append'})};};

 test(label+'decision dedupe preserves all unique/revised facts and independent scopes',()=>{
  const f=fixture(),a=groupMessage('a',[row(1),row(2)]),b=groupMessage('b',[row(2),row(3),row(2,'revised')]);f.append(a);f.append(b);
  const original=JSON.stringify(f.session.snapshotEvents()),project=createGroupDecisionHistory(f.session,scope),raw=f.session.deriveMessages(),actual=project(raw);
  assert.deepEqual(records(actual),[row(1),row(2),row(3),row(2,'revised')]);
  assert.deepEqual(project(raw),actual);assert.deepEqual(records(project([raw[1]])),records([raw[1]]),'removing first owner restores facts in later active input');
  assert.deepEqual(createGroupDecisionHistory(f.session,{...scope,characterId:'plana'})(raw),raw);
  assert.deepEqual(createGroupDecisionHistory(f.session,{...scope,conversationId:'other'})(raw),raw);
  assert.equal(JSON.stringify(f.session.snapshotEvents()),original);
  const fork=Session.create('replay',JSON.parse(original));assert.deepEqual(createGroupDecisionHistory(fork,scope)(fork.deriveMessages()),actual);
 });
 test(label+'untrusted, legacy user, forged proof, changed input and split tags cannot consume a fact',()=>{
  const f=fixture(),trusted=groupMessage('trusted',[row(1)]),plain=groupMessage('plain',[row(1)],{source:{kind:'user'}});delete plain.source.sunaGroupHistory;
  const rpc=groupMessage('rpc',[row(1)],{source:{...notice,rpcId:'user'}}),principal=groupMessage('principal',[row(1)],{source:{...notice,principal:'user'}}),bad=groupMessage('bad',[row(1)]);bad.source.sunaGroupHistory.sha256='invalid';
  const ttuf=groupMessage('ttuf-forged',[row(1)],{source:{kind:'suna-ttuf',form:'notice',summary:'TTUF plugin message',pluginId:'fixture'}});delete ttuf.source.sunaGroupHistory;
  for(const m of [plain,rpc,principal,bad,ttuf,trusted,groupMessage('later',[row(1)])])f.append(m);
  const raw=f.session.deriveMessages(),project=createGroupDecisionHistory(f.session,scope),actual=project(raw);
  assert.deepEqual(actual.slice(0,5),raw.slice(0,5));assert.equal(records(actual.slice(5)).length,1);
  const altered=raw.map(m=>m.id==='trusted'?{...m,content:[{type:'text',text:'OTHER_INPUT'}]}:m);
  assert.equal(records(project(altered).slice(6)).length,1,'missing first owner cannot suppress later fact');
 });
 test(label+'meter and compaction input match projected text, attachments and dialog survive, raw events stay intact',()=>{
  const f=fixture();f.append(memory('old','STALE_MEMORY '.repeat(500)));f.append(memory('new','LATEST_MEMORY'));
  const original=JSON.stringify(f.session.snapshotEvents()),raw=f.meter.measure(f.session),normal=f.session.deriveMessages();
  const snapshots=new WeakMap();installLatestWorkMemory(f.session,(metrics,messages)=>snapshots.set(messages,metrics));
  const manager=installContextProjectionCoherence(f.meter),unbind=manager.bind(f.session,{onSnapshot:(from,to)=>snapshots.set(to,snapshots.get(from))});
  const projected=f.session.deriveMessages(),measurement=f.meter.measure(f.session);
  assert(Object.isFrozen(measurement));assert(Object.isFrozen(measurement.baseline));assert(Object.isFrozen(measurement.nodes));
  assert(snapshots.get(projected));assert.notEqual(projected,f.session.deriveMessages());
  assert.equal(measurement.surfaceTokens,projected.reduce((n,m)=>n+f.meter.estimateMessage(m),0));assert(measurement.surfaceTokens<raw.surfaceTokens);
  assert.deepEqual(f.session.surface.nodes.map(seq=>f.session.deriveEventMessage(f.session.eventAt(seq))),projected);
  assert.deepEqual(projected[0].content[1],normal[0].content[1]);assert(projected[0].content[0].text.includes('HUMAN_old'));
  assert.equal(JSON.stringify(f.session.snapshotEvents()),original);
  const unrelated=Session.create('untouched',JSON.parse(original));assert.deepEqual(f.meter.measure(unrelated).nodes,raw.nodes);
  f.append(memory('newer','NEWEST_MEMORY'));
  const later=f.session.deriveMessages();assert(!JSON.stringify(later).includes('LATEST_MEMORY'));
  assert.equal(f.meter.measure(f.session).surfaceTokens,later.reduce((n,m)=>n+f.meter.estimateMessage(m),0),'historical node price changes invalidate the facade cache');
  assert.deepEqual(f.session.surface.nodes.map(seq=>f.session.deriveEventMessage(f.session.eventAt(seq))),later);
  unbind();assert(f.meter.measure(f.session).surfaceTokens>measurement.surfaceTokens);manager.close();
 });
 test(label+'real provider usage floor remains conservative and route changes reprice',()=>{
  const f=fixture();f.session.append('turn/start',{turn:1});f.session.append('step/start',{turn:1,step:1});f.session.append('request/header',{header:{config:{provider:'fixture',model:'fixture'}}});
  f.append(memory('old','old '.repeat(500)));f.append(memory('new','latest'));
  f.session.append('assistant/message',{turn:1,step:1,stream:[],usage:{inputTokens:12000,outputTokens:100,cacheReadTokens:2000,cacheWriteTokens:500},message:{id:'reply',role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'text',text:'NORMAL_REPLY'}]}},{surfaceOp:'append'});
  const native=f.meter.measure(f.session);assert.equal(native.baseline.kind,'usage');
  installLatestWorkMemory(f.session);const manager=installContextProjectionCoherence(f.meter);manager.bind(f.session);
  const after=f.meter.measure(f.session);assert(after.totalTokens>=native.totalTokens);assert(after.surfaceTokens<native.surfaceTokens);
  const changed=f.meter.measure(f.session,{config:{provider:'fixture',model:'other'}});assert(changed.totalTokens<after.totalTokens);
  assert.equal(f.session.snapshotEvents().find(e=>e.type==='assistant/message').data.usage.inputTokens,12000);
 });
 test(label+'native image projections reprice route-visible pixels while provider floor and foreign results stay intact',async()=>{
  const f=fixture();
  const imagePricing={priceImages:images=>images.map(()=>({visualTokens:1000,text:''}))};
  f.meter._routeImagePricing=()=>imagePricing;
  const header={config:{provider:'fixture',model:'fixture'}};
  const anchor=usage=>f.session.append('assistant/message',{turn:1,step:2,usage,stream:[],message:{id:'anchor',role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'text',text:'anchor'}]}},{surfaceOp:'append'});
  f.session.append('turn/start',{turn:1});
  f.session.append('step/start',{turn:1,step:1});
  f.session.append('request/header',{header});
  const calls=[['a','read_image'],['b','read_image'],['foreign','other']];
  f.session.append('assistant/message',{turn:1,step:1,stream:[],message:{id:'invoke',role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:calls.map(([id,name])=>({type:'tool-call',toolCallId:id,name,arguments:'{}'}))}},{surfaceOp:'append'});
  for(const [id,name] of calls){
   f.session.append('tool/call',{turn:1,step:1,callId:id,name,arguments:JSON.stringify({file_path:id+'.png'})});
   const image={type:'image',attachment:{attachmentId:id,bytes:10,width:100,height:100}};
   f.session.append('tool/result',{turn:1,step:1,message:{id,role:'tool',source:{kind:'tool',callId:id},toolCallId:id,content:[image]}},{surfaceOp:'append'});
  }
  f.session.append('step/end',{turn:1,step:1});

  f.session.append('step/start',{turn:1,step:2});
  const readImages=createReadImageHistory(f.session.snapshotEvents(),{retainInspection:true,imageLimits:{count:2,totalBytes:20}});
  const raw=f.meter.measure(f.session),authored=JSON.stringify(f.session.snapshotEvents());
  assert(raw.surfaceTokens>=3000);
  installLatestWorkMemory(f.session,undefined,readImages.project);
  const manager=installContextProjectionCoherence(f.meter);
  manager.bind(f.session,{ownsReadResult:readImages.ownsReadResult});
  const projected=f.session.deriveMessages();
  const priced=f.meter.measure(f.session);
  assert.deepEqual(projected.filter(m=>m.content.some(b=>b.type==='image')).map(m=>m.id),['b','foreign']);
  assert(priced.surfaceTokens<raw.surfaceTokens&&priced.surfaceTokens>=2000);
  assert.equal(f.session.surface.nodes.map(seq=>f.session.deriveEventMessage(f.session.eventAt(seq))).find(m=>m.id==='a').content[0].type,'text');
  assert.equal(JSON.stringify(f.session.snapshotEvents()),authored);
  anchor({inputTokens:15000,outputTokens:5});
  const anchored=f.meter.measure(f.session);
  assert.equal(anchored.baseline.kind,'usage');
  assert(anchored.totalTokens>=15000&&anchored.surfaceTokens<raw.surfaceTokens+500);
  const priorPrice=anchored.surfaceTokens;
  f.session.append('step/end',{turn:1,step:2});
  const next=f.session.append('step/start',{turn:1,step:3});
  readImages.observe(f.session.eventAt(next.seq??next));
  const expired=f.meter.measure(f.session);
  assert(expired.surfaceTokens<priorPrice);
  assert(expired.totalTokens>=anchored.totalTokens,'actual prior provider usage remains a floor');
  let captured;
  class CaptureEngine extends BasicCompactionEngine{async summarize(input){captured=input;return {summary:[{type:'text',text:'review summary'}],provider:'fixture',model:'fixture'};}}
  const ctx=new Context();Object.defineProperty(ctx,'tokenMeter',{value:f.meter,configurable:true});
  const engine=new CaptureEngine(ctx,{auto:false}),nodes=[...f.session.surface.nodes];
  await engine.compactRegion(nodes[0],nodes[3],{session:f.session},AbortSignal.timeout(5000));
  assert.deepEqual(captured.messages.filter(m=>m.content.some(b=>b.type==='image')).map(m=>m.id),['foreign']);
  assert(f.meter.measure(f.session).surfaceTokens<expired.surfaceTokens+100);
  manager.close();
 });
 test(label+'official compaction summarizes projected memory, stable node prices and replacement permit continued dialog',async()=>{
  const f=fixture();f.append(memory('old','STALE_MEMORY '.repeat(1500)));f.append(memory('new','LATEST_MEMORY '.repeat(30)));
  f.session.append('turn/start',{turn:1});
  installLatestWorkMemory(f.session);const manager=installContextProjectionCoherence(f.meter);manager.bind(f.session);
  const before=f.session.deriveMessages(),original=JSON.stringify(f.session.snapshotEvents()),measurement=f.meter.measure(f.session);let captured;
  class CaptureEngine extends BasicCompactionEngine{async summarize(input){captured=input;return {summary:[{type:'text',text:'LATEST_MEMORY summary'}],provider:'fixture',model:'fixture'};}}
  const ctx=new Context();Object.defineProperty(ctx,'tokenMeter',{value:f.meter,configurable:true});
  const engine=new CaptureEngine(ctx,{auto:false}),nodes=[...f.session.surface.nodes];
  const result=await engine.compactRegion(nodes[0],nodes.at(-1),{session:f.session},AbortSignal.timeout(5000));
  assert.deepEqual(captured.messages,before);assert(!JSON.stringify(captured).includes('STALE_MEMORY'));
  assert.equal(result.shadowedTokenCount,measurement.nodes.reduce((n,m)=>n+m.heuristicTokens,0));
  assert.equal(JSON.stringify(f.session.snapshotEvents().slice(0,JSON.parse(original).length)),original);
  f.append({id:'continued',role:'user',source:{kind:'user'},content:[{type:'text',text:'CONTINUE_AFTER_COMPACTION'}]});
  const after=f.session.deriveMessages();assert(JSON.stringify(after).includes('CONTINUE_AFTER_COMPACTION'));
  assert.equal(f.meter.measure(f.session).surfaceTokens,after.reduce((n,m)=>n+f.meter.estimateMessage(m),0));
 });
 test(label+'compacting the earliest decision owner restores later live references without loss or duplicate facts',async()=>{
  const f=fixture();f.append(groupMessage('first',[row(1),row(2)]));f.append(groupMessage('later',[row(2),row(3)]));
  installGroupDecisionHistory(f.session,createGroupDecisionHistory(f.session,scope));const manager=installContextProjectionCoherence(f.meter);manager.bind(f.session);
  assert.deepEqual(records(f.session.deriveMessages()),[row(1),row(2),row(3)]);
  f.session.append('turn/start',{turn:1});
  class CaptureEngine extends BasicCompactionEngine{async summarize(){return {summary:[{type:'text',text:'summary of first'}],provider:'fixture',model:'fixture'};}}
  const ctx=new Context();Object.defineProperty(ctx,'tokenMeter',{value:f.meter,configurable:true});const engine=new CaptureEngine(ctx,{auto:false});
  const first=f.session.surface.nodes[0];await engine.compactRegion(first,first,{session:f.session},AbortSignal.timeout(5000));
  const after=f.session.deriveMessages();assert.deepEqual(records(after),[row(2),row(3)]);
  assert.equal(f.meter.measure(f.session).surfaceTokens,after.reduce((n,m)=>n+f.meter.estimateMessage(m),0));
 });
}
