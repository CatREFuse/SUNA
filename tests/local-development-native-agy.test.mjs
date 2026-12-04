import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {createLocalDevelopmentRunner} from '../plugins/codex-run/local-development-backends.mjs';
import {createDelegatedCodexTool} from '../plugins/codex-run/delegated-tool.mjs';

function runtimeChild(){
  const child=new EventEmitter();
  child.stdin=new PassThrough();
  child.stdout=new PassThrough();
  child.stderr=new PassThrough();
  let resolveExit,stopped=false;
  child.exited=new Promise(resolve=>{resolveExit=resolve;});
  child.stop=async()=>{
    if(stopped)return;
    stopped=true;
    resolveExit({code:0});
    child.stdout.end();
    child.stderr.end();
    child.emit('close',0);
  };
  child.stdin.on('finish',()=>void child.stop());
  return child;
}

function acpChild(spec,extra={}){
  const child=runtimeChild();
  const emit=packet=>child.stdout.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\n');
  let buffer='',projectUrl,promptId,initializeId;
  const finishPrompt=()=>{
    emit({method:'session/update',params:{update:{
      sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Unit project checked.'},
    }}});
    emit({id:promptId,result:{stopReason:'end_turn'}});
  };
  const runProjectCommand=async()=>{
    const response=await fetch(projectUrl,{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',
        params:{name:'bash',arguments:{command:'exit 0'}}}),
    });
    assert.equal(response.status,200);
    assert.equal((await response.json()).result.isError,false);
    finishPrompt();
  };
  const defaultPermission=()=>({
    sessionId:extra.forgedSession?'forged':'unit-acp-session',
    toolCall:{name:extra.otherTool?'run_command':'mcp_suna_workspace_bash'},
    options:[{optionId:'allow',kind:'allow_once'},{optionId:'deny',kind:'reject_once'}],
  });
  const handle=async message=>{
    if(message.id===9000&&!message.method){
      extra.outcomes?.push(message.result.outcome);
      if(initializeId!==undefined){
        emit({id:initializeId,result:{protocolVersion:1}});
        initializeId=undefined;
      }else if(message.result.outcome.outcome==='selected'){
        await runProjectCommand();
      }else finishPrompt();
      return;
    }
    if(message.method==='initialize'){
      if(extra.authError){
        emit({id:message.id,error:{code:-32000,message:'Authentication required'}});
      }else if(extra.beforeSession){
        initializeId=message.id;
        emit({id:9000,method:'session/request_permission',params:{
          toolCall:{name:'mcp_suna_workspace_bash'},
          options:[{optionId:'allow',kind:'allow_once'}],
        }});
      }else emit({id:message.id,result:{protocolVersion:1}});
      return;
    }
    if(message.method==='session/new'){
      projectUrl=message.params.mcpServers[0]?.url;
      if(!projectUrl){
        const config=JSON.parse(await readFile(spec.env.HOME+'/.gemini/config/mcp_config.json','utf8'));
        projectUrl=config.mcpServers.suna_workspace.serverUrl;
      }
      await fetch(projectUrl,{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'}),
      });
      emit({id:message.id,result:{sessionId:extra.emptySession?'':'unit-acp-session'}});
      return;
    }
    if(message.method==='session/prompt'){
      promptId=message.id;
      if(spec.env.HOME===homedir()){
        const params=Object.hasOwn(extra,'permissionParams')?extra.permissionParams:defaultPermission();
        emit({id:9000,method:'session/request_permission',params});
      }else await runProjectCommand();
    }
  };
  child.stdin.on('data',bytes=>{
    buffer+=bytes;
    const lines=buffer.split('\n');
    buffer=lines.pop();
    for(const line of lines.filter(Boolean)){
      void handle(JSON.parse(line)).catch(error=>{
        child.stderr.write(error.message);
        void child.stop();
      });
    }
  });
  return child;
}

async function fixture(t,extra={}){
  const root=await mkdtemp('/private/tmp/suna-agy-unit-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  let opened=0;
  const launches=[];
  const session={
    api:'google-generative-ai',origin:'http://127.0.0.1:32123',port:32123,
    apiKey:'unit-relay-1234567890123456789012345',model:'gemini-unit',close:async()=>{},
  };
  const run=createLocalDevelopmentRunner({jobRoot:root,openModelSession:async options=>{
    opened++;
    extra.open?.(options);
    return session;
  }});
  const input={
    backend:'agy-acp',prompt:'Only the unit project.',projectRoot:root,
    taskId:'unit',revision:1,signal:new AbortController().signal,assertCurrent:()=>true,
    runtimeProcess:{
      ...(extra.approve?{approve:extra.approve}:{}),
      launch:async spec=>{
        launches.push(spec);
        const child=spec.executable==='/bin/bash'?runtimeChild():acpChild(spec,extra);
        spec.signal.addEventListener('abort',()=>void child.stop(),{once:true});
        return child;
      },
    },
  };
  return {run,input,launches,opened:()=>opened,root};
}

test('ordinary ACP uses existing native HOME and MCP without any Client provider',async t=>{
  const f=await fixture(t);
  const result=await f.run(f.input);
  assert.equal(result.ok,true);
  assert.equal(result.authentication,'native');
  assert.deepEqual(result.commandExitCodes,[0]);
  assert.equal(f.opened(),0);
  assert.equal(f.launches[0].env.HOME,homedir());
  for(const variable of ['GEMINI_API_KEY','PATH','XDG_CONFIG_HOME'])
    assert(!Object.hasOwn(f.launches[0].env,variable));
  assert.equal(f.launches[0].cwd,f.root);
});

test('explicit provider/model keeps isolated Client Gemini mode, no fallback',async t=>{
  const selection={provider:'configured',model:'gemini-unit'};
  const f=await fixture(t,{open:options=>assert.deepEqual(options.modelSelection,selection)});
  const result=await f.run({...f.input,modelSelection:selection});
  assert.equal(result.ok,true);
  assert.equal(result.authentication,'client');
  assert.equal(f.opened(),1);
  assert.notEqual(f.launches[0].env.HOME,homedir());
  assert.equal(f.launches[0].env.GEMINI_API_KEY,'unit-relay-1234567890123456789012345');
});

test('explicit Client mode remains available without selecting another account automatically',async t=>{
  const f=await fixture(t);
  assert.equal((await f.run({...f.input,auth:'client'})).authentication,'client');
  assert.equal(f.opened(),1);
});

test('native authentication failure preserves exact actionable code, never retries another account',async t=>{
  const f=await fixture(t,{authError:true});
  await assert.rejects(f.run(f.input),{code:'AGY_AUTH_REQUIRED'});
  assert.equal(f.opened(),0);
  assert.equal(f.launches.length,1);
});

test('conflicting native and Client selection fails before launch',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.run({...f.input,auth:'native',modelSelection:{model:'other'}}),
    {code:'TASK_ARGUMENTS_INVALID'});
  assert.equal(f.launches.length,0);
});

test('invalid mode on another backend remains rejected',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.run({...f.input,backend:'dsh',auth:'native'}),{code:'TASK_ARGUMENTS_INVALID'});
  assert.equal(f.launches.length,0);
});

for(const role of ['plana','arona'])test(role+' formal background entry exposes same native backend and identity boundary',async()=>{
  let observed;
  const tools=createDelegatedCodexTool({run:async()=>{},runBackend:async args=>{
    observed=args;
    return {ok:true,status:'completed'};
  }})({
    task:{id:'task-'+role,revision:3},person:{id:role},conv:{id:'conv-'+role},
    executionCwd:'/approved/project',taskWorkspace:'/private/task',workspaceScope:'approved-project',
    scopedProject:true,signal:new AbortController().signal,assertCurrent:()=>true,
  });
  const tool=tools.find(entry=>entry.definition.name==='run_development_backend');
  assert(tool);
  assert.equal(tool.definition.runtimeProcess,true);
  const runtimeProcess={launch:async()=>{}};
  const result=await tool.handler({backend:'agy-acp',prompt:'Do the task.'},{runtimeProcess});
  assert.equal(result.workspaceScope,'approved-project');
  assert.equal(observed.taskId,'task-'+role);
  assert.equal(observed.projectRoot,'/approved/project');
  assert.equal(observed.runtimeProcess,runtimeProcess);
  assert.equal(observed.auth,undefined);
});

for(const mode of ['forged-session','other-tool','explicit-rejection'])test('native MCP permission rejects '+mode,async t=>{
  const outcomes=[];
  const f=await fixture(t,{
    outcomes,
    ...(mode==='forged-session'?{forgedSession:true}:{}),
    ...(mode==='other-tool'?{otherTool:true}:{}),
    ...(mode==='explicit-rejection'?{approve:async()=>undefined}:{}),
  });
  const result=await f.run(f.input);
  assert.equal(result.ok,false);
  assert.deepEqual(outcomes,[{outcome:'cancelled'}]);
  assert.equal(f.launches.length,1);
  assert.deepEqual(result.commandExitCodes,[]);
});

test('explicit Client provider failure never falls back to native credentials',async t=>{
  const root=await mkdtemp('/private/tmp/suna-agy-no-fallback-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  let launches=0;
  const run=createLocalDevelopmentRunner({jobRoot:root,openModelSession:async()=>{
    throw Object.assign(Error('Client configuration unavailable'),{code:'AGY_AUTH_REQUIRED'});
  }});
  await assert.rejects(run({
    backend:'agy-acp',prompt:'test',projectRoot:root,taskId:'no-fallback',revision:1,
    modelSelection:{provider:'explicit'},signal:new AbortController().signal,assertCurrent:()=>true,
    runtimeProcess:{launch:async()=>{launches++;}},
  }),{code:'AGY_AUTH_REQUIRED'});
  assert.equal(launches,0);
});

test('permission before session/new cannot call an approver or select an option',async t=>{
  const outcomes=[];
  let approvals=0;
  const f=await fixture(t,{beforeSession:true,outcomes,approve:async()=>{approvals++;return 'allow';}});
  await f.run(f.input);
  assert.deepEqual(outcomes[0],{outcome:'cancelled'});
  // The later valid permission may reach the callback, but the early one cannot.
  assert.equal(approvals,1);
});

const validOptions=[{optionId:'allow',kind:'allow_once'}];
const malformedRequests=[
  ['missing params',undefined],
  ['null params',null],
  ['missing options',{sessionId:'unit-acp-session'}],
  ['non-array options',{sessionId:'unit-acp-session',options:{optionId:'allow'}}],
  ['null option',{sessionId:'unit-acp-session',options:[null]}],
  ['numeric option ID',{sessionId:'unit-acp-session',options:[{optionId:1,kind:'allow_once'}]}],
  ['empty option ID',{sessionId:'unit-acp-session',options:[{optionId:' ',kind:'allow_once'}]}],
  ['duplicate option IDs',{sessionId:'unit-acp-session',options:[...validOptions,...validOptions]}],
  ['missing session ID',{toolCall:{name:'mcp_suna_workspace_bash'},options:validOptions}],
];
for(const [name,permissionParams] of malformedRequests)test('malformed permission is cancelled: '+name,async t=>{
  const outcomes=[];
  let approvals=0;
  const f=await fixture(t,{permissionParams,outcomes,approve:async()=>{approvals++;return 'allow';}});
  const result=await f.run(f.input);
  assert.equal(result.ok,false);
  assert.deepEqual(outcomes,[{outcome:'cancelled'}]);
  assert.equal(approvals,0);
  assert.equal(f.launches.length,1);
});


test('multiple distinct allow_once options are not guessed',async t=>{
  const outcomes=[];
  const f=await fixture(t,{outcomes,permissionParams:{
    sessionId:'unit-acp-session',toolCall:{name:'mcp_suna_workspace_bash'},
    options:[{optionId:'first',kind:'allow_once'},{optionId:'second',kind:'allow_once'}],
  }});
  assert.equal((await f.run(f.input)).ok,false);
  assert.deepEqual(outcomes,[{outcome:'cancelled'}]);
  assert.equal(f.launches.length,1);
});

test('empty session/new identity is rejected before a prompt',async t=>{
  const f=await fixture(t,{emptySession:true});
  await assert.rejects(f.run(f.input),{code:'DEVELOPMENT_PROTOCOL_FAILED'});
  assert.equal(f.launches.length,1);
});
