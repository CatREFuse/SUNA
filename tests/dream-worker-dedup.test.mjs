// In-memory Worker ports only: no model account, sockets or production data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkerEngine} from '../src/core/worker-engine.mjs';

const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject};};
const turn=()=>new Promise(setImmediate);
async function until(check){const end=Date.now()+1500;while(Date.now()<end){if(check())return;await turn();}assert.fail('Worker fixture did not settle');}
function assertDreamTimeouts(calls){for(const call of calls){const extended=call.name==='work_memory_convolution'&&call.telemetryContext.stage==='dream:convolution';assert.equal(call.timeoutMs,extended?600000:180000,`${call.name}/${call.telemetryContext.stage} request budget`);}}
const record=(id,characterId='a',status='queued')=>({id,engine:'suna-worker-v1',type:'dream_cycle',args:{characterId,conversationId:'direct-'+characterId,source:{marker:id}},status,steps:[],createdAt:'2026-11-04T00:00:00.000Z'});
function setup({records=[],request,snapshot:observeSnapshot,commit:observeCommit,saveTask,maxConcurrent=4,sourceMessages=[]}={}){
  const saved=new Map(records.map(item=>[item.id,structuredClone(item)])),calls=[],commits=[];
  const outputs={associate_memory:'isolated lookup',memory_dream:{memories:[],relations:[]},persona_dream:{trait:'quiet',habit:'reading'},dream:'isolated fictional dream',work_memory_convolution:'isolated summary',env_update:{description:'isolated room'}};
  const engine=createWorkerEngine({maxConcurrent,clock:()=> '2026-11-04T00:00:00.000Z',
    getConfig:name=>({messages:[{role:'system',content:name},{role:'user',content:'{{worker_input}}'}],response_format:{type:['memory_dream','persona_dream','env_update'].includes(name)?'json_object':'text'}}),
    getSnapshot:args=>{observeSnapshot?.(args);return {variables:{system_time:'2026-11-04T00:00:00.000Z'},versions:{},sourceMessages:structuredClone(sourceMessages),workMemory:{convolution:'',in_time:Array.from({length:6},(_,i)=>({id:'working-'+i,desc:'working entry '+i}))},persona:{mutable:{trait:'quiet',habit:'reading',dialogue:'unchanged'}}};},
    workerClient:{request:async call=>{calls.push(call);await request?.(call);return {result:structuredClone(outputs[call.name])};}},
    recall:async()=>({memories:[],truncated:false}),
    commit:async value=>{commits.push(structuredClone(value));await observeCommit?.(value);},
    saveTask:async value=>{await saveTask?.(value);saved.set(value.id,structuredClone(value));},listTasks:()=>[...saved.values()],
  });
  return {engine,saved,calls,commits,outputs};
}

test('concurrent manual/automatic dreams for one role reuse its queued/running task and original conversation',async t=>{
  const held=deferred(),f=setup({request:call=>call.name==='associate_memory'?held.promise:undefined});
  t.after(async()=>{held.resolve();await f.engine.close();});
  const receipts=await Promise.all(Array.from({length:12},(_,i)=>f.engine.enqueue('dream_cycle',{characterId:'a',conversationId:'direct-'+i,taskId:'request-'+i})));
  assert.equal(new Set(receipts.map(item=>item.task_id)).size,1);assert.equal(receipts.filter(item=>item.duplicate===false).length,1);
  const taskId=receipts[0].task_id;
  assert.equal(f.engine.getTask(taskId).args.conversationId,'direct-0');
  const running=f.engine.run('dream_cycle',{characterId:'a',conversationId:'another-direct'});
  await until(()=>f.calls.length===1);held.resolve();assert.equal((await running).id,taskId);await f.engine.drain();
  assert.deepEqual(f.calls.map(call=>call.name),['associate_memory','memory_dream','persona_dream','dream','work_memory_convolution']);
  assertDreamTimeouts(f.calls);
  assert.deepEqual(f.commits.map(item=>item.name),['memory_dream','persona_dream','dream','work_memory_convolution','dream_work_memory']);
  const next=await f.engine.enqueue('dream_cycle',{characterId:'a',conversationId:'direct-0'});assert.equal(next.duplicate,false);assert.notEqual(next.task_id,taskId);await f.engine.drain();
});

test('different roles retain independent dream lanes and can run concurrently',async t=>{
  const held=deferred(),f=setup({maxConcurrent:2,request:call=>call.name==='associate_memory'?held.promise:undefined});
  t.after(async()=>{held.resolve();await f.engine.close();});
  const [a,b]=await Promise.all(['a','b'].map(characterId=>f.engine.enqueue('dream_cycle',{characterId,conversationId:'direct-'+characterId})));
  assert.notEqual(a.task_id,b.task_id);await until(()=>f.calls.length===2);
  assert.deepEqual(new Set(f.calls.map(call=>call.telemetryContext.characterId)),new Set(['a','b']));held.resolve();await f.engine.drain();
  assert.equal(f.engine.getTask(a.task_id).status,'completed');assert.equal(f.engine.getTask(b.task_id).status,'completed');
});

test('an explicit dream task ID cannot be adopted by another role, conversation or workflow',async t=>{
  const held=deferred(),f=setup({request:call=>call.name==='associate_memory'?held.promise:undefined});
  t.after(async()=>{held.resolve();await f.engine.close();});
  await f.engine.enqueue('dream_cycle',{characterId:'a',conversationId:'direct-a',taskId:'stable'});
  for(const [type,args] of [['dream_cycle',{characterId:'b',conversationId:'direct-a'}],['dream_cycle',{characterId:'a',conversationId:'other'}],['env_update',{characterId:'a',conversationId:'direct-a'}]])await assert.rejects(f.engine.enqueue(type,{...args,taskId:'stable'}),{code:'TASK_ID_CONFLICT'});
  held.resolve();await f.engine.drain();assert.equal((await f.engine.enqueue('dream_cycle',{characterId:'a',conversationId:'direct-a',taskId:'stable'})).duplicate,true);
});

test('restored duplicate queued dreams keep their records and serialize the complete role workflow',async t=>{
  const held=deferred(),entered=new Map(),live=new Map();
  const f=setup({records:[record('a1'),record('a2'),record('b1','b')],
    snapshot:args=>{const marker=args.source.marker;if(!entered.has(marker)){assert.equal(live.has(args.characterId),false,'persona/memory transactions must not overlap within a role');entered.set(marker,true);live.set(args.characterId,marker);}},
    request:call=>call.name==='associate_memory'&&call.telemetryContext.taskId==='a1'?held.promise:undefined,
    commit:value=>{if(value.name==='dream_work_memory')live.delete(value.source.characterId);},
  });
  t.after(async()=>{held.resolve();await f.engine.close();});await f.engine.start();await until(()=>entered.has('a1')&&entered.has('b1'));
  assert.equal(entered.has('a2'),false);assert.equal(f.engine.getTask('a2').status,'queued');
  held.resolve();await f.engine.drain();assert.equal(entered.has('a2'),true);assert.equal(f.saved.size,3);
  assert.ok([...f.saved.values()].every(item=>item.status==='completed'));
  const a=f.calls.filter(call=>call.telemetryContext.characterId==='a').map(call=>call.telemetryContext.taskId);
  assert.deepEqual(a,['a1','a1','a1','a1','a1','a2','a2','a2','a2','a2']);
});

test('resuming an interrupted dream rejects while another dream for that role is active',async t=>{
  const held=deferred(),f=setup({records:[record('interrupted','a','interrupted')],request:call=>call.name==='associate_memory'&&call.telemetryContext.taskId==='current'?held.promise:undefined});
  t.after(async()=>{held.resolve();await f.engine.close();});
  await f.engine.enqueue('dream_cycle',{characterId:'a',conversationId:'direct-a',taskId:'current'});await until(()=>f.calls.length===1);
  await assert.rejects(f.engine.resume('interrupted'),{code:'WORKER_BUSY'});assert.equal(f.engine.getTask('interrupted').status,'interrupted');
  held.resolve();await f.engine.drain();assert.equal((await f.engine.resume('interrupted')).status,'completed');
});

test('cancelling a queued dream is prompt but cannot let a later dream bypass the still-running lane',async t=>{
  const held=deferred(),f=setup({records:[record('first'),record('cancelled-waiter'),record('last')],request:call=>call.name==='associate_memory'&&call.telemetryContext.taskId==='first'?held.promise:undefined});
  t.after(async()=>{held.resolve();await f.engine.close();});await f.engine.start();await until(()=>f.calls.length===1);
  assert.equal((await f.engine.cancel('cancelled-waiter')).status,'cancelled');
  await turn();assert.equal(f.calls.length,1,'a cancelled middle lane must not release the role while its predecessor runs');
  held.resolve();await f.engine.drain();assert.equal(f.engine.getTask('first').status,'completed');assert.equal(f.engine.getTask('last').status,'completed');
  assert.equal(f.calls.some(call=>call.telemetryContext.taskId==='cancelled-waiter'),false);
});

test('a failed initial persistence does not acknowledge a coalesced phantom dream or retain its task ID',async t=>{
  const save=deferred();let failing=true;
  const f=setup({saveTask:task=>task.id==='stable'&&failing?save.promise:undefined});
  t.after(()=>f.engine.close());
  const first=f.engine.enqueue('dream_cycle',{characterId:'a',conversationId:'direct-a',taskId:'stable'}),rejectedFirst=assert.rejects(first,/persistence unavailable/);
  await until(()=>f.engine.getTask('stable'));
  const second=f.engine.enqueue('dream_cycle',{characterId:'a',conversationId:'direct-a',taskId:'other'}),rejectedSecond=assert.rejects(second,/persistence unavailable/);
  save.reject(new Error('persistence unavailable'));await Promise.all([rejectedFirst,rejectedSecond]);assert.equal(f.calls.length,0);assert.equal(f.engine.getTask('stable'),null);
  failing=false;const accepted=await f.engine.enqueue('dream_cycle',{characterId:'a',conversationId:'direct-a',taskId:'stable'});assert.equal(accepted.duplicate,false);await f.engine.drain();assert.equal(f.engine.getTask('stable').status,'completed');
});

test('closing cancels waiting dream lanes without starting their workers',async()=>{
  const f=setup({records:[record('first'),record('waiting')],request:call=>call.name==='associate_memory'?new Promise((resolve,reject)=>{call.signal.addEventListener('abort',()=>reject(new Error('client cancelled')),{once:true});}):undefined});
  await f.engine.start();await until(()=>f.calls.length===1);await f.engine.close();
  assert.equal(f.engine.getTask('first').status,'cancelled');assert.equal(f.engine.getTask('waiting').status,'cancelled');assert.equal(f.calls.length,1);
});

test('memory evidence Host protocol covers standalone and cycle calls without changing ordinary Worker request timeouts',async t=>{
  const f=setup();t.after(()=>f.engine.close());
  assert.equal((await f.engine.run('memory_dream',{characterId:'a'})).status,'completed');
  assert.equal((await f.engine.run('env_update',{characterId:'a'})).status,'completed');
  assert.equal((await f.engine.run('dream_cycle',{characterId:'b'})).status,'completed');
  const memories=f.calls.filter(call=>call.name==='memory_dream');assert.equal(memories.length,2);
  for(const call of memories){
    assert.equal(call.messages[0].content,'memory_dream','published/configured system content is retained');
    const protocol=call.messages.at(-1);assert.equal(protocol.role,'system');
    for(const required of ['source_message','source_messages','字符串 id','连续原文子串','发布者','desc','"memories":[]'])assert.ok(protocol.content.includes(required),required);
  }
  assert.equal(f.calls[0].timeoutMs,undefined);assert.equal(f.calls[1].timeoutMs,undefined);
  assert.equal(f.calls[1].messages.length,2,'ordinary Workers do not get the memory-only Host protocol');
  assertDreamTimeouts(f.calls.slice(2));
});

test('strict evidence remains enforced and explicit resume retries only the failed stage of the original dream task',async t=>{
  const f=setup({sourceMessages:[{id:'message-real-id',conversationId:'direct-a',sender:{type:'human',id:'visitor',name:'Visitor'},role:'user',text:'I will return tomorrow.'},{id:'reply',role:'assistant',conversationId:'direct-a',text:'See you.'},{id:'next',role:'user',conversationId:'direct-a',text:'Next turn.'}]});
  t.after(()=>f.engine.close());
  const memory=quote=>({memories:[{id:'temp-memory',desc:'Visitor plans to return tomorrow.',evidence:[{source_message:'message-real-id',quote}]}],relations:[]});
  f.outputs.memory_dream=memory('Visitor: I will return tomorrow.');
  const failed=await f.engine.run('dream_cycle',{characterId:'a',conversationId:'direct-a',taskId:'original-failed-dream'});
  assert.equal(failed.status,'failed');assert.equal(failed.code,'INVALID_MEMORY_EVIDENCE');assert.equal(f.commits.length,0);
  assert.deepEqual(f.calls.map(call=>call.name),['associate_memory','memory_dream'],'invalid evidence is not silently retried');
  f.outputs.memory_dream=memory('return tomorrow');
  const resumed=await f.engine.resume('original-failed-dream');assert.equal(resumed.id,'original-failed-dream');assert.equal(resumed.status,'completed');
  assert.deepEqual(f.calls.map(call=>call.name),['associate_memory','memory_dream','memory_dream','persona_dream','dream','work_memory_convolution']);
  assertDreamTimeouts(f.calls);assert.equal(new Set(f.commits.map(item=>item.taskId)).size,5);assert.equal(f.commits.length,5);
  assert.equal(f.saved.size,1,'resume retains the original durable task rather than creating a second dream');
});

test('standalone work-memory convolution retains the Client default request timeout',async t=>{
  const f=setup();t.after(()=>f.engine.close());
  const task=await f.engine.run('work_memory_convolution',{characterId:'a',conversationId:'direct-a'});
  assert.equal(task.status,'completed');assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].name,'work_memory_convolution');assert.equal(f.calls[0].telemetryContext.stage,'work_memory_convolution');
  assert.equal(Object.hasOwn(f.calls[0],'timeoutMs'),false,'the 600-second override belongs only to dream:convolution');
});

test('a dream convolution timeout is not retried until explicit resume, which preserves all completed stages and frozen inputs',async t=>{
  const sourceMessages=[{id:'original-message',conversationId:'direct-a',sender:{type:'human',id:'visitor'},role:'user',text:'Synthetic original source.',createdAt:'2026-11-04T00:00:00.000Z'}];
  const workMemory={convolution:'Original frozen convolution.',in_time:[{id:'original-working',time:'2026-11-04T00:00:00.000Z',desc:'Original frozen entry.'},...Array.from({length:5},(_,i)=>({id:'recent-'+i,desc:'Recent entry.'}))]};
  const calls=[],commits=[],saved=new Map();let convolutionAttempts=0,recalls=0;
  const outputs={associate_memory:'isolated lookup',memory_dream:{memories:[],relations:[]},persona_dream:{trait:'quiet',habit:'reading'},dream:'isolated fictional dream',work_memory_convolution:'isolated summary'};
  const engine=createWorkerEngine({clock:()=> '2026-11-04T00:00:00.000Z',
    getConfig:name=>({messages:[{role:'system',content:name},{role:'user',content:'<sources>{{source_messages}}</sources><working>{{work_memory}}</working>'}],response_format:{type:['memory_dream','persona_dream'].includes(name)?'json_object':'text'}}),
    getSnapshot:()=>({variables:{system_time:'2026-11-04T00:00:00.000Z',source_messages:structuredClone(sourceMessages)},versions:{memory:7},sourceMessages:structuredClone(sourceMessages),workMemory:structuredClone(workMemory),persona:{mutable:{trait:'quiet',habit:'reading',dialogue:'unchanged'}}}),
    workerClient:{request:async call=>{calls.push(call);if(call.name==='work_memory_convolution'&&++convolutionAttempts===1)throw Object.assign(new Error('synthetic convolution timeout'),{code:'WORKER_CLIENT_TIMEOUT'});return {result:structuredClone(outputs[call.name])};}},
    recall:async()=>{recalls++;return {memories:[],truncated:false};},
    commit:async value=>{commits.push(structuredClone(value));},
    saveTask:task=>{saved.set(task.id,structuredClone(task));},listTasks:()=>[...saved.values()],
  });
  t.after(()=>engine.close());
  const failed=await engine.run('dream_cycle',{characterId:'a',conversationId:'direct-a',taskId:'convolution-timeout-original',source:{marker:'original-trigger'}});
  assert.equal(failed.status,'failed');assert.equal(failed.code,'WORKER_CLIENT_TIMEOUT');assert.equal(convolutionAttempts,1);
  assert.deepEqual(calls.map(call=>call.name),['associate_memory','memory_dream','persona_dream','dream','work_memory_convolution']);
  assert.deepEqual(failed.steps.filter(step=>step.status==='completed').map(step=>step.stage),['dream:associate','dream:memory','dream:persona','dream:content']);
  assert.deepEqual(commits.map(value=>value.name),['memory_dream','persona_dream','dream']);
  const frozen=structuredClone(failed.frozenSnapshot),sample=structuredClone(failed.dreamSampled),completed=structuredClone(failed.steps.filter(step=>step.status==='completed'));
  await engine.drain();assert.equal(calls.length,5,'draining a failed task must not hide an automatic retry');
  sourceMessages.push({id:'future-message',conversationId:'direct-a',role:'user',text:'Must not enter the frozen convolution.'});
  workMemory.convolution='Changed after the failure.';workMemory.in_time.push({id:'future-working',desc:'Must not enter this task.'});
  const resumed=await engine.resume(failed.id);
  assert.equal(resumed.id,failed.id);assert.equal(resumed.status,'completed');assert.equal(saved.size,1);assert.equal(recalls,1);
  assert.deepEqual(calls.map(call=>call.name),['associate_memory','memory_dream','persona_dream','dream','work_memory_convolution','work_memory_convolution']);
  assert.equal(convolutionAttempts,2);assertDreamTimeouts(calls);
  assert.deepEqual(calls[5].messages,calls[4].messages,'explicit recovery sends the same frozen convolution inputs');
  const prompt=calls[5].messages.find(message=>message.role==='user').content;
  assert.deepEqual(JSON.parse(prompt.match(/<sources>(.*?)<\/sources>/s)[1]),frozen.sourceMessages);
  assert.deepEqual(JSON.parse(prompt.match(/<working>(.*?)<\/working>/s)[1]),{...frozen.workMemory,in_time:frozen.workMemory.in_time.slice(0,-5)});
  assert.deepEqual(resumed.frozenSnapshot,frozen);assert.deepEqual(resumed.dreamSampled,sample);
  assert.deepEqual(resumed.steps.filter(step=>completed.some(prior=>prior.stage===step.stage)),completed,'previously completed stage records remain unchanged');
  assert.deepEqual(commits.map(value=>value.taskId),['convolution-timeout-original:dream:memory','convolution-timeout-original:dream:persona','convolution-timeout-original:dream:content','convolution-timeout-original:dream:convolution','convolution-timeout-original:dream:work-memory']);
  const convolutionCommit=commits.find(value=>value.name==='work_memory_convolution');
  assert.deepEqual(convolutionCommit.source.sourceMessages,frozen.sourceMessages);assert.deepEqual(convolutionCommit.base,frozen.versions);assert.equal(convolutionCommit.source.marker,'original-trigger');
  await engine.resume(failed.id);assert.equal(calls.length,6);assert.equal(commits.length,5,'completed recovery cannot rerun or recommit the convolution');
});
