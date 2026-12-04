import test from 'node:test';
import assert from 'node:assert/strict';
import {createDelegatedCodexTool} from '../plugins/codex-run/delegated-tool.mjs';

const context=()=>({
  task:{id:'fixture',revision:1,workspaceAccess:'restricted'},person:{id:'fixture-role'},conv:{id:'fixture-chat'},
  taskWorkspace:'/runtime-only/artifacts',executionCwd:'/runtime-only/approved project',workspaceScope:'approved-project',
  scopedProject:true,projectIdentity:{device:'device',inode:'inode'},assertCurrent:()=>true,executionWriteAllowed:()=>{throw new Error('legacy Client write decision must not be consulted');},
  signal:new AbortController().signal,
});

test('delegated Codex forwards actual runtime authority without interpreting Client policy presets',async()=>{
  const options=context(),calls=[];
  const rejected=Object.assign(new Error('The runtime denied the requested process'),{code:'RUNTIME_NATIVE_DENIED'});
  const tools=createDelegatedCodexTool({run:async input=>{
    calls.push(input);
    if(input.runtimeProcess.denied)throw rejected;
    return {status:'completed'};
  }})(options);
  const tool=tools.find(entry=>entry.definition.name==='run_codex');
  const accepted={launch(){}},denied={launch(){},denied:true};
  const prompt='  preserve this prompt  ';
  const response=await tool.handler({prompt},{runtimeProcess:accepted,runtimeNativePolicy:{sandbox:'read-only'}});
  assert.equal(response.workspaceScope,'approved-project');
  assert.equal(calls[0].projectRoot,options.executionCwd);
  assert.equal(calls[0].prompt,prompt);
  assert.equal(calls[0].runtimeProcess,accepted);
  await assert.rejects(tool.handler({prompt},{runtimeProcess:denied,runtimeNativePolicy:{sandbox:'danger-full-access'}}),error=>error===rejected);
  assert.equal(calls.length,2);
});

test('alternate backend receives the same runtime binding and retains task/source admission',async()=>{
  let current=true,options;
  const input={...context(),assertCurrent:()=>current};
  const tools=createDelegatedCodexTool({runBackend:async value=>{options=value;return {ok:true};}});
  const backend=input=>tools(input).find(tool=>tool.definition.name==='run_development_backend');
  const runtimeProcess={launch(){}};
  await backend(input).handler({backend:'agy-acp',prompt:'Run the approved task',provider:'Fixture Gemini',model:'QA One'},{runtimeProcess});
  assert.equal(options.projectRoot,input.executionCwd);
  assert.equal(options.runtimeProcess,runtimeProcess);
  assert.deepEqual(options.modelSelection,{provider:'Fixture Gemini',model:'QA One'});
  await assert.rejects(backend(input).handler({backend:'dsh',prompt:'Run',model:'QA One'},{runtimeProcess}),{code:'TASK_ARGUMENTS_INVALID'});
  assert.equal(backend({...input,scopedProject:false}),undefined);
  const tool=backend(input);
  current=false;
  assert.equal(backend(input),undefined);
  await assert.rejects(tool.handler({backend:'dsh',prompt:'Run'},{runtimeProcess}),{code:'TASK_PROJECT_DENIED'});
});

test('runtime dispatch still rejects a revoked caller lease or cancelled task',async()=>{
  let active=true,calls=0;
  const abort=new AbortController();
  const options={...context(),signal:abort.signal,hostFilesystemAuthority:{
    mode:'administrator',assertCurrent:()=>active,
    revalidate:()=>{throw new Error('Only the runtime should revalidate execution');},
  }};
  const [tool]=createDelegatedCodexTool({run:async()=>{calls++;return {status:'completed'};}})(options);
  await tool.handler({prompt:'Run'}, {runtimeProcess:{launch(){}}});
  active=false;
  await assert.rejects(tool.handler({prompt:'Run'}),{code:'TASK_PROJECT_DENIED'});
  active=true;
  abort.abort();
  await assert.rejects(tool.handler({prompt:'Run'}),{name:'AbortError'});
  assert.equal(calls,1);
});
