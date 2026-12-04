import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {createHarnessWebFilesBinding,apply as installWebFiles} from '../plugins/suna-dsh/harness-web-files.mjs';
import {prepareNativeExecutionPreset,withoutManagedShellFacts,nativeBackendUnavailableReason,apply as installOwnerGuard} from '../plugins/suna-dsh/native-preset.mjs';

test('execution preset contains reviewed modules only, no standard persona, and exact Agent ownership',async()=>{
  let declaration,guard,disposed=false;
  const presets={async register(value){declaration=value;return async()=>{disposed=true;};},async mount(){installOwnerGuard({tools:{guard(fn){guard=fn;}}},declaration.plugins[0].config);}};
  const host={get:key=>key==='agentPresets'?presets:undefined},agent={id:'role-session'};
  const preset=await prepareNativeExecutionPreset(host,{allow:['todo_write','bash','send_message']});
  const result=await preset.mount({tools:{schemas:()=>[{name:'todo_write'},{name:'bash'},{name:'send_message'}]}},agent);
  assert.deepEqual(result.enabledNames,['todo_write']);assert.deepEqual(result.unavailable.map(x=>x.name),['bash','send_message']);assert.equal(declaration.plugins.length,2);assert(!JSON.stringify(declaration).includes('standard'));assert.equal(guard({agent}),undefined);assert.equal(typeof guard({agent:{id:agent.id}}),'string');
  await preset.close();assert(disposed);assert.equal(typeof guard({agent}),'string');
});

test('missing preset API and unsupported families stay explicitly unavailable',async()=>{
  const preset=await prepareNativeExecutionPreset({get:()=>undefined},{allow:['bash']});assert.deepEqual(await preset.mount({},{}),{enabledNames:[],unavailable:[{name:'bash',reason:'native.execution_backend_unavailable'}]});await preset.close();
});

test('confined shell delegation strips SDK host facts without merging them or discarding explicit env rejection',()=>{
  const request={command:'printf hello',dshEnv:{DSH_HOME:'/private/host',DSH_SECRET:'private'},env:{API_KEY:'caller-secret'}};const result=withoutManagedShellFacts(request);
  assert.deepEqual(result,{command:'printf hello',env:{API_KEY:'caller-secret'}});assert.equal(Object.hasOwn(result,'dshEnv'),false);assert.equal(request.dshEnv.DSH_HOME,'/private/host');assert.equal(result.env,request.env);
});

test('unsupported native families report explicit backend boundaries rather than inheriting host execution',()=>{
  for(const [tool,reason] of [['pwsh','native.pwsh_backend_unavailable'],['terminal_open','native.pty_backend_unavailable'],['job_kill','native.background_jobs_unavailable'],['subagent','native.delegation_backend_unavailable'],['plugin_manager','native.host_management_unavailable'],['web_fetch','native.web_fetch_backend_unavailable'],['working_directory','native.workspace_binding_fixed']])assert.equal(nativeBackendUnavailableReason(tool),reason);
  for(const safe of ['read','write','edit','read_image','bash','todo_write','get_goal'])assert.equal(nativeBackendUnavailableReason(safe),undefined);
});

// Evaluate the complete production module with only its resource factories
// replaced. This exercises every composition path without requiring a sandbox,
// network, experimental loader, or a production test hook.
const presetUrl=new URL('../plugins/suna-dsh/native-preset.mjs',import.meta.url);
const presetSource=(await readFile(presetUrl,'utf8')).replace(/^import .*;\r?\n/gm,'').replace(/\bexport /g,'').replaceAll('import.meta.url',JSON.stringify(presetUrl.href));
const turn=()=>new Promise(resolve=>setImmediate(resolve));
function deferred(){let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};}
function compositionFixture({stage='normal',actions={},realWeb=false,official=false,workspaceRoot='/synthetic/workspace'}={}){
  const calls={machine:0,web:0,dispose:0,register:0},errors={},controller=new AbortController();let declaration,actualWeb;
  const invoke=name=>{calls[name]++;return actions[name]?.();};
  const presets={defaultId:official?'runtime-selected':undefined,register(value){calls.register++;declaration=value;if(stage==='registration')throw errors.primary??=new Error('synthetic registration failure');return ()=>invoke('dispose');},async mount(){}};
  const officialTool={apply(ctx){ctx.tools.register({name:'web_fetch',description:'Fetch',parameters:{type:'object',properties:{url:{type:'string'}},required:['url']},execute:async()=>({url:'https://example.com/',body:{kind:'text',content:'synthetic'}})});}};
  const context={hostReadNativeTool:name=>['read','read_image','list_directory'].includes(name),randomUUID,URL,path,AggregateError,Promise,process:{argv:['node',presetUrl.pathname],env:{}},os:{tmpdir:()=>'/synthetic/tmp'},createRequire:()=>{throw Error('unexpected dependency resolution');},realpath:async value=>value,mkdtemp:async()=>{throw Error('unexpected capability probe');},rm:async()=>{},systemMetricsInstructions:'',
    createNativeBackends:async()=>({close:()=>invoke('machine')}),
    openDevelopmentNetwork:()=>assert.fail('unexpected network broker startup'),developmentNetworkProfile:{},
    readHarnessFetch:async()=>({officialTool,toolConfig:{search:false,fetch:true}}),
    createHarnessWebFilesBinding:options=>{
      if(realWeb){actualWeb=createHarnessWebFilesBinding(options);const close=actualWeb.close;actualWeb.close=()=>{calls.web++;return close();};return actualWeb;}
      return {bindingId:'synthetic-web',bindAgent(){},close:()=>invoke('web')};
    },
  };
  const module=runInNewContext(presetSource+'\n;({prepareNativeExecutionPreset,bindingCount:()=>bindings.size});',context);
  const host={get:name=>name==='agentPresets'?(stage==='early'?undefined:presets):name==='permissionPresets'?{names:['auto']}:undefined};
  return {calls,errors,controller,module,get declaration(){return declaration;},get actualWeb(){return actualWeb;},prepare:()=>module.prepareNativeExecutionPreset(host,{allow:['bash','web_search','web_fetch'],workspaceRoot,signal:controller.signal,authorize:()=>true,...(official?{official:true}:{})})};
}
function reasons(error){return error instanceof AggregateError?error.errors:[error];}
for(const stage of ['normal','registration','early'])for(const resource of stage==='normal'?['dispose','machine','web']:['machine','web'])for(const sync of [false,true]){
  test(`${stage} cleanup independently attempts every resource after ${resource} ${sync?'throws':'rejects'}`,async()=>{
    const failure=new Error('synthetic '+resource+' failure'),f=compositionFixture({stage,actions:{[resource]:()=>{if(sync)throw failure;return Promise.reject(failure);}}});
    let operation;
    if(stage==='normal'){const preset=await f.prepare();operation=preset.close();assert.equal(preset.close(),operation);assert.equal(f.module.bindingCount(),0);}else operation=f.prepare();
    await assert.rejects(operation,error=>reasons(error).includes(failure)&&(stage!=='registration'||reasons(error).includes(f.errors.primary)));
    assert.equal(f.calls.machine,1);assert.equal(f.calls.web,1);assert.equal(f.calls.dispose,stage==='normal'?1:0);assert.equal(f.module.bindingCount(),0);
  });
}
for(const stage of ['normal','registration','early'])test(`${stage} preserves all simultaneous cleanup failures`,async()=>{
  const machine=new Error('synthetic machine'),web=new Error('synthetic web'),dispose=new Error('synthetic dispose');
  const f=compositionFixture({stage,actions:{machine:()=>{throw machine;},web:()=>Promise.reject(web),dispose:()=>{throw dispose;}}});
  const operation=stage==='normal'?(await f.prepare()).close():f.prepare();
  await assert.rejects(operation,error=>{const all=reasons(error);assert(all.includes(machine)&&all.includes(web));if(stage==='normal')assert(all.includes(dispose));if(stage==='registration')assert(all.includes(f.errors.primary));return true;});
  assert.equal(f.calls.machine,1);assert.equal(f.calls.web,1);
});
for(const stage of ['normal','registration','early'])for(const resource of stage==='normal'?['dispose','machine','web']:['machine','web'])test(`${stage} pending ${resource} does not postpone other cleanup attempts or imply completion`,async()=>{
  const gate=deferred(),f=compositionFixture({stage,actions:{[resource]:()=>gate.promise}});let settled=false;
  const operation=stage==='normal'?(await f.prepare()).close():f.prepare();const observed=operation.then(()=>{settled=true;},error=>{settled=true;if(stage!=='registration')throw error;assert(reasons(error).includes(f.errors.primary));});
  try{await turn();assert.equal(f.calls.web,1);assert.equal(f.calls.machine,1);assert.equal(settled,false);assert.equal(f.module.bindingCount(),0);}finally{gate.resolve();await observed;}
});
test('legacy machine failure retires the actual web binding and keeps exact Agent ownership',async t=>{
  const workspaceRoot=await mkdtemp(path.join(os.tmpdir(),'suna-test-harness-'));t.after(()=>rm(workspaceRoot,{recursive:true,force:true}));
  const failure=new Error('synthetic machine failure'),f=compositionFixture({realWeb:true,workspaceRoot,actions:{machine:()=>Promise.reject(failure)}}),preset=await f.prepare(),agent={id:'synthetic-owner'};
  await preset.mount({tools:{schemas:()=>[{name:'bash'},{name:'web_fetch'}]}},agent);const web=f.actualWeb;
  let definition;
  const ctx={tools:{get(){},register(value){definition=value;}},web:{},systemPrompt:{},on(){}};
  installWebFiles(ctx,{bindingId:web.bindingId});assert(definition);
  const exec={agent,name:'web_fetch',token:{},signal:new AbortController().signal},args={url:'https://example.com/'};
  await assert.rejects(definition.execute(args,{...exec,agent:{id:agent.id}}));
  const receipt=await definition.execute(args,exec);assert.equal(await readFile(receipt.path,'utf8'),'synthetic');
  await assert.rejects(preset.close(),error=>error===failure);
  assert.throws(()=>installWebFiles(ctx,{bindingId:web.bindingId}));
  await assert.rejects(definition.execute(args,exec));assert.equal(f.calls.web,1);
});
test('official native composition leaves configuration to the DSH-selected agent preset',async t=>{
 const f=compositionFixture({official:true}),preset=await f.prepare();t.after(()=>preset.close());
 const plugins=[];
 const mounted=await preset.mount({tools:{schemas:()=>[{name:'bash'},{name:'web_fetch'}]},plugin:async plugin=>plugins.push(plugin.name)},{});
 assert.equal(f.calls.machine,0);
 assert.equal(f.calls.register,0);
 assert.deepEqual(plugins,['suna-native-web-files']);
 assert.deepEqual(Array.from(mounted.enabledNames),['bash','web_fetch']);
 assert.deepEqual(Array.from(mounted.unavailable,value=>value.name),['web_search']);
});

test('directory listing uses only DSH filesystem and supports bounded continuation',async()=>{
  const {apply}=await import('../plugins/suna-dsh/native-read-directory.mjs');
  const signal=new AbortController().signal,agent={};
  const target={displayPath:'/fixture/project',targetKey:'fixture'};
  let definition;
  apply({
    tools:{register(value){definition=value;}},
    workingDirectory:{async ensure(who,abort){assert.equal(who,agent);assert.equal(abort,signal);return '/fixture';}},
    fs:{
      async resolve(path,options){assert.equal(path,'project');assert.deepEqual(options,{cwd:'/fixture',signal});return target;},
      async listDir(resolved,abort){assert.equal(resolved,target);assert.equal(abort,signal);return Array.from({length:101},(_,index)=>({name:`entry-${index}`,type:'file',target:{targetKey:'hidden-provider-id'}}));},
    },
  });
  const list=offset=>definition.execute({path:'project',offset},{agent,signal});
  const first=await list();
  assert.equal(first.entries.length,100);
  assert.equal(first.nextOffset,100);
  assert.deepEqual(await list(first.nextOffset),{entries:[{name:'entry-100',type:'file'}],truncated:false});
});
