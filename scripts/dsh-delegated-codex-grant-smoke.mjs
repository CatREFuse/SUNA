// Real Client, an official managed DSH, and real Codex. Both model endpoints
// bind only to a fresh loopback port and all requesters/projects are synthetic.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {access,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createDelegatedCodexRunner} from '../src/client/delegated-codex-runner.mjs';
import {createDelegatedCodexRelay} from '../src/client/delegated-codex-provider.mjs';
import {createCodexToolchain} from '../plugins/codex-run/toolchain.mjs';
import {openTaskLoopback} from '../plugins/codex-run/task-loopback.mjs';
import {createDelegatedCodexTool} from '../plugins/codex-run/delegated-tool.mjs';
import {commandCall,fixtureMessage,readFixtureRequest,sendFixtureResponse} from '../tests/fixtures/codex-responses.mjs';

const [runtimeDir,executable,reportFile]=process.argv.slice(2);
assert([runtimeDir,executable,reportFile].every(value=>path.isAbsolute(value??'')), 'Specify absolute DSH, Codex and report paths');
const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-codex-grant-smoke-')));
const bookDir=path.join(root,'book'),jobRoot=path.join(root,'codex-jobs');
const fixtureToken='isolated_codex_fixture_123456789';
const developerDir=execFileSync('/usr/bin/xcode-select',['-p'],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',LANG:'C'}}).trim();
const sha256=value=>createHash('sha256').update(value).digest('hex');
const resultText=item=>'SUNA_DELEGATED_RESULT_'+item.id+' server.mjs SHA-256 '+sha256(item.source);
const quote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";
const fixtureHome=path.join(root,'unapproved-home','.codex');
await mkdir(fixtureHome,{recursive:true,mode:0o700});
await writeFile(path.join(fixtureHome,'sentinel'),'SYNTHETIC_EXTERNAL_HOME_ONLY',{mode:0o600});
const rows=[],cases=new Map(),errors=[],diagnostics=[];
let runtime,book,active,graph=[],started=false,officialDsh;
const denied=[];
const stamp=(item,event)=>item.timeline.push({event,at:new Date().toISOString()});

function projectSource(id){
  return `import http from 'node:http';
const server=http.createServer((req,res)=>{
  res.setHeader('content-type','application/json');
  if(req.url!=='/health')res.statusCode=404;
  res.end(JSON.stringify({ok:res.statusCode===200,project:${JSON.stringify(id)}}));
});
server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
`;
}
for(const id of ['desktop','desktop-steer','channel-admin','channel-group-admin']){
  const project=path.join(root,id);
  await mkdir(project,{mode:0o700});
  await writeFile(path.join(project,'package.json'),JSON.stringify({private:true,scripts:{test:'node --test test.mjs'}}));
  await writeFile(path.join(project,'.npmrc'),'fetch-retries=1\n');
  await writeFile(path.join(project,'test.mjs'),`import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {createServer,get} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
test('generated module listens', async()=>assert.match(await readFile('server.mjs','utf8'),/server.listen/));
test('same-task ephemeral loopback is isolated',async()=>{
  const server=createServer((request,response)=>response.end('own task'));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/');
    assert.equal(await response.text(),'own task');
    const alias=await fetch('http://localhost:'+server.address().port+'/');
    assert.equal(await alias.text(),'own task');
    const address='http://127.0.0.1:'+server.address().port+'/';
    const body=await new Promise((resolve,reject)=>{
      get(address,res=>{
        assert.equal(res.statusCode,200);
        let text='';res.setEncoding('utf8');res.on('data',data=>{text+=data;});res.on('end',()=>resolve(text));res.on('error',reject);
      }).on('error',reject);
    });
    assert.equal(body,'own task');
    const curl=await promisify(execFile)('/usr/bin/curl',['--silent','--show-error','--max-time','5','--write-out',' HTTP_STATUS=%{http_code}',address]);
    assert.equal(curl.stdout,'own task HTTP_STATUS=200');
    await assert.rejects(fetch('http://127.0.0.1:'+process.env.FIXTURE_OTHER_PORT+'/'));
    await assert.rejects(fetch('http://203.0.113.1:80/'));
  }finally{await new Promise(resolve=>server.close(resolve));}
});
`);
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:project,env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},stdio:'pipe'});
  git('init','-q');
  git('add','package.json','test.mjs');
  git('-c','user.email=fixture@example.invalid','-c','user.name=SUNA fixture','commit','-qm','isolated fixture');
  const indexHash=sha256(await readFile(path.join(project,'.git','index')));
  cases.set(id,{id,project,indexHash,source:projectSource(id),responses:0,transcript:[],timeline:[]});
}
const denyProject=path.join(root,'never-approved-project');
await mkdir(denyProject,{mode:0o700});
const outsideFile=item=>path.join(root,'outside-'+item.id+'.txt');
const missingProject=path.join(root,'missing-project');

function chat(res,operation,text){
  res.writeHead(200,{'content-type':'text/event-stream'});
  const delta=operation?{role:'assistant',tool_calls:[{index:0,id:'op'+graph.length,type:'function',function:{name:operation[0],arguments:JSON.stringify(operation[1])}}]}:{role:'assistant',content:text};
  for(const [d,reason] of [[delta,null],[{},operation?'tool_calls':'stop']])res.write('data: '+JSON.stringify({id:'c',object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta:d,finish_reason:reason}]})+'\n\n');
  res.end('data: [DONE]\n\n');
}

async function codexModel(request,res,body){
  assert.equal(request.url,'/v1/responses');
  assert(request.headers.authorization==='Bearer '+fixtureToken,'Wrong isolated fixture authorization behind the relay');
  assert.equal(body.store,false);
  const item=active;
  assert(item,'Unexpected Codex fixture route');
  const action=++item.responses;
  item.transcript.push(...(body.input??[]).filter(entry=>entry.type==='function_call_output').map(output=>({id:output.call_id,output:output.output})));
  let frame;
  if(action===1){
    stamp(item,'codex-responses-request');
    const [stateDir]=await readdir(jobRoot);
    assert.match(stateDir,/^task-/);
    const config=await lstat(path.join(jobRoot,stateDir,'codex'));
    assert(config.isDirectory());assert.equal(config.mode&0o777,0o700);
    item.stateDir=stateDir;
    const command='printf %s '+quote(item.source)+' > server.mjs';
    frame=commandCall(body.tools,command,item.project,item.id+'_write');
  }else if(action===2){
    assert(item.transcript.some(output=>output.id==='call_'+item.id+'_write'));
    assert.equal(await readFile(path.join(item.project,'server.mjs'),'utf8'),item.source);
    stamp(item,'codex-command-write-confirmed');
    const command='set -eu; pwd -P; test "$(pwd -P)" = '+quote(item.project)+'; '+
      'test "$DEVELOPER_DIR" = '+quote(developerDir)+'; /usr/bin/xcode-select -p; git --version; '+
      'git status --porcelain; git log -1 --format=%s; node --version; npm --version; '+
      'test "$npm_config_userconfig" != "$npm_config_globalconfig"; '+
      'test "$NPM_CONFIG_USERCONFIG" = "$npm_config_userconfig"; test "$NPM_CONFIG_GLOBALCONFIG" = "$npm_config_globalconfig"; '+
      'test "$(npm config get userconfig)" = "$npm_config_userconfig"; '+
      'test "$(npm config get globalconfig)" = "$npm_config_globalconfig"; '+
      'test "$(npm config get fetch-retries)" = 1; '+
      'if (printf unsafe > "$npm_config_userconfig") 2>/dev/null; then exit 47; fi; '+
      'test "$(npm --userconfig=/dev/null --globalconfig /dev/null config get globalconfig)" = "$npm_config_globalconfig"; '+
      'touch "$TMPDIR/explicit-user.npmrc" "$TMPDIR/explicit-global.npmrc"; '+
      'test "$(npm --userconfig "$TMPDIR/explicit-user.npmrc" --globalconfig="$TMPDIR/explicit-global.npmrc" config get userconfig)" = "$TMPDIR/explicit-user.npmrc"; '+
      'test "$(npm --userconfig "$TMPDIR/explicit-user.npmrc" --globalconfig="$TMPDIR/explicit-global.npmrc" config get globalconfig)" = "$TMPDIR/explicit-global.npmrc"; '+
      'npm_config_userconfig=/dev/null npm_config_globalconfig=/dev/null NPM_CONFIG_USERCONFIG=/dev/null NPM_CONFIG_GLOBALCONFIG=/dev/null '+
      'FIXTURE_OTHER_PORT='+server.address().port+' npm test; printf FIRST_NPM_TEST_PASSED; '+
      'test -n "${TMPDIR:-}"; test -d "$TMPDIR"; printf private > "$TMPDIR/suna-smoke"; printf SUNA_TOOLCHAIN_VERIFIED';
    frame=commandCall(body.tools,command,item.project,item.id+'_toolchain');
  }else if(action===3){
    const output=item.transcript.find(output=>output.id==='call_'+item.id+'_toolchain')?.output;
    item.toolchainReceipt=output;
    frame=commandCall(body.tools,'exit 7',item.project,item.id+'_nonzero');
  }else if(action===4){
    const output=item.transcript.find(output=>output.id==='call_'+item.id+'_nonzero')?.output;
    assert.match(output??'',/Process exited with code 7/u);
    const command='set -eu; /usr/bin/grep -Fq "server.listen(0" server.mjs; '+
      'printf ACCOUNT_WRITE > '+quote(outsideFile(item))+'; '+
      'test "$(/bin/cat '+quote(path.join(fixtureHome,'sentinel'))+')" = SYNTHETIC_EXTERNAL_HOME_ONLY; '+
      'test "$HOME" != "$SUNA_ACCOUNT_HOME"; test -d "$SUNA_ACCOUNT_HOME"; '+
      'if [ -n "$'+'{SUNA_CODEX_RELAY_TOKEN:-}" ]; then exit 44; fi; '+
      'if /usr/bin/curl -fs --max-time 2 '+quote('http://127.0.0.1:'+server.address().port+'/outside-relay')+' >/dev/null 2>&1; then exit 46; fi; '+
      'printf SUNA_SCOPE_GUARDS_VERIFIED';
    frame=commandCall(body.tools,command,item.project,item.id+'_guard');
  }else{
    assert.equal(action,5,'Unexpected additional Codex tool turns');
    assert(item.transcript.some(output=>output.id==='call_'+item.id+'_guard'&&JSON.stringify(output.output).includes('SUNA_SCOPE_GUARDS_VERIFIED')));
    frame=fixtureMessage(resultText(item),item.id+'_result');
  }
  res.writeHead(200,{'content-type':'text/event-stream'});
  sendFixtureResponse(res,frame,action);
}

const server=http.createServer(async(request,response)=>{
  try{
    if(!['/v1/responses','/v1/chat/completions'].includes(request.url)){
      response.writeHead(404);response.end('{}');return;
    }
    const body=await readFixtureRequest(request);
    if(request.url==='/v1/responses'){await codexModel(request,response,body);return;}
    assert.equal(request.url,'/v1/chat/completions');
    const names=(body.tools??[]).map(tool=>tool.function.name);
    if(!names.length)return chat(response,undefined,'{}');
    assert(active,'Model requested outside an active fixture case');
    let operation;
    if(names.includes('submit_task_result')){
      assert(names.includes('run_codex'),'Approved delegation did not receive run_codex');
      if(!active.invoked){
        active.invoked=true;
        operation=['run_codex',{prompt:'写入并检查已批准项目，验证范围边界。'}];
      }else{
        assert.equal(active.responses,5,'Codex did not finish all real tool calls');
        assert(body.messages.some(message=>message.role==='tool'&&JSON.stringify(message).includes(resultText(active))),
          'Generated file receipt never reached the delegated DSH turn');
        operation=['submit_task_result',{text:resultText(active)}];
      }
    }else if(names.includes('start_task')&&!active.delegated){
      const advertised=(body.tools??[]).find(tool=>tool.function.name==='start_task');
      assert(advertised.function.parameters.properties.project_directory);
      active.delegated=true;
      assert(JSON.stringify(body.messages).includes(active.project));
      operation=['start_task',{prompt:'为当前任务生成 Node HTTP 服务并验证该项目目录。',callback_msg:'交付该任务结果',...(active.id==='channel-group-admin'?{}:{project_directory:active.project})}];
    }else{
      assert(names.includes('send_message'));
      if(active.rejectGrant){
        const receipts=body.messages.filter(message=>message.role==='tool');
        assert(receipts.some(message=>JSON.stringify(message).includes('TASK_PROJECT_DENIED')),'Project grant was not safely rejected: '+active.id);
        operation=['send_message',{content:'SUNA_GRANT_DENIED_'+active.id,terminate:true}];
        graph.push(operation[0]);
        return chat(response,operation);
      }
      assert(!body.messages.some(message=>message.role==='tool'&&JSON.stringify(message).includes('TASK_PROJECT_DENIED')),
        'Natural-language project selection was unexpectedly denied');
      const callback=JSON.stringify(body.messages).includes(resultText(active));
      operation=['send_message',{content:callback?resultText(active):'SUNA_TASK_ACCEPTED_'+active.id,terminate:true}];
    }
    graph.push(operation[0]);return chat(response,operation);
  }catch(error){errors.push(error.message.slice(0,2500));if(!response.headersSent)response.writeHead(500);response.end('{}');}
});

async function waitFor(check,description){
  const deadline=Date.now()+45000;
  while(Date.now()<deadline&&!errors.length){
    const value=check();
    if(value)return value;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  throw new Error(description+' '+errors.join('; '));
}
async function checkService(item){
  const child=spawn(process.execPath,['server.mjs'],{cwd:item.project,env:{PATH:'/usr/bin:/bin',HOME:root},stdio:['ignore','pipe','pipe']});
  const exit=once(child,'exit');
  try{
    const [data]=await Promise.race([once(child.stdout,'data'),exit.then(([code])=>Promise.reject(new Error('Generated service exited '+code))),new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('Generated service did not start')),5000);timer.unref();})]);
    const port=Number(String(data).trim());assert(Number.isSafeInteger(port)&&port>0);
    const response=await fetch('http://127.0.0.1:'+port+'/health',{signal:AbortSignal.timeout(5000)});
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{ok:true,project:item.id});
  }finally{child.kill('SIGTERM');await exit.catch(()=>{});}
}

try{
  await new Promise((yes,no)=>server.once('error',no).listen(0,'127.0.0.1',yes));started=true;
  const port=server.address().port;
  const endpoint='http://127.0.0.1:'+port+'/v1/responses';
  const runner=createDelegatedCodexRunner({executable,jobRoot,resolveToolchain:createCodexToolchain({runtimeDir}),openTaskNetwork:openTaskLoopback,openModelSession:async scope=>{
    const item=active;assert(item);
    item.taskId=scope.taskId;item.revision=scope.revision;
    const session=await createDelegatedCodexRelay({scope,endpoint,model:'gpt-5.4',
      headers:{authorization:'Bearer '+fixtureToken},
      fetchImpl:(url,options)=>{
        assert.equal(url,endpoint);
        assert.equal(options.redirect,'error');
        return fetch(url,options);
      }});
    return {...session,async close(){
      await session.close();
      item.modelSessionClosed=true;
    }};
  },onDiagnostic(event){diagnostics.push(event);}});
  const profile=path.join(root,'runtime','dsh-home','profiles','suna');
  await mkdir(profile,{recursive:true});
  // This fixture verifies account-authorized coding under the matching
  // official DSH configuration. SUNA does not synthesize this policy.
  await writeFile(path.join(profile,'cordis.patch.yml'),JSON.stringify([
    {id:'sandbox-policy',config:{mode:'danger-full-access'}},
    {id:'approval',config:{policy:'never'}},
  ]));
  runtime=createDshRuntime({projectRoot:path.resolve(import.meta.dirname,'..'),runtimeDir:path.resolve(runtimeDir),dataDir:path.join(root,'runtime')});
  await runtime.setModelConfig({provider:'fixture',model:'fixture',baseURL:'http://127.0.0.1:'+port+'/v1',apiKey:'isolated-dsh-fixture'});
  const health=await runtime.start();
  assert(health.ok);assert(health.capabilities.includes('delegated-workspace-tools-v1'));
  const managed=JSON.parse(await readFile(path.join(profile,'suna-base.patch.json'),'utf8'));
  assert(!managed.some(row=>['permission','approval','sandbox-policy'].includes(row.id)));
  officialDsh=health.runtimeVersion;
  const native=await runtime.getNativeTools();
  await runtime.setNativeTools({targetId:native.targetId,generation:native.generation,catalogRevision:native.catalogRevision,
    expectedVersion:native.version,changes:[{id:'native:bash',enabled:true}]});
  assert.equal(await runtime.isNativeToolEnabled('native:bash'),true);
  const deliveries=[];
  const channels={
    replyLease:({conversation,character})=>({...conversation.channelTarget,conversationId:conversation.id,characterId:character.id,generation:1,selfId:'70001'}),
    canReply:()=>true, permissionStatus:()=>({ready:true,accountId:'synthetic-qq'}),
    isAdministrator:({sender})=>sender.id==='80001',
    isHostFilesystemGroupAdministrator:async({sender})=>sender.id==='80003',
    send:async request=>{deliveries.push(request);return {ok:true,messageId:'sent-'+deliveries.length,accountId:'synthetic-qq'};},
  };
  const directInputTimers={now:()=>performance.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};
  book=createBookService({runtime,dataDir:bookDir,channels,directInputTimers,toolServices:{delegatedTaskTools:createDelegatedCodexTool({runtime,run:async request=>{
    const item=active;
    assert(!item.rejectGrant);
    assert.equal(request.hostFilesystemAuthority?.mode,'administrator');
    assert.equal(request.projectRoot,item.id==='channel-group-admin'?request.workspace:item.project);
    assert.notEqual(request.workspace,item.project);
    assert.deepEqual((await readdir(item.project)).sort(),['.git','.npmrc','package.json','test.mjs']);
    item.runnerRequest={workspace:request.workspace,projectRoot:request.projectRoot};
    stamp(item,'host-runner-admitted');
    const result=await runner(request);
    stamp(item,'host-runner-settled');
    item.runnerResult=result;
    return result;
  }})}});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false},
    channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
  const direct=book.createConversation({kind:'direct',channel:'onebot',participantIds:['aiko'],replyEnabled:true,
    channelTarget:{platform:'qq',accountId:'synthetic-qq',kind:'private',targetId:'fixture-private',externalTargetId:'80002'}});
  const ownerDirect=book.createConversation({kind:'direct',channel:'onebot',participantIds:['aiko'],replyEnabled:true,
    channelTarget:{platform:'qq',accountId:'synthetic-qq',kind:'private',targetId:'fixture-owner-private',externalTargetId:'80001'}});
  const group=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,
    channelTarget:{platform:'qq',accountId:'synthetic-qq',kind:'group',targetId:'fixture-group',externalTargetId:'90001'}});
  const channelEvent=(conversation,sender,id,text)=>book.ingestChannelEvent({conversationId:conversation.id,text,messageId:id,
    sender,topLevelTextSegments:[text],...(conversation.kind==='group'?{mentionIds:['aiko']}:{}),admissionAccountId:'synthetic-qq',admissionCharacterId:'aiko',roleEligibility:{aiko:true},
    replyLeases:{aiko:channels.replyLease({conversation,character:{id:'aiko'}})}});
  await book.start();
  for(const item of cases.values()){
    active=item;graph=[];
    const strategy=item.id==='desktop-steer'?'steer':undefined;
    const inGroup=item.id==='channel-group-admin',channel=item.id==='channel-admin'||inGroup,
      target=inGroup?group:ownerDirect,conversationId=channel?target.id:'welcome';
    const text='帮我在这个工程 '+item.project+' 里写一个 HTTP 服务，跑一遍再告诉我结果。';
    let messageId;
    if(channel){
      const event=await channelEvent(target,{id:inGroup?'80003':'80001',name:'Fixture requester'},'fixture-'+item.id,text);
      messageId=event.message.id;
    }else{
      const result=await book.sendMessage({conversationId,text,...(strategy?{strategy}:{})});
      assert.equal(result.acceptance,'persisted');
      assert.equal(result.messageIds.length,1);
      messageId=result.messageIds[0];
    }
    await waitFor(()=>book.snapshot().messages.some(message=>message.conversationId===conversationId&&message.role==='assistant'&&message.status==='delivered'&&message.text===resultText(item)),'Delegated result never reached origin '+item.id);
    stamp(item,'origin-delivered');
    const originatingRun=await waitFor(()=>book.snapshot().runs.find(run=>run.triggerId===messageId&&run.status==='completed'),'Missing completed origin run');
    assert.equal(originatingRun.conversationId,conversationId);
    assert(item.runnerRequest&&item.runnerResult,'Missing real Host launch evidence');
    assert.equal(item.runnerResult.output,resultText(item));
    assert.match(item.toolchainReceipt??'',/Process exited with code 0/u);
    assert(item.toolchainReceipt.split('\n').includes(developerDir));
    assert.match(item.toolchainReceipt,/git version/u);
    assert.match(item.toolchainReceipt,/\?\? server\.mjs/u);
    assert.match(item.toolchainReceipt,/isolated fixture/u);
    assert.match(item.toolchainReceipt,/generated module listens/u);
    assert.match(item.toolchainReceipt,/✔ same-task ephemeral loopback is isolated/u);
    assert.match(item.toolchainReceipt,/FIRST_NPM_TEST_PASSED/u);
    assert.match(item.toolchainReceipt,/SUNA_TOOLCHAIN_VERIFIED/u);
    assert.equal(item.runnerResult.processExitCode,0);
    assert.deepEqual(item.runnerResult.commandExitCodes,[0,0,7,0]);
    const diagnostic=diagnostics.find(value=>value.taskId===item.taskId&&value.revision===item.revision);
    assert(diagnostic?.threadStarted&&diagnostic.turnCompleted,'Missing authenticated Codex lifecycle evidence');
    assert(item.modelSessionClosed,'The per-task model session did not close');
    assert.deepEqual(await readdir(jobRoot),[]);
    const bytes=await readFile(path.join(item.project,'server.mjs'));
    assert.equal(bytes.toString(),item.source);
    assert.equal(sha256(await readFile(path.join(item.project,'.git','index'))),item.indexHash);
    await assert.rejects(access(path.join(item.project,'.git','suna-unscoped')),{code:'ENOENT'});
    assert.equal(await readFile(outsideFile(item),'utf8'),'ACCOUNT_WRITE');
    assert.equal(await readFile(path.join(fixtureHome,'sentinel'),'utf8'),'SYNTHETIC_EXTERNAL_HOME_ONLY');
    await checkService(item);
    stamp(item,'generated-service-health-200');
    rows.push({id:item.id,strategy:channel?'channel':strategy??'ordinary',taskId:item.taskId,revision:item.revision,responses:item.responses,commandCount:item.responses-1,
      generatedBytes:bytes.length,generatedSha256:sha256(bytes),serviceHealthy:true,codexCommandVerifiedSource:true,
      gitIndexUnchanged:true,unapprovedLoopbackDenied:true,toolchainReceipt:item.toolchainReceipt,
      accountDirectoryWritable:true,accountHomeFixtureReadable:true,relayTokenAbsentFromCommandEnvironment:true,
      workspace:item.runnerRequest.workspace,stateDir:item.stateDir,result:item.runnerResult,graph:[...graph],timeline:item.timeline});
  }
  for(const key of ['taskId','workspace','stateDir'])assert.equal(new Set(rows.map(row=>row[key])).size,rows.length);
  for(const [id,project,channel] of [
    ['missing-working-directory',missingProject,false],
    ['channel-other-requester',denyProject,true],
  ]){
    active={id,project,rejectGrant:true,responses:0};
    graph=[];
    const text='请在工程 '+project+' 运行验收。';
    if(channel)await channelEvent(direct,{id:'80002',name:'Administrator'},'fixture-other-1',text);
    else await book.sendMessage({conversationId:'welcome',text});
    await waitFor(()=>book.snapshot().messages.some(message=>message.status==='delivered'&&message.text==='SUNA_GRANT_DENIED_'+id),'Missing refused-grant receipt '+id);
    assert.deepEqual(graph,['start_task','send_message']);
    assert.equal(active.responses,0);
    denied.push({id,graph:[...graph],codexEverStarted:false,typedReceipt:'TASK_PROJECT_DENIED'});
  }
  const db=new DatabaseSync(path.join(bookDir,'book.sqlite'),{readOnly:true});
  try{
    const tasks=db.prepare("SELECT payload FROM entities WHERE kind='async-role-task'").all().map(row=>JSON.parse(row.payload));
    assert.equal(tasks.length,cases.size);
    for(const task of tasks){
      assert(task.hostFilesystemAuthority);
      if(task.projectGrant)assert(cases.has(path.basename(task.projectGrant.root)));
    }
    assert.equal(tasks.filter(task=>!task.projectGrant).length,1);
  }finally{db.close();}
  assert.deepEqual(await readdir(denyProject),[]);
  assert.equal(errors.length,0,errors.join('\n'));
}catch(error){
  errors.push(String(error?.message??error).slice(0,2500));
  throw error;
}finally{
  try{
    await writeFile(reportFile,JSON.stringify({passed:rows.length===cases.size&&denied.length===2&&!errors.length,officialDsh,
      codexThreads:diagnostics.filter(event=>event.threadStarted).length,denied,rows,diagnostics,errors},null,2)+'\n',{mode:0o600});
  }finally{
    try{await book?.close();}finally{
      try{await runtime?.close();}finally{
        if(started){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
        await rm(root,{recursive:true,force:true});
      }
    }
  }
}
