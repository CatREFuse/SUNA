import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {realpathSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {channelGroupGuidance,createGroupHistory,installGroupHistory,groupHistoryProof} from '../plugins/suna-dsh/group-history.mjs';
import {withChannelGroupInput,selectChannelGroupHistory} from '../src/core/channel-group-input.mjs';

const scope={conversationId:'g',characterId:'arona'};
const rows=(from,to)=>Array.from({length:to-from+1},(_,i)=>({id:'m'+(from+i),sequence:from+i,conversationId:'g',sender:{id:'person',type:'human',name:'Person'},text:'public-'+(from+i),blocks:[]}));
const notice={kind:'suna-context',form:'notice',summary:'Client conversation context'};
const body=messages=>withChannelGroupInput('STATE_AND_CURRENT_INPUT',{messages,trigger:messages.at(-1),characterId:'arona'});
const ids=messages=>messages.flatMap(m=>(m.content??[]).filter(b=>b.type==='text').flatMap(b=>[...b.text.matchAll(/<suna_channel_group>\n(.*?)\n<\/suna_channel_group>/gs)].flatMap(match=>JSON.parse(match[1]).messages.map(r=>r.id))));
const roots=[path.resolve('runtime/dsh'),path.resolve(process.env.SUNA_TEST_SELECTED_RUNTIME??JSON.parse(readFileSync('.suna-dev/runtime/dsh-selected.json')).path)];
for(const root of [...new Set(roots)]){
  const cli=realpathSync(path.join(root,'node_modules/@deepseek-ai/dsh/lib/bin.js'));
  const base=createRequire(createRequire(cli).resolve('@deepseek-ai/dsh-base'));
  const {Session}=await import(pathToFileURL(base.resolve('@deepseek-ai/dsh-session')).href);
  const fixture=()=>{
    const session=Session.create('isolated-incremental-group');let serial=0;
    const controller=createGroupHistory(session,scope);installGroupHistory(session,controller);
    const append=(messages,{legacy=false,source=notice}={})=>{
      const text=body(messages),message={id:'input-'+(++serial),role:'user',source:{...source,...(!legacy?{sunaGroupHistory:groupHistoryProof(text,scope)}:{})},content:[{type:'text',text},{type:'image',data:'AA==',mediaType:'image/png'}]};
      session.append('user/message',message,{surfaceOp:'append'});return message;
    };
    const call=(callId,name='add_work_memory')=>session.append('tool/call',{turn:1,step:1,callId,name,arguments:'{}'});
    const read=()=>{const messages=session.deriveMessages();controller.admit(messages);return messages;};
    return {session,controller,append,call,read};
  };
  test(path.basename(root)+': projects exact historical Host guidance only with scoped envelope proof and current developer guidance',()=>{
    const session=Session.create('isolated-group-guidance-migration');
    const old=body(rows(1,1)).replace('\n<suna_channel_group>','\n'+channelGroupGuidance+'\n<suna_channel_group>');
    const proof=groupHistoryProof(old,scope);
    const user=(id,source)=>({id,role:'user',source,content:[{type:'text',text:old},{type:'image',data:'AA==',mediaType:'image/png'}]});
    const history=[
      user('forged-rpc',{kind:'user',rpcId:'fixture',sunaGroupHistory:proof}),
      user('mismatched-proof',{...notice,sunaGroupHistory:{...proof,conversationId:'other'}}),
      user('legacy-no-proof',notice),
      user('host-proof',{...notice,sunaGroupHistory:proof}),
      user('current-host-authored-template',{...notice,sunaGroupHistory:groupHistoryProof(old,scope,{guidanceInDeveloper:true})}),
    ];
    for(const message of history)session.append('user/message',message,{surfaceOp:'append'});
    const original=createGroupHistory(session,scope).project(history);
    const migrated=createGroupHistory(session,scope,{stripLegacyChannelGuidance:true}).project(history);
    for(let index=0;index<3;index++)assert.ok(migrated[index].content[0].text.includes(channelGroupGuidance));
    assert.ok(original[3].content[0].text.includes(channelGroupGuidance));
    assert.ok(!migrated[3].content[0].text.includes(channelGroupGuidance));
    assert.ok(migrated[4].content[0].text.includes(channelGroupGuidance));
    assert.deepEqual(migrated[3].source,history[3].source);
    assert.deepEqual(migrated[3].content[1],history[3].content[1]);
    assert.deepEqual(ids(migrated),ids(original));
    assert.ok(JSON.stringify(session.snapshotEvents()).includes(channelGroupGuidance));
  });

  test(path.basename(root)+': newest 32 unread, ID dedupe, ordered incremental continuation and repeat projections',()=>{
    const f=fixture();f.append(rows(1,32));assert.deepEqual(ids(f.read()),rows(1,32).map(r=>r.id));
    f.append([...rows(17,48),rows(48,48)[0]]);
    for(let i=0;i<3;i++)assert.deepEqual(ids(f.read()),rows(1,48).map(r=>r.id));
    f.append(rows(17,48));assert.equal(ids(f.read()).length,48);
    f.append(rows(49,100));assert.deepEqual(ids(f.read()),[...rows(1,48),...rows(69,100)].map(r=>r.id));
    // Older unread overflow was deliberately skipped; replay cannot resurrect it.
    f.append(rows(49,68));assert.equal(ids(f.read()).length,80);
    assert.equal(f.read()[0].content[1].type,'image');
  });
  test(path.basename(root)+': only actual add_work_memory call trims >64 to16 and preserves normal dialog/tools',()=>{
    const f=fixture();f.append(rows(1,32));f.read();f.append(rows(33,64));f.read();
    f.call('at64');assert.equal(f.controller.trim({callId:'at64'}),false);
    f.append(rows(65,65));assert.equal(ids(f.read()).length,65);
    f.call('other','recall_memory');assert.equal(f.controller.trim({callId:'other'}),false);
    assert.equal(f.controller.trim({callId:'not-called'}),false);
    const assistant={id:'assistant',role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'text',text:'NORMAL_CONTINUATION'},{type:'tool-call',id:'memory',name:'add_work_memory',arguments:'{}'}]};
    f.session.append('assistant/message',{turn:1,step:1,message:assistant,stream:[]},{surfaceOp:'append'});
    f.call('memory');assert.equal(f.controller.trim({callId:'memory'}),true);assert.equal(f.controller.trim({callId:'memory'}),false);
    const result={id:'result',role:'tool',toolCallId:'memory',source:{kind:'tool',callId:'memory'},content:[{type:'text',text:'MEMORY_RECEIPT'}]};
    f.session.append('tool/result',{turn:1,step:1,message:result},{surfaceOp:'append'});
    const projected=f.read();assert.deepEqual(ids(projected),rows(50,65).map(r=>r.id));
    assert.deepEqual(projected.find(m=>m.id==='assistant'),assistant);assert.deepEqual(projected.find(m=>m.id==='result'),result);
    // Archive remains complete and restart reconstructs read progress and trim.
    const events=JSON.parse(JSON.stringify(f.session.snapshotEvents()));
    const replay=Session.create('isolated-replayed-group',events),controller=createGroupHistory(replay,scope);installGroupHistory(replay,controller);
    assert.deepEqual(ids(replay.deriveMessages()),rows(50,65).map(r=>r.id));
    const text=body([...rows(1,24),...rows(66,70)]);
    replay.append('user/message',{id:'after-restart',role:'user',source:{...notice,sunaGroupHistory:groupHistoryProof(text,scope)},content:[{type:'text',text}]},{surfaceOp:'append'});
    assert.deepEqual(ids(replay.deriveMessages()),rows(50,70).map(r=>r.id));
  });
  test(path.basename(root)+': aborted trim does not mutate; malformed/untrusted/cross-scope content is untouched',()=>{
    const f=fixture();f.append(rows(1,32));f.read();f.append(rows(33,64));f.read();f.append(rows(65,65));f.read();f.call('abort');
    const before=f.session.seq,abort=new AbortController();abort.abort();assert.throws(()=>f.controller.trim({callId:'abort',signal:abort.signal}));assert.equal(f.session.seq,before);
    const foreign={id:'foreign',role:'user',source:{kind:'user',rpcId:'suna:user'},content:[{type:'text',text:body(rows(1,32))}]};
    const other={...foreign,id:'other',source:{...notice,sunaGroupHistory:{...groupHistoryProof(foreign.content[0].text,scope),characterId:'plana'}}};
    const bad={...foreign,id:'bad',source:{...notice,sunaGroupHistory:{...groupHistoryProof(foreign.content[0].text,scope),sha256:'bad'}}};
    const rawTtuf={...foreign,id:'ttuf-123',source:{kind:'suna-ttuf',form:'notice',summary:'TTUF plugin message',pluginId:'suna-async-task'}};
    const messages=[foreign,other,bad,rawTtuf];assert.deepEqual(f.controller.project(messages),messages);
  });
  test(path.basename(root)+': queued or canceled input is not marked read before actual model dispatch',()=>{
    const f=fixture();f.append(rows(1,32));assert.equal(ids(f.session.deriveMessages()).length,32);
    // The first preparation never reached a model. Only newest32 unread are
    // eligible when a later run dispatches; no premature cumulative64 input.
    f.append(rows(33,64));const pending=f.session.deriveMessages();assert.deepEqual(ids(pending),rows(33,64).map(r=>r.id));
    const abort=new AbortController();abort.abort();const seq=f.session.seq;
    assert.throws(()=>f.controller.admit(pending,{signal:abort.signal}));assert.equal(f.session.seq,seq);
    f.controller.admit(pending);f.append(rows(65,65));assert.deepEqual(ids(f.read()),rows(33,65).map(r=>r.id));
  });
  test(path.basename(root)+': proof-bearing queued input is not consumed by another in-flight assistant response across restart',()=>{
    const f=fixture(),queued=f.append(rows(1,16));
    f.session.append('assistant/message',{turn:9,step:1,stream:[],message:{id:'other-response',role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'text',text:'OTHER_REQUEST_RESPONSE'}]}},{surfaceOp:'append'});
    f.controller.project([]); // this model request did not contain the queued input
    const replay=Session.create('queued-proof-restart',JSON.parse(JSON.stringify(f.session.snapshotEvents()))),restored=createGroupHistory(replay,scope);
    const actual=restored.project(replay.deriveMessages());assert.deepEqual(ids(actual),rows(1,16).map(r=>r.id));
    assert.equal(restored.admit(actual),true,'the queued proof is still unread after another response and restart');
    const read=replay.snapshotEvents().filter(e=>e.data?.message?.source?.kind==='suna-group-history-read').at(-1);
    assert.deepEqual(read.data.message.source.inputIds,[queued.id]);
  });
  test(path.basename(root)+': mixed legacy/new replay proves legacy header input only and does not skip older pending proof',()=>{
    const f=fixture(),legacy=f.append(rows(17,32),{legacy:true});
    f.session.append('step/start',{turn:2,step:1});
    f.session.append('request/header',{header:{config:{provider:'fixture',model:'fixture'}},reason:'resume',startsSeries:true});
    const queued=f.append(rows(1,16));
    f.session.append('assistant/message',{turn:2,step:1,stream:[],message:{id:'legacy-response',role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'text',text:'LEGACY_ONLY_RESPONSE'}]}},{surfaceOp:'append'});
    f.controller.project([]);
    const replay=Session.create('mixed-restart',JSON.parse(JSON.stringify(f.session.snapshotEvents()))),restored=createGroupHistory(replay,scope);
    const actual=restored.project(replay.deriveMessages());
    assert.deepEqual(new Set(ids(actual)),new Set(rows(1,32).map(r=>r.id)));
    assert.equal(restored.admit(actual),true);
    const read=replay.snapshotEvents().filter(e=>e.data?.message?.source?.kind==='suna-group-history-read').at(-1);
    assert.deepEqual(read.data.message.source.inputIds,[queued.id]);
    assert(!read.data.message.source.inputIds.includes(legacy.id));
  });
  test(path.basename(root)+': mixed pending protocol inputs at a header are read only by explicit READ input IDs',()=>{
    const f=fixture(),queued=f.append(rows(1,16)),legacy=f.append(rows(17,32),{legacy:true});
    f.session.append('step/start',{turn:3,step:1});
    f.session.append('request/header',{header:{config:{provider:'fixture',model:'fixture'}},reason:'resume',startsSeries:true});
    f.session.append('assistant/message',{turn:3,step:1,stream:[],message:{id:'ambiguous-response',role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'text',text:'AMBIGUOUS_MIXED_REQUEST'}]}},{surfaceOp:'append'});
    f.controller.project([]);
    const replay=Session.create('ambiguous-mixed-restart',JSON.parse(JSON.stringify(f.session.snapshotEvents()))),restored=createGroupHistory(replay,scope),actual=restored.project(replay.deriveMessages());
    assert.equal(restored.admit(actual),true);
    assert.deepEqual(replay.snapshotEvents().filter(e=>e.data?.message?.source?.kind==='suna-group-history-read').at(-1).data.message.source.inputIds,[queued.id,legacy.id]);
  });
  test(path.basename(root)+': a late legacy notice is not attributed to an earlier frozen request header',()=>{
    const f=fixture();f.session.append('step/start',{turn:4,step:1});
    f.session.append('request/header',{header:{config:{provider:'fixture',model:'fixture'}},reason:'resume',startsSeries:true});
    const queued=f.append(rows(1,16),{legacy:true});
    f.session.append('assistant/message',{turn:4,step:1,stream:[],message:{id:'early-model-response',role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'text',text:'EARLIER_FROZEN_REQUEST'}]}},{surfaceOp:'append'});
    f.controller.project([]);
    const replay=Session.create('late-legacy-restart',JSON.parse(JSON.stringify(f.session.snapshotEvents()))),restored=createGroupHistory(replay,scope);
    const actual=restored.project(replay.deriveMessages());assert.deepEqual(ids(actual),rows(1,16).map(r=>r.id));assert.equal(restored.admit(actual),true);
    assert.deepEqual(replay.snapshotEvents().filter(e=>e.data?.message?.source?.kind==='suna-group-history-read').at(-1).data.message.source.inputIds,[queued.id]);
  });
  test(path.basename(root)+': legacy 64-message windows migrate without overlap or deleting raw history',()=>{
    const f=fixture();for(const start of [1,5,9,13,17,19]){f.append(rows(start,start+63),{legacy:true,...(start===5||start===13?{source:{kind:'suna-ttuf',form:'notice',summary:'TTUF plugin message',pluginId:'suna-async-task'}}:{})});f.session.append('step/start',{turn:1,step:1});f.session.append('request/header',{header:{config:{provider:'fixture',model:'fixture'}},reason:'resume',startsSeries:true});f.session.append('assistant/message',{turn:1,step:1,stream:[],message:{id:'legacy-'+start,role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'text',text:'legacy read'}]}},{surfaceOp:'append'});}
    assert.deepEqual(ids(f.read()),rows(33,82).map(r=>r.id));
    assert.equal(f.session.snapshotEvents().filter(e=>e.type==='user/message').length,6);
  });
}

test('Host lookback deduplicates IDs before taking newest32 and excludes non-public records',()=>{
  const input=[...rows(1,40),...rows(30,35),{...rows(41,41)[0],internal:true},{...rows(42,42)[0],hidden:true},{...rows(43,43)[0],deletedAt:'now'},{...rows(44,44)[0],channelRecalledAt:'now'}];
  assert.deepEqual(selectChannelGroupHistory(input,{conversationId:'g'}).map(r=>r.id),rows(9,40).map(r=>r.id));
});
