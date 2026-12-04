import test from 'node:test';
import {createZip,readZip} from '../src/channels/archive.mjs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm,writeFile,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {crc32,deflateSync} from 'node:zlib';
import {unlinkSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {resolveDevelopmentWorkspace} from '../plugins/suna-dsh/development-workspace.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {createAsyncRoleTasks} from '../src/core/async-role-tasks.mjs';
import {projectTaskExecutionEvidence,taskVerification} from '../src/core/task-execution-evidence.mjs';
import {createComposerAttachments} from '../src/core/composer-attachments.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';

function pngChunk(kind,data){
  const name=Buffer.from(kind),length=Buffer.alloc(4),crc=Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(Buffer.concat([name,data])));
  return Buffer.concat([length,name,data,crc]);
}
const png=Buffer.concat([
  Buffer.from('89504e470d0a1a0a','hex'),
  pngChunk('IHDR',Buffer.from('00000001000000010806000000','hex')),
  pngChunk('IDAT',deflateSync(Buffer.from([0,1,0,0,255]))),
  pngChunk('IEND',Buffer.alloc(0)),
]);
const wait=async (check,debug)=>{
  for(let i=0;i<400;i++){const value=check();if(value)return value;await sleep(10);}
  assert.fail('condition did not settle '+JSON.stringify(debug?.()));
};

async function fixture(t,{kind='direct',channel='desktop',runner,send,lookupDelivery,edit,channelSource,checkTaskQuote,configureTools,directInputTimers={now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))},configureRuntime,isAdministrator,isHostFilesystemGroupAdministrator,testMode=false}={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-async-tasks-'));
  const media=createWorkbenchMedia({workspace:path.join(dataDir,'images'),mediaDir:path.join(dataDir,'attachments')});
  const image=await media.persistBytes(png);
  const calls=[],deliveries=[];
  let generation=1,book;
  const channels={
    replyLease:({conversation,character})=>({...conversation.channelTarget,conversationId:conversation.id,characterId:character.id,generation,selfId:'70001'}),
    canReply:({replyLease})=>!replyLease||replyLease.generation===generation,
    permissionStatus:()=>({ready:true,accountId:'test-account'}),
    send:async request=>{deliveries.push(request);return send?send(request):{ok:true,messageId:'sent-'+deliveries.length,accountId:'test-account'};},
    lookupDelivery,channelSource,checkTaskQuote,isAdministrator,isHostFilesystemGroupAdministrator,
  };
  const runtime={run:async request=>{calls.push(request);return runner(request);},
    resolveDevelopmentWorkspace:request=>resolveDevelopmentWorkspace({...request,policy:{sandbox:'workspace-write',workspaceRoot:dataDir}}),...configureRuntime};
  const toolServices={
    websearch:async({query})=>({results:[{url:'https://example.org/'+query,title:query}]}),
    fetchTaskImage:async url=>({bytes:Buffer.from(png),sourceUrl:url,imageUrl:url+'/image.png'}),
    ...(edit?{toolPlugins:{createBindings({runId,media,signal}){return {definitions:[{name:'suna_generate_image',permissionId:'plugin:suna-codex-image:suna_generate_image'}],handlers:{
      suna_generate_image:async args=>{assert.match(runId,/^async-(?:edit|delegate):/);const reference=await media.resolveReference(args.references[0],{signal});assert.deepEqual(reference.data,png);reference.data.fill(0);await edit(args,signal);return {ok:true,media:image};},
    },dispose:async()=>{}};}}}:{}),
  };
  const composerAttachments=await createComposerAttachments({root:path.join(dataDir,'composer'),mediaDir:path.join(dataDir,'attachments'),
    getConversation:id=>book?.getStoredConversation(id)});
  Object.assign(toolServices,configureTools);
  function open(){
    book=createBookService({dataDir,composerAttachments,channels,runtime,toolServices,directInputTimers,testMode,cancellationGraceMs:10});
    book.setSettings({toneEnabled:false,developerMode:true,background:{enabled:false,diaryEnabled:false},
      groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
    return book;
  }
  open();
  const target={platform:'qq',accountId:'test-account',kind:kind==='group'?'group':'private',targetId:'test-target',externalTargetId:'80001'};
  const conv=book.createConversation({kind,channel,participantIds:['aiko'],...(channel==='desktop'?{}:{replyEnabled:true,channelTarget:target})});
  await book.start();
  t.after(async()=>{await book.close();await composerAttachments.close();await rm(dataDir,{recursive:true,force:true});});
  let serial=0;
  async function input(text,{sender='80001',withImage=false,dispatch=true,unavailableImage=false,attachmentIds,topLevelTextSegments,hostFilesystemSourceVerified}={}){
    const requestId='request-'+(++serial),mentions=kind==='group'?['aiko']:[];
    if(channel==='desktop')return book.sendMessage({conversationId:conv.id,requestId,text,mentionIds:mentions,attachmentIds});
    return book.ingestChannelEvent({conversationId:conv.id,text,messageId:requestId,dispatch,
      sender:{id:sender,name:'Requester'},admissionAccountId:'test-account',mentionIds:mentions,topLevelTextSegments:topLevelTextSegments??[text],hostFilesystemSourceVerified,
      ...(isHostFilesystemGroupAdministrator?{roleEligibility:{aiko:true}}:{}),
      ...(withImage?{blocks:[{type:'image',...image,alt:'参考图'}]}:unavailableImage?{blocks:[{type:'unavailable',text:'图片无法加载',mediaType:'image'}]}:{})});
  }
  function tasks(kind='async-role-task'){
    const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});
    try{return db.prepare('SELECT payload FROM entities WHERE kind=?').all(kind).map(row=>JSON.parse(row.payload));}
    finally{db.close();}
  }
  return {input,tasks,calls,deliveries,conv,dataDir,image,composerAttachments,get book(){return book;},newLease(){generation++;},async reopen(beforeStart){await book.close();await beforeStart?.();open();await book.start();}};
}

const reply=(req,content='已受理')=>req.tools.send_message({content,terminate:true});
const isChild=req=>req.delegatedTask===true;
const isCallback=req=>Object.keys(req.tools).join()==='send_message';
const start=(req,prompt,callback_msg='将核实的结果交付给原请求人')=>req.tools.start_task({prompt,callback_msg});
async function collect(req,query){
  const result=await req.tools.suna_webserach({query});
  return req.tools.suna_task_collect_image({url:result.results[0].url});
}
async function search(req,query='image'){
  assert.equal(req.maxSteps,99);
  assert.equal(req.tools.start_task,undefined);
  assert.equal(req.tools.bash,undefined);
  assert.equal(req.toolDefinitions.some(tool=>tool.name==='bash'),false);
  assert.equal(req.tools.send_message,undefined);
  assert.match(req.prompt,/图像浏览工具只用于查看.*submit_task_result\.attachments/);
  const item=await collect(req,query);
  return req.tools.submit_task_result({attachments:[{ref:item.ref}]});
}
function gate(){
  let release;
  const promise=new Promise(resolve=>{release=resolve;});
  return {promise,release};
}

const inputTasks=request=>{
  const block=request.inputPrompt.match(/<state_updated>([^]*?)<\/state_updated>/);
  return block?JSON.parse(block[1]).tasks:undefined;
};

for(const [channel,kind] of [['desktop','direct'],['desktop','group'],['onebot','direct'],['onebot','group']]){
  test(`async image search releases ${channel} ${kind} and quotes the original input`,async t=>{
    const hold=gate();t.after(hold.release);
    let receipt;
    const f=await fixture(t,{channel,kind,runner:async req=>{
      if(isChild(req)){await hold.promise;return search(req);}
      if(isCallback(req))return reply(req,'找到图片');
      if(!receipt){
        receipt=await start(req,'image');
        return reply(req);
      }
      return reply(req,'快速回复');
    }});
    const source=await f.input('开始找图');
    assert.equal(receipt?.status,'accepted',JSON.stringify(source.runs));
    await wait(()=>f.calls.some(isChild));
    await f.input('新的普通问题');
    assert.equal(f.tasks()[0].status,'running');
    if(kind==='direct'){
      const ordinary=await wait(()=>f.book.snapshot().messages.find(message=>message.text==='快速回复'));
      assert.equal(ordinary.replyToMessageId,null);
    }
    hold.release();
    const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'),()=>({tasks:f.tasks(),outbox:f.tasks('outbox-task'),calls:f.calls.map(req=>[req.route,Object.keys(req.tools)]),deliveries:f.deliveries.map(x=>x.message.text)}));
    assert.equal(task.triggerId,source.message.id);
    assert.equal(task.externalTriggerId,channel==='desktop'?null:'request-1');
    assert.ok(['triggerAt','acceptedAt','startedAt','resultAt','deliveredAt'].every(key=>task[key]));
    assert.ok(['parentReleasedAt','nextRunStartedAt','resultAt','callbackStartedAt','deliveredAt'].every(key=>task[key]));
    assert.ok(task.nextRunStartedAt>=task.parentReleasedAt);
    assert.ok(task.callbackStartedAt>=task.resultAt);
    const outcome=f.book.snapshot().messages.find(message=>message.source?.taskId===receipt.taskId);
    assert.equal(outcome.replyToMessageId,source.message.id);
    assert.deepEqual(outcome.blocks.map(block=>block.type),['text','image']);
    assert.equal(outcome.blocks[0].text,'找到图片');
    assert.notEqual(f.calls.find(isChild).contextId,f.calls.find(isCallback).contextId);
  });
}

test('work card retains only explicit public progress and stops execution time when the result is ready',async t=>{
  const child=gate(),callback=gate();
  let childRequest,receipt;
  const f=await fixture(t,{runner:async req=>{
    if(isChild(req)){
      childRequest=req;
      req.onEvent({type:'stream',chunk:{type:'reasoning',text:'private thought'}});
      await req.tools.report_task_progress({message:'检查第一份材料'});
      await req.tools.report_task_progress({message:'<think>private inference</think>已核对第二份材料 token=never-show'});
      await child.promise;
      return req.tools.submit_task_result({text:'核对完成'});
    }
    if(isCallback(req)){await callback.promise;return reply(req,'结果已交付');}
    return receipt=await req.tools.start_task({title:'核对两份材料',prompt:'private instruction',callback_msg:'private callback'});
  }});
  t.after(()=>{child.release();callback.release();});
  await f.input('整理材料');
  const row=()=>f.book.snapshot().taskReceipts.find(item=>item.uid===receipt.uid);
  const running=await wait(()=>row()?.latestMessage&&row());
  assert.equal(running.phase,'running');assert.equal(running.title,'核对两份材料');
  assert.equal(running.latestMessage,'已核对第二份材料 token=[已隐藏]');
  assert.equal(running.startedAt,f.tasks()[0].startedAt);assert.equal(running.finishedAt,undefined);
  assert.doesNotMatch(JSON.stringify(running),/private|never-show|第一份/);
  child.release();
  const ready=await wait(()=>row()?.phase==='awaiting_callback'&&row());
  assert.equal(ready.latestMessage,'核对完成');assert.equal(ready.finishedAt,f.tasks()[0].resultAt);
  await assert.rejects(childRequest.tools.report_task_progress({message:'过期进度'}));
  callback.release();await wait(()=>row()?.phase==='delivered');
  assert.equal(row().finishedAt,ready.finishedAt);assert.equal(row().latestMessage,'核对完成');
  await f.reopen();assert.equal(row().latestMessage,'核对完成');
});

const nativeCoding={
  nativeToolPermissions:()=>[{id:'native:bash',available:true,effectiveEnabled:true}],
  isNativeToolEnabled:async()=>true,
};
const shortInputTimers={now:()=>performance.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};

test('ordinary desktop steer authorizes the selected directory under the runtime permissions',async t=>{
  const projectDirectory=await realpath(await mkdtemp(path.join(tmpdir(),'suna-explicit-coding-project-')));
  t.after(()=>rm(projectDirectory,{recursive:true,force:true}));
  const held=gate();t.after(held.release);
  let receipt;
  const f=await fixture(t,{configureRuntime:nativeCoding,directInputTimers:shortInputTimers,runner:async request=>{
    if(isChild(request)){await held.promise;return request.tools.submit_task_result({text:'隔离验证结果'});}
    if(isCallback(request))return reply(request,'隔离回调');
    const args={prompt:'独立编码验证',callback_msg:'说明编码结果',project_directory:projectDirectory};
    receipt=await request.tools.start_task(args);
    assert.equal((await request.tools.start_task(args)).uid,receipt.uid);
  }});
  const admitted=await f.book.sendMessage({conversationId:f.conv.id,strategy:'steer',text:'检查这个项目的构建。'});
  assert.equal(admitted.acceptance,'persisted');
  const task=await wait(()=>receipt&&f.tasks().find(row=>row.id===receipt.uid));
  assert.equal(task.projectGrant.root,projectDirectory);
  assert.deepEqual(task.projectGrant.triggerIds,[admitted.message.id]);
  assert.equal(task.projectGrant.authority,'host-filesystem-v1');
  assert.deepEqual(f.tasks('project-directory-approval'),[]);
  held.release();
});

test('a restricted runtime claim cannot grant a directory during an ordinary administrator round',async t=>{
  const projectDirectory=await realpath(await mkdtemp(path.join(tmpdir(),'suna-restricted-directory-')));
  t.after(()=>rm(projectDirectory,{recursive:true,force:true}));
  let denied=false;
  const f=await fixture(t,{configureRuntime:nativeCoding,directInputTimers:shortInputTimers,runner:async request=>{
    const args={prompt:'检查项目',callback_msg:'说明结果',project_directory:projectDirectory};
    await assert.rejects(request.tools.start_task(args,{authorityRestricted:true}),{code:'permission.denied'});
    denied=true;
    return reply(request,'这一轮无法访问项目目录');
  }});
  await f.input('检查项目目录');
  assert.equal(denied,true);
  assert.deepEqual(f.tasks(),[]);
});

test('administrator update rebinds the current directory and can choose another',async t=>{
  const projectDirectory=await realpath(await mkdtemp(path.join(tmpdir(),'suna-project-original-')));
  const alternate=await realpath(await mkdtemp(path.join(tmpdir(),'suna-project-alternate-')));
  t.after(()=>Promise.all([projectDirectory,alternate].map(dir=>rm(dir,{recursive:true,force:true}))));
  const held=gate();t.after(held.release);
  let receipt,turn=0;
  const observed=[];
  const f=await fixture(t,{configureRuntime:nativeCoding,directInputTimers:shortInputTimers,configureTools:{
    delegatedTaskTools:async context=>{
      observed.push(context.executionCwd);
      assert.equal(context.workspace,context.taskWorkspace);
      return [];
    },
  },runner:async request=>{
      if(isChild(request)){
        const {workspace,taskWorkspace,workspaceScope}=JSON.parse(request.inputPrompt);
        assert.equal(request.tools.run_codex,undefined);
        assert.equal(workspace,request.workspace);
        assert.equal(workspaceScope,workspace===taskWorkspace?'task-private':'approved-project');
        assert.equal(request.hostFilesystemAuthority.mode,'administrator');
        assert.notEqual(taskWorkspace,projectDirectory);
        assert.notEqual(taskWorkspace,alternate);
        await Promise.race([held.promise,new Promise(resolve=>request.signal.addEventListener('abort',resolve,{once:true}))]);
        return request.tools.submit_task_result({text:'隔离结果'});
      }
      if(isCallback(request))return reply(request,'隔离回调');
      if(++turn===1){receipt=await request.tools.start_task({prompt:'检查构建',callback_msg:'说明结果',project_directory:projectDirectory});return;}
      if(turn<=3){
        receipt=await request.tools.update_task({uid:receipt.uid,revision:receipt.revision,prompt:'重新检查构建',
          ...(turn===3?{project_directory:alternate}:{})});
        return;
      }
      await start(request,'私有任务');
    }});
  const original=await f.input('检查这个项目');
  await wait(()=>observed.includes(projectDirectory));
  assert.equal(f.tasks()[0].triggerId,original.message.id);
  const amended=await f.input('再检查一次');
  assert.equal(receipt.revision,2);
  assert.equal(f.tasks()[0].projectGrant.root,projectDirectory);
  assert.deepEqual(f.tasks()[0].projectGrant.triggerIds,[amended.message.id]);
  const changed=await f.input('换另一个项目检查');
  assert.equal(receipt.revision,3);
  assert.equal(f.tasks()[0].projectGrant.root,alternate);
  assert.deepEqual(f.tasks()[0].projectGrant.triggerIds,[changed.message.id]);
  await wait(()=>observed.includes(alternate));
  await f.input('另外生成一个临时示例');
  await wait(()=>f.tasks().some(task=>task.prompt==='私有任务'&&task.projectGrant===null),()=>f.tasks().map(task=>[task.prompt,task.status,task.projectGrant?.authority,task.result?.failure]));
  held.release();
});

test('Channel directory grant requires current administrator and runtime authority',async t=>{
  const projectDirectory=await realpath(await mkdtemp(path.join(tmpdir(),'suna-no-authorization-')));
  t.after(()=>rm(projectDirectory,{recursive:true,force:true}));
  let receipt,admin=false,enabled=true,revokedDuringCheck=false,checks=0,turn=0;
  const f=await fixture(t,{channel:'onebot',isAdministrator:()=>admin,directInputTimers:shortInputTimers,
    configureRuntime:{...nativeCoding,resolveDevelopmentWorkspace:request=>{
      if(request.mode==='delegated'){
        checks++;
        if(!enabled)throw Object.assign(new Error('The runtime denied this project'),{code:'TASK_PROJECT_DENIED'});
        if(revokedDuringCheck)admin=false;
      }
      return resolveDevelopmentWorkspace({...request,policy:{sandbox:'workspace-write',workspaceRoot:projectDirectory}});
    }},
    runner:async request=>{
      if(isChild(request))return request.tools.submit_task_result({text:'工作区结果'});
      if(isCallback(request))return reply(request,'隔离回调');
      const args={prompt:'生成示例',callback_msg:'说明结果'};
      if(++turn<=3){
        await assert.rejects(request.tools.start_task({...args,project_directory:projectDirectory}),{code:'TASK_PROJECT_DENIED'});
        receipt=await request.tools.start_task(args);
      }else receipt=await request.tools.start_task({...args,project_directory:projectDirectory});
    }});
  const raw='授权项目目录：'+projectDirectory;
  await f.input(raw,{topLevelTextSegments:[raw]});
  assert.equal(checks,0);
  assert.deepEqual(f.tasks('project-directory-approval'),[]);
  assert.equal(f.tasks().find(row=>row.id===receipt.uid).projectGrant,null);
  admin=true;enabled=false;
  await f.input('用当前禁用的运行权限申请目录');
  assert.equal(checks,1);
  assert.equal(f.tasks().find(row=>row.id===receipt.uid).projectGrant,null);
  enabled=true;revokedDuringCheck=true;
  await f.input('在现有项目目录生成示例');
  assert.equal(checks,2);
  assert.equal(f.tasks().find(row=>row.id===receipt.uid).projectGrant,null);
  admin=true;revokedDuringCheck=false;
  await f.input('在现有项目目录生成另一个示例');
  assert.equal(checks,3);
  assert.equal(f.tasks().find(row=>row.id===receipt.uid).projectGrant.root,projectDirectory);
});

test('a trusted native QQ administrator can authorize only the named project in their directed group round',async t=>{
  const project=await realpath(await mkdtemp(path.join(process.platform==='darwin'?'/private/tmp':tmpdir(),'suna-qq-host-filesystem-')));
  t.after(()=>rm(project,{recursive:true,force:true}));
  let foreground,child,hook,memberRole=true,turn=0;
  const f=await fixture(t,{channel:'onebot',kind:'group',configureRuntime:nativeCoding,directInputTimers:shortInputTimers,
    isAdministrator:()=>false,
    isHostFilesystemGroupAdministrator:async({sender})=>sender.id==='80001'&&memberRole,
    configureTools:{delegatedTaskTools:context=>{hook=context;return [];}},
    runner:async request=>{
      if(isChild(request)){
        child=request;
        await new Promise(resolve=>request.signal.addEventListener('abort',resolve,{once:true}));
        request.signal.throwIfAborted();
      }
      if(isCallback(request))return reply(request,'任务已结束');
      if(++turn===1){
        foreground=request.hostFilesystemAuthority;
        const prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000},images:{supported:false}},measure:()=>1,signal:request.signal});
        assert.doesNotMatch(prepared.developerPrompt,/<workspace_access mode="host-filesystem">/);
        return request.tools.start_task({prompt:'完成请求',callback_msg:'报告',project_directory:project});
      }
      assert.equal(request.hostFilesystemAuthority,undefined);
      await assert.rejects(request.tools.start_task({prompt:'完成请求',callback_msg:'报告',project_directory:project}),{code:'TASK_PROJECT_DENIED'});
      return reply(request,'没有目录权限');
    }});
  await f.input('请在 `'+project+'` 检查这项工作');
  await wait(()=>child);
  assert.equal(foreground,undefined);
  assert.equal(hook.hostFilesystemAuthority.assertCurrent(),true);
  assert.equal(hook.executionCwd,project);
  assert.equal(child.workspace,project);
  assert.equal(child.hostFilesystemAuthority,undefined);
  assert.equal(child.scopedDevelopment,true);
  assert.notEqual(JSON.parse(child.inputPrompt).taskWorkspace,project);
  assert.deepEqual(f.tasks()[0].hostFilesystemAuthority.sourceIds,[f.tasks()[0].triggerId]);
  assert.equal(f.tasks()[0].projectGrant.authority,'manual-project-v1');
  memberRole=false;
  f.book.revokeHostFilesystemGroupMember(f.conv.id,'80001');
  assert.equal(child.signal.aborted,true);
  assert.equal(hook.hostFilesystemAuthority.assertCurrent(),false);
  memberRole=true;
  await f.input('已转发的内容',{topLevelTextSegments:[],sender:'80001'});
  await f.input('匿名输入',{hostFilesystemSourceVerified:false,sender:'80001'});
  await f.input('普通群成员请求',{sender:'80002'});
  assert.equal(f.tasks().length,1);
});

test('desktop owner can delegate with no cwd and the scoped tool receives current host authority',async t=>{
  let context,called=0;
  const f=await fixture(t,{configureRuntime:nativeCoding,directInputTimers:shortInputTimers,
    configureTools:{delegatedTaskTools:value=>{context=value;return [{definition:{name:'execute_host_fixture',description:'Host fixture',parameters:{type:'object',properties:{}}},handler:async()=>{
      assert.equal(await context.hostFilesystemAuthority.revalidate(),true);called++;return {ok:true};
    },allowed:context.executionWriteAllowed}];}},
    runner:async request=>{
      if(isChild(request)){
        assert.equal(request.hostFilesystemAuthority.mode,'administrator');
        assert.equal(request.workspace,context.taskWorkspace);
        assert.equal(context.executionCwd,context.taskWorkspace);
        assert.equal((await request.tools.execute_host_fixture({})).ok,true);
        return request.tools.submit_task_result({text:'执行完毕'});
      }
      if(isCallback(request))return reply(request,'执行完毕');
      const prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000},images:{supported:false}},measure:()=>1,signal:request.signal});
      assert.match(prepared.developerPrompt,/<workspace_access mode="host-filesystem">/);
      return start(request,'在任务目录运行夹具');
    }});
  await f.input('请委派完成操作');
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  assert.equal(task.projectGrant,null);
  assert.equal(called,1);
  assert.deepEqual(task.hostFilesystemAuthority.sourceIds,[task.triggerId]);
});

test('developer test-mode desktop run does not gain host filesystem authority',async t=>{
  const f=await fixture(t,{testMode:true,configureRuntime:nativeCoding,directInputTimers:shortInputTimers,runner:async request=>{
    assert.equal(request.hostFilesystemAuthority,undefined);
    await assert.rejects(request.tools.start_task({prompt:'夹具',callback_msg:'报告',project_directory:'/'}),{code:'TASK_PROJECT_DENIED'});
    return reply(request,'本轮没有主机文件权限');
  }});
  await f.input('夹具运行');
  assert.deepEqual(f.tasks(),[]);
});

test('older runtime can continue an administrator discussion without attaching host filesystem authority',async t=>{
  let discussed=false;
  const f=await fixture(t,{configureRuntime:nativeCoding,directInputTimers:shortInputTimers,runner:async request=>{
    assert.equal(request.hostFilesystemAuthority.mode,'administrator');
    request.onHostFilesystemUnavailable();
    assert.equal(request.hostFilesystemAuthority.assertCurrent(),false);
    const prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000},images:{supported:false}},measure:()=>1,signal:request.signal});
    assert.doesNotMatch(prepared.developerPrompt,/<workspace_access mode="host-filesystem">/);
    assert.match(prepared.developerPrompt,/当前运行时没有主机文件能力/);
    await assert.rejects(request.tools.start_task({prompt:'目录任务',callback_msg:'报告',project_directory:'/'}),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
    discussed=true;
    return reply(request,'会话可用');
  }});
  await f.input('请讨论方向');
  assert.equal(discussed,true);
  assert.deepEqual(f.tasks(),[]);
});

test('QQ direct task definition advertises decoupled DSH subagent launcher under role runtime permissions',async t=>{
  const f=await fixture(t,{channel:'onebot',runner:req=>reply(req,'本轮没有可用终端')});
  await f.input('请直接用本机 Codex CLI 执行');
  const parent=f.calls[0];
  assert.match(parent.developerPrompt,/用户指定执行工具时遵照该要求/);
  const {description}=parent.toolDefinitions.find(tool=>tool.name==='start_task');
  assert.match(description,/任务私有工作区/);
  assert.match(description,/真实发言人和角色权限决定文件访问能力/);
  assert.match(description,/project_directory/);
  assert.doesNotMatch(description,/run_codex/);
  assert.match(description,/suna_task_attach_file.*submit_task_result/);
  assert.match(description,/实际执行回执/);
});

test('versioned update quotes the amendment, survives service restart and suppresses the older result',async t=>{
  const first=gate();t.after(first.release);
  let receipt,updated,early=true,oldChild;
  const f=await fixture(t,{channel:'onebot',kind:'group',runner:async req=>{
    if(isChild(req)){
      assert.match(req.developerPrompt,/<workspace_access mode="task-only">/);
      assert.ok(!req.runtimeReviewInstruction);
      if(early){oldChild??=req;await Promise.race([first.promise,new Promise(resolve=>req.signal.addEventListener('abort',resolve,{once:true}))]);}
      return req.tools.submit_task_result({text:'已执行新要求'});
    }
    if(isCallback(req))return reply(req,'更新完成');
    if(!receipt)receipt=await start(req,'先做旧版本');
    else{
      await assert.rejects(req.tools.update_task({taskId:receipt.taskId,revision:2,prompt:'错误版本'}),{code:'TASK_VERSION_CONFLICT'});
      await assert.rejects(req.tools.update_task({uid:receipt.uid,taskId:'conflict',revision:1,prompt:'别名冲突'}),{code:'TASK_ARGUMENTS_INVALID'});
      updated=await req.tools.update_task({uid:receipt.uid,revision:1,prompt:'改用新版本'});
    }
    return reply(req);
  }});
  const old=await f.input('编辑这张图',{withImage:true});
  assert.equal(receipt?.status,'accepted',JSON.stringify(old.runs));
  await wait(()=>oldChild);
  await oldChild.tools.report_task_progress({message:'旧任务进展'});
  const amend=await f.input('改口');
  await assert.rejects(oldChild.tools.report_task_progress({message:'迟到的旧任务'}));
  assert.equal(f.book.snapshot().taskReceipts.find(item=>item.uid===receipt.uid)?.latestMessage,undefined);
  assert.equal(updated?.revision,2,JSON.stringify(amend.runs));
  assert.equal(updated.uid,receipt.uid);assert.equal(updated.taskId,receipt.uid);
  f.newLease();
  await f.reopen();
  early=false;first.release();
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'),()=>({tasks:f.tasks(),outbox:f.tasks('outbox-task'),calls:f.calls.map(req=>[req.route,Object.keys(req.tools)]),deliveries:f.deliveries.map(x=>x.message.text)}));
  assert.equal(task.revision,2);
  assert.equal(task.originalTriggerId,old.message.id);
  assert.equal(task.originalExternalTriggerId,old.message.externalId);
  const results=f.deliveries.filter(item=>item.message.source?.taskId===task.id);
  assert.equal(results.length,1);
  assert.equal(results[0].message.replyToMessageId,amend.message.id);
  assert.equal(results[0].replyLease.generation,2);
});

for(const tool of ['cancel_task','end_task'])test(`a different group sender cannot use ${tool}, the original sender can`,async t=>{
  const hold=gate();t.after(hold.release);
  let receipt;
  const f=await fixture(t,{channel:'onebot',kind:'group',runner:async req=>{
    if(isChild(req)){await hold.promise;return search(req);}
    if(!receipt)receipt=await start(req,'image');
    else if(req.authority?.sender.id==='80009'){
      assert.equal(req.tools[tool],undefined);
      await assert.rejects(req.tools.get_task_receipt({uid:receipt.uid}),{code:'TASK_NOT_FOUND'});
    }
    else if(req.tools[tool])await req.tools[tool]({uid:receipt.uid,revision:receipt.revision});
    return reply(req);
  }});
  const initial=await f.input('找图');assert.equal(receipt?.status,'accepted',JSON.stringify(initial.runs));
  await f.input('冒名',{sender:'80009'});
  assert.deepEqual(inputTasks(f.calls.at(-1)),{pending:true,mine:[],others:{running:1}});
  assert.equal(f.tasks()[0].status,'running');
  await f.input('取消');
  hold.release();
  await wait(()=>f.tasks()[0].status==='cancelled');
  assert.equal(f.deliveries.filter(item=>item.message.source?.taskId).length,0);
  await f.input('还有挂起任务吗');
  assert.deepEqual(inputTasks(f.calls.at(-1)),{pending:false,mine:[],others:{}});
});


for(const channel of ['desktop','onebot'])test(`end_task closes an obsolete task and permits its replacement in ${channel}`,async t=>{
  let receipt,oldChild,ending,replacement,endingInput;
  const entered=gate(),aborted=gate();t.after(entered.release);t.after(aborted.release);
  const f=await fixture(t,{channel,runner:async req=>{
    if(isChild(req)){
      if(JSON.parse(req.inputPrompt).prompt==='旧任务'){
        oldChild=req;entered.release();
        await new Promise(resolve=>{
          if(req.signal.aborted)resolve();
          else req.signal.addEventListener('abort',resolve,{once:true});
        });
        aborted.release();
        await assert.rejects(req.tools.submit_task_result({text:'过时结果'}));
        return;
      }
      return req.tools.submit_task_result({text:'新的需求结果'});
    }
    if(isCallback(req))return reply(req,'新任务已完成');
    if(!receipt){receipt=await start(req,'旧任务');return;}
    assert.equal(typeof req.tools.end_task,'function');
    const definition=req.toolDefinitions.find(tool=>tool.name==='end_task');
    assert.equal(definition.terminate,false);
    await assert.rejects(req.tools.end_task({uid:receipt.uid,revision:receipt.revision+1}),{code:'TASK_VERSION_CONFLICT'});
    await assert.rejects(req.tools.end_task({uid:receipt.uid,taskId:'another',revision:receipt.revision}),{code:'TASK_ARGUMENTS_INVALID'});
    ending=await req.tools.end_task({uid:receipt.uid,revision:receipt.revision});
    assert.equal(ending.status,'cancelled');
    assert.equal(ending.terminate,false);
    const repeated=await req.tools.end_task({uid:receipt.uid,revision:receipt.revision});
    assert.equal(repeated.status,'cancelled');
    assert.equal(repeated.duplicate,true);
    await req.tools.send_message({content:'旧任务已结束，按新要求处理',terminate:false});
    replacement=await start(req,'新任务');
  }});
  await f.input('先做旧任务');await entered.promise;
  endingInput=await f.input('用户修改了需求');
  assert.equal(ending?.status,'cancelled');
  await aborted.promise;
  await wait(()=>f.tasks().find(row=>row.id===replacement?.uid)?.status==='delivered');
  assert(oldChild.signal.aborted);
  assert.equal(f.tasks().find(row=>row.id===receipt.uid).status,'cancelled');
  const results=f.book.snapshot().messages.filter(m=>m.source?.taskId);
  assert(results.length>0);
  assert(results.every(m=>m.source.taskId===replacement.uid));
  if(channel==='onebot')assert(f.deliveries.filter(d=>d.message.source?.taskId===replacement.uid).every(d=>d.message.replyToMessageId===endingInput.message.id));
  await f.reopen();
  assert.equal(f.tasks().find(row=>row.id===receipt.uid).status,'cancelled');
  assert.equal(f.tasks().find(row=>row.id===replacement.uid).status,'delivered');
});


test('end_task suppresses queued and ready callbacks and keeps scope and revision checks',async t=>{
  const scope={characterId:'aiko',conversationId:'local',requesterId:'owner'};
  const tasks=new Map(['queued','ready','delivered'].map(status=>[status,{id:status,scope,status,revision:1}]));
  let executed=0,delivered=0;
  const queue=createAsyncRoleTasks({read:id=>tasks.get(id),save:task=>{tasks.set(task.id,task);return task;},
    listPending:()=>[...tasks.values()].filter(task=>['queued','ready'].includes(task.status)),
    listScoped:()=>[],clock:()=> '2026-11-26T00:00:00Z',assertAllowed:()=>{},
    execute:async()=>{executed++;},deliver:async()=>{delivered++;return {status:'delivered'};},log:()=>{}});
  t.after(()=>queue.close());
  const end=(uid,options={})=>queue.submit({action:'end_task',scope,args:{uid,revision:1},prepare:()=>assert.fail('ending cannot prepare another task'),...options});
  for(const field of Object.keys(scope))
    assert.throws(()=>end('queued',{scope:{...scope,[field]:'other'}}),{code:'TASK_NOT_FOUND'});
  assert.throws(()=>end('queued',{args:{uid:'queued',revision:2}}),{code:'TASK_VERSION_CONFLICT'});
  assert.throws(()=>end('delivered'),{code:'TASK_FINISHED'});
  assert.equal(tasks.get('queued').status,'queued');
  for(const uid of ['queued','ready']){
    const receipt=end(uid);
    assert.equal(receipt.status,'cancelled');
    assert.equal(receipt.callback,'suppressed');
    assert.equal(receipt.terminate,false);
    assert.equal(end(uid).duplicate,true);
  }
  queue.start();await sleep(20);
  assert.equal(executed,0);
  assert.equal(delivered,0);
});

test('deleted group anchor falls back to the requester, uncertain attachment delivery stays single',async t=>{
  const hold=gate();t.after(hold.release);
  let receipt;
  const f=await fixture(t,{channel:'onebot',kind:'group',runner:async req=>{
    if(isChild(req)){await hold.promise;return search(req);}
    if(isCallback(req))return reply(req);
    receipt=await start(req,'image');return reply(req);
  },send:async request=>request.message.source?.taskId?{status:'unknown'}:{ok:true,messageId:'ack'}});
  const original=await f.input('找图');assert.equal(receipt?.status,'accepted',JSON.stringify(original.runs));
  f.book.deleteConversationMessage(f.conv.id,original.message.id);
  hold.release();
  await wait(()=>f.tasks()[0]?.status==='delivery-unknown');
  await f.reopen();
  const results=f.deliveries.filter(item=>item.message.source?.taskId===receipt.taskId);
  assert.equal(results.length,1);
  assert.equal(results[0].message.replyToMessageId,null);
  assert.deepEqual(results[0].message.mentionIds,['80001']);
});

test('channel source uses an independently fetched lease after parent cleanup and releases its copy',async t=>{
  const done=gate();
  t.after(done.release);
  let parentCopy,taskCopy,origin,receipt,f;
  let downloadCount=0;
  const channelSource=async({ref,message,cursor,assertCurrent})=>{
    assertCurrent();
    assert.equal(message.id,origin??message.id);
    if(!ref&&!cursor)return {messageId:message.id,sources:[],nextCursor:'r0:256'};
    if(!ref)assert.equal(cursor,'r0:256');
    if(!ref)return {messageId:message.id,sources:[{ref:'trusted-source',type:'image',name:'reference.png'}]};
    assert.equal(ref,'trusted-source');
    const copy=path.join(f.dataDir,'workspaces','aiko',`lease-${++downloadCount}.png`);
    if(downloadCount===2)await done.promise;
    await writeFile(copy,png,{flag:'wx'});
    if(downloadCount===1)parentCopy=copy;
    else taskCopy=copy;
    return {path:copy,size:png.length,sha256:f.image.sha256,dispose:()=>unlinkSync(copy)};
  };
  f=await fixture(t,{kind:'group',channel:'onebot',edit:async()=>{},channelSource,runner:async req=>{
    if(isChild(req)){
      const firstPage=await req.tools.suna_task_list_channel_sources({messageId:origin});
      const source=await req.tools.suna_task_list_channel_sources({messageId:origin,cursor:firstPage.nextCursor});
      const edited=await req.tools.suna_generate_image({prompt:'编辑',references:[{kind:'media',id:source.items[0].ref}]});
      return req.tools.submit_task_result({attachments:[{ref:edited.media.ref}]});
    }
    if(isCallback(req))return reply(req,'编辑完成');
    const message=req.messages.find(item=>item.sender?.type==='human');
    origin=message.id;
    const firstPage=await req.tools.suna_channel_source({messageId:origin});
    const sources=await req.tools.suna_channel_source({messageId:origin,cursor:firstPage.nextCursor});
    await req.tools.suna_channel_source({messageId:origin,ref:sources.sources[0].ref});
    receipt=await start(req,'编辑原频道图像');
    return {status:'completed'};
  }});
  const initial=await f.input('编辑频道原图',{unavailableImage:true});
  assert.equal(receipt?.terminate,true,JSON.stringify(initial.runs));
  assert.equal(initial.runs[0].status,'completed');
  assert.equal(f.deliveries.length,0,JSON.stringify(f.tasks()));
  await assert.rejects(access(parentCopy),{code:'ENOENT'});
  done.release();
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  await assert.rejects(access(taskCopy),{code:'ENOENT'});
  assert.equal(downloadCount,2);
  assert.equal(f.deliveries.find(row=>row.message.source?.taskId===task.id).message.replyToMessageId,origin);
});

test('separate attachments retain distinct delivery keys and reconcile an uncertain receipt without another send',async t=>{
  let receipt;
  const reads=[];
  const f=await fixture(t,{kind:'group',channel:'onebot',runner:async req=>{
    if(isChild(req)){
      const first=await collect(req,'first'),second=await collect(req,'second');
      return req.tools.submit_task_result({attachments:[{ref:first.ref},{ref:second.ref}]});
    }
    if(isCallback(req)){
      await reply(req,'找到两张');
      return reply(req,'重复交付');
    }
    receipt=await start(req,'找两张');
    return {status:'completed'};
  },send:async ({message})=>message.taskId.endsWith(':0')
    ?{status:'unknown',messageId:'confirmed-by-lookup',accountId:'test-account'}
    :{ok:true,messageId:'second-confirmed',accountId:'test-account'},
  lookupDelivery:async ({message})=>{reads.push(message.externalId);return true;}});
  await f.input('找图');
  await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  const results=f.deliveries.filter(row=>row.message.source?.taskId===receipt.taskId);
  assert.equal(results.length,2);
  assert.notEqual(results[0].message.taskId,results[1].message.taskId);
  assert.deepEqual(results.map(row=>row.message.text),['找到两张','']);
  assert.deepEqual(reads,['confirmed-by-lookup']);
  await f.reopen();
  assert.equal(f.deliveries.length,2);
});

test('restart resumes the unsent attachment after a callback is interrupted between sends',async t=>{
  let receipt,f;
  const prior=gate();
  f=await fixture(t,{kind:'group',channel:'onebot',runner:async req=>{
    if(isChild(req)){
      const first=await collect(req,'first'),second=await collect(req,'second');
      return req.tools.submit_task_result({attachments:[{ref:first.ref},{ref:second.ref}]});
    }
    if(isCallback(req)){
      try{return await reply(req,'找到两张');}
      finally{prior.release();}
    }
    receipt=await start(req,'找两张');
    return {status:'completed'};
  },send:async ({message})=>{
    const first=message.taskId.endsWith(':0');
    if(first)f.book.cancelConversation(f.conv.id);
    return {ok:true,messageId:first?'first':'second',accountId:'test-account'};
  }});
  await f.input('找图');
  await prior.promise;
  await wait(()=>f.tasks('outbox-task').find(row=>row.asyncTaskId===receipt.taskId&&row.status==='completed'));
  await f.reopen();
  await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  assert.deepEqual(f.deliveries.map(row=>row.message.text),['找到两张','']);
});

test('a platform-confirmed missing quote triggers a group mention without sending an unquoted attempt first',async t=>{
  const checked=[];
  let receipt;
  const f=await fixture(t,{kind:'group',channel:'onebot',checkTaskQuote:async ({message})=>{checked.push(message.id);return 'invalid';},runner:async req=>{
    if(isChild(req))return search(req);
    if(isCallback(req))return reply(req,'找到图片');
    receipt=await start(req,'找图');
    return {status:'completed'};
  }});
  const source=await f.input('找图');
  await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  assert.deepEqual(checked,[source.message.id]);
  assert.equal(f.deliveries.length,1);
  const delivery=f.deliveries[0];
  assert.equal(delivery.message.replyToMessageId,null);
  assert.deepEqual(delivery.message.mentionIds,['80001']);
  assert.equal(delivery.message.source.taskId,receipt.taskId);
});

test('delegated weather task reads a scoped attachment and sends separate callback instructions, result and downloadable CSV',async t=>{
  let receipt,callbackContext;
  const f=await fixture(t,{runner:async req=>{
    if(isChild(req)){
      const {inputs}=JSON.parse(req.inputPrompt);
      const input=await req.tools.suna_task_read_attachment({ref:inputs.files[0].ref});
      assert.equal(input.text,'城市\n上海\n');
      await assert.rejects(req.tools.suna_task_read_attachment({ref:'another-conversation'}),{code:'TASK_REFERENCE_INVALID'});
      const weather=await req.tools.suna_webserach({query:'weather'});
      const file=await req.tools.suna_task_create_file({name:'weather.csv',text:'城市,天气\n上海,晴\n'});
      await assert.rejects(req.tools.submit_task_result({attachments:[{ref:'fake-file'}]}),{code:'TASK_RESULT_INVALID'});
      return req.tools.submit_task_result({text:'上海晴',attachments:[{ref:file.ref}],sources:[weather.results[0].url]});
    }
    if(isCallback(req)){
      callbackContext=req.inputPrompt;
      return reply(req,'天气表已整理');
    }
    await assert.rejects(req.tools.start_task({kind:'image_search',prompt:'legacy schema'}),{code:'TASK_ARGUMENTS_INVALID'});
    receipt=await start(req,'读附件城市并整理天气表','用原角色语气简要交付');
    return {status:'completed'};
  }});
  const {attachment}=await f.composerAttachments.stage({conversationId:f.conv.id,requestId:'cities',name:'cities.csv',
    data:Buffer.from('城市\n上海\n').toString('base64')});
  const original=await f.input('整理天气',{attachmentIds:[attachment.id]});
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'),()=>f.tasks());
  assert.equal(task.callback_msg,'用原角色语气简要交付');
  assert.match(callbackContext,/"callback_msg":"用原角色语气简要交付"/);
  assert.match(callbackContext,/"result":\{"text":"上海晴"/);
  assert.doesNotMatch(callbackContext,/executionEvidence|工程步骤/);
  const sent=f.book.snapshot().messages.find(message=>message.source?.taskId===receipt.taskId);
  assert.equal(sent.replyToMessageId,original.message.id);
  assert.equal(sent.text,'天气表已整理');
  const block=sent.blocks.find(block=>block.type==='file');
  assert.equal(block.name,'weather.csv');
  const output=await f.composerAttachments.download({conversationId:f.conv.id,attachmentId:block.attachmentId});
  assert.equal(output.bytes.toString(),'城市,天气\n上海,晴\n');
});


for(const channel of ['desktop','onebot'])test(`task callbacks deliver only the role-authored text across restart in ${channel}`,async t=>{
  const originalResult='RAW_CHILD_RESULT_MARKER '.repeat(120).trim();
  const authored='我已完成核对，结论在这里。';
  let callbackContext;
  const f=await fixture(t,{channel,runner:async req=>{
    if(isChild(req)){
      const source=await req.tools.suna_webserach({query:'verified-source'});
      return req.tools.submit_task_result({text:originalResult,sources:[source.results[0].url]});
    }
    if(isCallback(req)){callbackContext=req.inputPrompt;return reply(req,authored);}
    return start(req,'核对材料并给出结论','依据结果自行组织回复');
  }});
  await f.input('分析材料');
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  assert(callbackContext.includes(originalResult));
  assert.match(callbackContext,/不要逐字转发子任务日志、原始输出或内部回调说明/);
  assert(callbackContext.includes('https://example.org/verified-source'));
  const messages=f.book.snapshot().messages.filter(row=>row.source?.taskId===task.id);
  assert.deepEqual(messages.map(row=>row.text),[authored]);
  assert.doesNotMatch(callbackContext,/原始结果、已验证附件、出处由服务端随此回复交付/);
  const callbackCount=f.calls.filter(isCallback).length;
  await f.reopen();
  assert.equal(f.tasks().find(row=>row.id===task.id).status,'delivered');
  assert.deepEqual(f.book.snapshot().messages.filter(row=>row.source?.taskId===task.id).map(row=>row.text),[authored]);
  assert.equal(f.calls.filter(isCallback).length,callbackCount);
});

for(const legacy of [false,true])test(`task receipt validation checks persisted caption with legacy=${legacy}`,async t=>{
  const originalResult='A long child result that is separate from the role reply.';
  const authored='这是角色组织的结论';
  const f=await fixture(t,{channel:'onebot',runner:async req=>{
    if(isChild(req))return req.tools.submit_task_result({text:originalResult});
    if(isCallback(req))return reply(req,authored);
    return start(req,'核对投递回执');
  }});
  await f.input('检查');
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  const beforeCallbacks=f.calls.filter(isCallback).length,beforeSends=f.deliveries.length;
  await f.reopen(()=>{
    const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));
    try{
      const stored=db.prepare("SELECT id,payload FROM entities WHERE kind='outbox-task' AND json_extract(payload,'$.asyncTaskId')=?").get(task.id);
      const row=JSON.parse(stored.payload);
      const message=JSON.parse(db.prepare('SELECT payload FROM messages WHERE id=?').get(row.published_message_ids[0]).payload);
      const text=legacy?authored+'\n'+originalResult:'changed after delivery';
      message.text=text;message.blocks=[{type:'text',text}];
      if(legacy){
        row.content=text;row.composerBlocks=[{type:'text',text}];
        db.prepare("UPDATE entities SET payload=? WHERE kind='outbox-task' AND id=?").run(JSON.stringify(row),row.id);
      }
      db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(message),message.id);
    }finally{db.close();}
  });
  assert.equal(f.tasks().find(row=>row.id===task.id).status,legacy?'delivered':'delivery-unknown');
  assert.equal(f.calls.filter(isCallback).length,beforeCallbacks);
  assert.equal(f.deliveries.length,beforeSends);
});


test('concurrent callback sends share one receipt and use the first role reply',async t=>{
  const quoting=gate(),continueQuote=gate();
  let quoteChecks=0,receipts;
  const f=await fixture(t,{channel:'onebot',checkTaskQuote:async()=>{
    quoteChecks++;
    quoting.release();
    await continueQuote.promise;
    return 'valid';
  },runner:async req=>{
    if(isChild(req))return req.tools.submit_task_result({text:'Raw result'});
    if(isCallback(req)){
      const first=reply(req,'第一次整理的结论');
      await quoting.promise;
      const second=reply(req,'重复整理的结论');
      continueQuote.release();
      receipts=await Promise.all([first,second]);
      return receipts[0];
    }
    return start(req,'核对投递内容');
  }});
  await f.input('检查');
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  assert.equal(quoteChecks,1);
  assert.deepEqual(f.deliveries.map(({message})=>message.text),['第一次整理的结论']);
  assert.deepEqual(receipts[0],receipts[1]);
  assert.equal(receipts[0].published_message_ids.length,1);
  assert.equal(f.tasks('outbox-task').find(row=>row.asyncTaskId===task.id).status,'completed');
});

const evidenceTool={name:'fixture_execution',description:'Synthetic trusted host adapter',parameters:{type:'object',additionalProperties:false}};
const executionProof=(id,steps)=>({version:1,id,backend:'fixture-agent',source:'backend-protocol',
  process:{started:true,exitCode:0},session:{id:'fixture-thread',established:true,completed:true},steps});

test('independent checks never cancel earlier failures and only a proven retry can supersede its own check',()=>{
  const original=projectTaskExecutionEvidence(executionProof('first',[
    {id:'one-suite',phase:'test',exitCode:1,tests:{passed:2,failed:1},commandId:'0123456789abcdef01234567'},
    {id:'probe',phase:'probe',exitCode:127,commandId:'/private/project/script'},
    {id:'ssh-local',phase:'remote',exitCode:0,outcome:'transport-unknown'},
  ]));
  assert.equal(original.steps[0].commandId,'0123456789abcdef01234567');
  assert.equal(original.steps[1].commandId,undefined);
  const separate=projectTaskExecutionEvidence(executionProof('second',[
    {id:'other-suite',phase:'test',exitCode:0,tests:{passed:5,failed:0}},
    {id:'build',phase:'build',exitCode:0},
  ]));
  const incomplete=projectTaskExecutionEvidence(executionProof('third',[
    {id:'later-not-run',phase:'test',outcome:'not-run',retryOf:{reportId:'first',stepId:'one-suite'}},
  ]));
  const retry=projectTaskExecutionEvidence(executionProof('fourth',[
    {id:'retry-one',phase:'test',exitCode:0,tests:{passed:3,failed:0},retryOf:{reportId:'first',stepId:'one-suite'}},
    {id:'ssh-remote',phase:'remote',exitCode:0,outcome:'completed',retryOf:{reportId:'first',stepId:'ssh-local'}},
  ]));
  const mixed=taskVerification([original,separate]);
  assert.equal(mixed.test.status,'mixed');
  assert.deepEqual(mixed.test.checks.map(check=>check.status),['failed','verified']);
  assert.equal(mixed.build.status,'command_succeeded');
  assert.equal(mixed.remote.status,'transport_unknown');
  assert.equal(taskVerification([original,separate,incomplete]).test.status,'mixed');
  const resolved=taskVerification([original,separate,retry]);
  assert.equal(resolved.test.status,'verified');
  assert.equal(resolved.test.checks[0].status,'failed');
  assert.equal(resolved.remote.status,'verified');
});

test('a trusted step receipt persists before submission, survives restart, and informs one authored QQ reply with the file',async t=>{
  const privateMarker='PRIVATE_TOOL_OUTPUT_MARKER';
  const submitted='CHILD_TRANSCRIPT_MARKER：测试构建都成功';
  const callback='PRIVATE_CALLBACK_MARKER';
  const authored='本次测试失败，构建尚未核验。附件随回复发出。';
  const phases=[{id:'probe-1',phase:'probe',exitCode:127},{id:'test-1',phase:'test',exitCode:1,tests:{passed:2,failed:1},stdout:privateMarker}];
  const observed=executionProof('run-observed',phases);
  let uid,verification,callbackContext;
  const f=await fixture(t,{channel:'onebot',directInputTimers:{now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))},
    configureTools:{delegatedTaskTools:()=>[
      {definition:evidenceTool,handler:async()=>({output:privateMarker,executionEvidence:observed}),executionEvidence:value=>value.executionEvidence},
      {definition:{...evidenceTool,name:'untrusted_payload'},handler:async()=>({executionEvidence:executionProof('forged-return',[{id:'build-1',phase:'build',exitCode:0,artifact:{sha256:'a'.repeat(64),bytes:9}}])})},
    ]},runner:async req=>{
      if(isChild(req)){
        await req.tools.fixture_execution({});
        await req.tools.fixture_execution({}); // Re-reading the same native receipt must dedupe.
        await req.tools.untrusted_payload({});
        const recorded=f.tasks('async-task-execution-evidence');
        assert.equal(recorded.length,1);
        assert.equal(recorded[0].taskId,uid);
        assert.equal(recorded[0].revision,1);
        assert.doesNotMatch(JSON.stringify(recorded),new RegExp(privateMarker));
        await assert.rejects(req.tools.submit_task_result({text:'Forged',executionEvidence:observed}),{code:'TASK_RESULT_INVALID'});
        const file=await req.tools.suna_task_create_file({name:'proof.txt',text:'verified fixture file'});
        return req.tools.submit_task_result({text:submitted,attachments:[{ref:file.ref}]});
      }
      if(isCallback(req)){
        callbackContext=req.inputPrompt;
        return reply(req,authored);
      }
      if(uid){verification=await req.tools.get_task_receipt({uid});return req.tools.no_reply({});}
      uid=(await start(req,'用工具跑测试与构建',callback)).uid;
    }});
  const source=await f.input('请执行测试与构建');
  const task=await wait(()=>f.tasks().find(row=>row.id===uid&&row.status==='delivered'));
  const [stored]=f.tasks('async-task-execution-evidence');
  assert.equal(stored.sourceMessageId,source.message.id);
  assert.deepEqual(stored.report.steps,[{id:'probe-1',phase:'probe',exitCode:127},{id:'test-1',phase:'test',exitCode:1,tests:{passed:2,failed:1}}]);
  assert.match(callbackContext,/外层进程退出 0 或会话结束只证明该运行状态/);
  assert.match(callbackContext,/"verification":\{"test":\{"status":"failed"[^}]*"exitCode":1/);
  assert.match(callbackContext,/"build":\{"status":"unverified"\}/);
  assert.doesNotMatch(callbackContext,new RegExp(privateMarker));
  assert.equal(f.deliveries.length,1);
  assert.equal(f.deliveries[0].message.text,authored);
  assert.equal(f.deliveries[0].message.replyToMessageId,source.message.id);
  assert.deepEqual(f.deliveries[0].message.blocks.map(block=>block.type),['text','file']);
  await f.reopen();
  await f.input('查询刚才的回执');
  assert.equal(verification.callback,'delivered');
  assert.equal(verification.execution,'completed');
  assert.equal(verification.executionEvidence.verification.test.status,'failed');
  assert.equal(verification.executionEvidence.verification.build.status,'unverified');
  assert.equal(f.deliveries.filter(({message})=>message.source?.taskId===uid).length,1);
  assert.equal(task.id,uid);
});

test('a revision uses only its own trusted execution steps while historical receipts remain auditable',async t=>{
  const firstRecorded=gate();
  let accepted,mode='first',callbackContext;
  const f=await fixture(t,{channel:'onebot',directInputTimers:{now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))},
    configureTools:{delegatedTaskTools:({task})=>[
      {definition:evidenceTool,handler:async()=>executionProof('same-process-id',task.revision===1?[{id:'old-test',phase:'test',exitCode:1}]:
        [{id:'new-probe',phase:'probe',exitCode:127},{id:'new-test',phase:'test',exitCode:0,tests:{passed:3,failed:0}},{id:'new-build',phase:'build',exitCode:0}]),executionEvidence:value=>value},
    ]},runner:async req=>{
      if(isChild(req)){
        await req.tools.fixture_execution({});
        if(req.runId.includes(':1:')){
          firstRecorded.release();
          if(!req.signal.aborted)await new Promise(resolve=>req.signal.addEventListener('abort',resolve,{once:true}));
          return;
        }
        return req.tools.submit_task_result({text:'本次跑了三个测试'});
      }
      if(isCallback(req)){callbackContext=req.inputPrompt;return reply(req,'三项测试通过，构建命令退出 0。');}
      if(mode==='first'){accepted=await start(req,'旧测试');return;}
      await req.tools.update_task({uid:accepted.uid,revision:1,prompt:'重新跑测试与构建'});
      return req.tools.no_reply({});
    }});
  const first=await f.input('第一次');
  await firstRecorded.promise;
  mode='revise';
  const second=await f.input('改用新测试和构建');
  await wait(()=>f.tasks().find(row=>row.revision===2&&row.status==='delivered'));
  assert.deepEqual(f.tasks('async-task-execution-evidence').map(row=>[row.revision,row.sourceMessageId]),[[1,first.message.id],[2,second.message.id]]);
  assert.match(callbackContext,/"test":\{"status":"verified"[^}]*"stepId":"new-test"/);
  assert.match(callbackContext,/"build":\{"status":"command_succeeded"[^}]*"stepId":"new-build"/);
  assert.doesNotMatch(callbackContext,/old-test/);
  assert.deepEqual(f.deliveries.filter(({message})=>message.source?.taskId===accepted.uid).map(({message})=>message.replyToMessageId),[second.message.id]);
});

test('a completed backend without a submitted result still returns a failure with the retained stage evidence',async t=>{
  let callbackContext;
  const f=await fixture(t,{channel:'onebot',directInputTimers:{now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))},
    configureTools:{delegatedTaskTools:()=>[
      {definition:evidenceTool,handler:async()=>executionProof('native-probes-only',[{id:'probe-1',phase:'probe',exitCode:127}]),executionEvidence:value=>value},
    ]},runner:async req=>{
      if(isChild(req)){await req.tools.fixture_execution({});return {status:'completed'};}
      if(isCallback(req)){callbackContext=req.inputPrompt;return reply(req,'任务没有交回结果，测试和构建未核验。');}
      return start(req,'检查测试和构建');
    }});
  const source=await f.input('请测试和构建');
  const task=await wait(()=>f.tasks().find(row=>row.status==='failed'&&row.deliveredAt));
  assert.equal(task.result.failure,'TASK_RESULT_MISSING');
  assert.equal(f.tasks('async-task-execution-evidence').length,1);
  assert.match(callbackContext,/"test":\{"status":"unverified"\},"build":\{"status":"unverified"\}/);
  assert.match(callbackContext,/"failure":"TASK_RESULT_MISSING"/);
  assert.deepEqual(f.deliveries.map(({message})=>message.replyToMessageId),[source.message.id]);
});

for(const scenario of ['optional details','failed test','unrun remote','missing artifact','explicit separate exits']){
  test(`delegated acceptance keeps the user scope with ${scenario}`,async t=>{
    const request='请分别运行完整测试和构建，再用已批准的 SSH 查询 current 和 releases。报告测试总数、构建产物、实际退出码和远端摘要。'+
      (scenario==='explicit separate exits'?'两项远端查询须各自执行并分别提供退出码。':'');
    const delegated='额外要求：提供逐文件测试统计，并分别给出两个 SSH 子查询的独立退出码。';
    const steps=[
      {id:'test',phase:'test',exitCode:scenario==='failed test'?1:0,tests:{passed:1504,failed:scenario==='failed test'?1:0,skipped:0}},
      {id:'build',phase:'build',exitCode:0},
      ...(scenario==='unrun remote'?[]:[{id:'ssh-0',phase:'remote',exitCode:0,outcome:'completed'}]),
    ];
    const successful=scenario==='optional details';
    const roleReply=successful?'1504 项通过，构建退出 0 并生成入口文件。两项只读查询均有结果，联合退出 0。':'原请求仍有必需步骤失败或未核验。';
    const f=await fixture(t,{channel:'onebot',directInputTimers:{now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))},
      configureTools:{delegatedTaskTools:()=>[
        {definition:evidenceTool,handler:async()=>({executionEvidence:executionProof('run',steps),
          ...(scenario==='missing artifact'?{}:{artifactReadback:{bytes:1359}}),
          ...(scenario==='unrun remote'?{}:{remote:{current:'release-fixture',releases:['release-fixture'],jointExitCode:0}})}),
        executionEvidence:result=>result.executionEvidence},
      ]},runner:async req=>{
        if(isChild(req)){
          const input=JSON.parse(req.inputPrompt);
          assert.equal(input.original_request,request);
          assert.equal(input.prompt,delegated);
          assert.match(req.prompt,/细分探测或呈现粒度不自动成为验收门槛/);
          const submit=req.toolDefinitions.find(tool=>tool.name==='submit_task_result');
          assert.match(submit.description,/必需步骤或产物失败、缺失或未核验时，只填 failure/);
          assert.match(submit.description,/只有总计或已获准联合命令的实际退出码/);
          const observed=await req.tools.fixture_execution({});
          const test=observed.executionEvidence.steps.find(step=>step.phase==='test');
          return test.exitCode!==0||!observed.remote||!observed.artifactReadback||input.original_request.includes('须各自执行')?
            req.tools.submit_task_result({failure:'必需验证失败或缺失'}):
            req.tools.submit_task_result({text:'真实测试总数、构建入口和两项联合查询已取得，明细仅有总数和联合退出码。'});
        }
        if(isCallback(req)){
          assert.match(req.inputPrompt,/"original_request":/);
          assert.match(req.inputPrompt,/额外探测和统计细分不替原用户新增验收门槛/);
          assert.doesNotMatch(req.inputPrompt,/FORWARDED_PRIVATE_MARKER/);
          return reply(req,roleReply);
        }
        assert.match(req.toolDefinitions.find(tool=>tool.name==='start_task').description,/更细的报告粒度须注明可选/);
        return start(req,delegated);
      }});
    const source=await f.input(request+' [转发消息 FORWARDED_PRIVATE_MARKER]',{topLevelTextSegments:[request],hostFilesystemSourceVerified:true});
    const task=await wait(()=>f.tasks().find(row=>row.deliveredAt));
    assert.equal(task.status,successful?'delivered':'failed');
    assert.equal(task.result.failure,successful?undefined:'TASK_DELEGATE_REPORTED_FAILURE');
    assert.deepEqual(f.deliveries.map(({message})=>[message.text,message.replyToMessageId]),[[roleReply,source.message.id]]);
  });
}

for(const legacy of [false,true])test(`restart uses the correct caption for an unsent accepted outbox with legacy=${legacy}`,async t=>{
  const raw='RAW_CHILD_RESULT_MARKER',authored='这是本次整理的结论';
  let caption='初次整理的结论';
  const f=await fixture(t,{channel:'onebot',runner:async req=>{
    if(isChild(req))return req.tools.submit_task_result({text:raw});
    if(isCallback(req))return reply(req,caption);
    return start(req,'核对投递内容');
  }});
  await f.input('检查');
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  const outbox=f.tasks('outbox-task').find(row=>row.asyncTaskId===task.id);
  caption=authored;
  const queuedText=legacy?`旧回调正文\n${raw}\n内部说明`:outbox.content;
  await f.reopen(()=>{
    const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));
    try{
      const row={...outbox,status:'accepted',published_message_ids:[],content:queuedText,composerBlocks:[{type:'text',text:queuedText}]};
      if(legacy)delete row.asyncTaskCaptionVersion;
      db.prepare('DELETE FROM messages WHERE id=?').run(outbox.published_message_ids[0]);
      db.prepare("UPDATE entities SET payload=? WHERE kind='outbox-task' AND id=?").run(JSON.stringify(row),outbox.id);
      db.prepare("UPDATE entities SET payload=? WHERE kind='async-role-task' AND id=?").run(JSON.stringify({...task,status:'ready',deliveredAt:null}),task.id);
    }finally{db.close();}
  });
  await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  const retried=f.deliveries.slice(1);
  assert.deepEqual(retried.map(({message})=>[message.taskId,message.text]),[[outbox.id,legacy?authored:queuedText]]);
  assert.equal(f.tasks('outbox-task').find(row=>row.id===outbox.id).asyncTaskCaptionVersion,1);
});

for(const kind of ['file','image'])test(`task delivery still rejects a changed ${kind} attachment`,async t=>{
  const f=await fixture(t,{channel:'onebot',runner:async req=>{
    if(isChild(req)){
      const file=await req.tools.suna_task_create_file({name:'result.csv',text:'verified result'});
      const image=await collect(req,'source');
      return req.tools.submit_task_result({text:'Internal detailed result',attachments:[{ref:file.ref},{ref:image.ref}]});
    }
    if(isCallback(req))return reply(req,'文件和图片随回复附上');
    return start(req,'交付文件和图片');
  }});
  await f.input('取得结果');
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  const beforeSends=f.deliveries.length,beforeCallbacks=f.calls.filter(isCallback).length;
  assert.equal(beforeSends,2);
  await f.reopen(()=>{
    const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));
    try{
      const rows=db.prepare("SELECT id,payload FROM messages WHERE json_extract(payload,'$.source.taskId')=?").all(task.id);
      const stored=rows.find(row=>JSON.parse(row.payload).blocks.some(block=>block.type===kind));
      assert(stored);
      const message=JSON.parse(stored.payload);
      message.blocks=message.blocks.map(block=>block.type===kind?{...block,sha256:'0'.repeat(64)}:block);
      db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(message),message.id);
    }finally{db.close();}
  });
  assert.equal(f.tasks().find(row=>row.id===task.id).status,'delivery-unknown');
  assert.equal(f.deliveries.length,beforeSends);
  assert.equal(f.calls.filter(isCallback).length,beforeCallbacks);
});

test('failed child reports failure through the parent callback and carries no fabricated attachment',async t=>{
  let callbackContext;
  const f=await fixture(t,{runner:async req=>{
    if(isChild(req))return req.tools.submit_task_result({failure:'来源站点返回 503'});
    if(isCallback(req)){callbackContext=req.inputPrompt;return reply(req,'这次没有取得数据');}
    await start(req,'查资料','说明资料核验结果');
    return {status:'completed'};
  }});
  await f.input('研究资料');
  const task=await wait(()=>f.tasks().find(row=>row.status==='failed'));
  assert.ok(task.deliveredAt);
  assert.equal(task.result.failure,'TASK_DELEGATE_REPORTED_FAILURE');
  assert.deepEqual(task.result.items,[]);
  assert.match(callbackContext,/"callback_msg":"说明资料核验结果"/);
  assert.match(callbackContext,/"failureDetail":"来源站点返回 503"/);
  const sent=f.book.snapshot().messages.find(message=>message.source?.taskId===task.id);
  assert.equal(sent.text,'这次没有取得数据');
});

test('failed channel delivery of an execution failure stays queryable after restart without sending again',async t=>{
  let submitted,queried;
  const f=await fixture(t,{kind:'group',channel:'onebot',runner:async req=>{
    if(isChild(req))throw Object.assign(new Error('provider-private-internal-detail'),{code:'TASK_PROVIDER_FAILED'});
    if(isCallback(req))return reply(req,'任务失败');
    if(!submitted){submitted=await start(req,'读取资料');return submitted;}
    const [receipt]=inputTasks(req).receipts;
    assert.equal(receipt.uid,submitted.uid);
    queried=await req.tools.get_task_receipt({uid:receipt.uid});
    return reply(req,'已查询');
  },send:async({message})=>message.source?.taskId?{ok:false,error:'failed'}:{ok:true,messageId:'accepted'}});
  await f.input('委派');
  await wait(()=>f.tasks()[0]?.status==='failed');
  await f.reopen();await f.input('查回执');
  assert.deepEqual(queried,{uid:submitted.uid,taskId:submitted.uid,revision:1,status:'failed',execution:'failed',
    callback:'failed',executionCode:'TASK_PROVIDER_FAILED',errorCode:'DELIVERY_FAILED'});
  const deliveries=f.deliveries.filter(request=>request.message.source?.taskId===submitted.uid);
  assert.equal(deliveries.length,1);
  assert(!deliveries[0].message.text.includes('provider-private'));
});

test('restart closes an interrupted image dispatch with one failure callback and no repeated generation',async t=>{
  let submitted;
  const f=await fixture(t,{runner:async req=>{
    if(isChild(req)){
      if(!req.signal.aborted)await new Promise(resolve=>req.signal.addEventListener('abort',resolve,{once:true}));
      return;
    }
    if(isCallback(req))return reply(req,'图片状态无法确认');
    submitted=await start(req,'生成图片');return submitted;
  }});
  await f.input('生成');await wait(()=>f.calls.some(isChild));
  await f.reopen(()=>{
    const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));
    try{db.prepare("UPDATE entities SET payload=json_set(payload,'$.kind','image_tool','$.imageTool','suna_selfie','$.references',json_array(),'$.imageDispatchStartedAt',?) WHERE kind='async-role-task' AND id=?")
      .run(new Date().toISOString(),submitted.uid);}finally{db.close();}
  });
  const task=await wait(()=>f.tasks()[0]?.status==='failed'&&f.tasks()[0]);
  assert.ok(task.deliveredAt);
  assert.equal(task.result.failure,'TASK_IMAGE_EXECUTION_UNCONFIRMED');
  assert.equal(f.calls.filter(isCallback).length,1);
  assert.deepEqual(task.result.items,[]);
});

test('four callback runs without send_message leave one terminal receipt across restarts',async t=>{
  let submitted;
  const f=await fixture(t,{runner:async req=>{
    if(isChild(req))return req.tools.submit_task_result({text:'已经执行'});
    if(isCallback(req))return {};
    submitted=await start(req,'处理任务');return submitted;
  }});
  await f.input('处理');
  for(let attempt=1;attempt<4;attempt++){
    await wait(()=>f.tasks()[0]?.callbackAttempt===attempt&&f.tasks()[0]?.waitReason);
    await f.reopen();
  }
  const task=await wait(()=>f.tasks().find(row=>row.status==='failed'));
  assert.equal(task.id,submitted.uid);
  assert.equal(task.errorCode,'NO_VISIBLE_OUTPUT');
  await f.reopen();
  assert.equal(f.calls.filter(isCallback).length,4);
  assert.equal(f.calls.filter(isChild).length,1);
  assert.deepEqual(f.tasks('outbox-task'),[]);
});

test('persisted waits remain queryable without a wall clock cutoff for resources or reply binding',async t=>{
  const scope={characterId:'aiko',conversationId:'local',requesterId:'owner'};
  const tasks=new Map(['resource','binding'].map(id=>[id,{id,scope,kind:'delegated',status:'running',
    revision:1,waitSince:'2026-01-01T00:00:00Z'}]));
  const unavailable=()=>{throw Object.assign(new Error('等待资源'),{code:'TASK_WAIT'});};
  const delivered=[];
  const queue=createAsyncRoleTasks({read:id=>tasks.get(id),save:task=>{tasks.set(task.id,task);return task;},
    listPending:()=>[...tasks.values()].filter(task=>['running','ready'].includes(task.status)),
    clock:()=> '2026-01-02T00:00:01Z',assertAllowed:task=>task.id==='binding'?unavailable():{},
    execute:unavailable,deliver:async task=>{delivered.push(task.id);return {status:'delivered'};},log:()=>{}});
  t.after(()=>queue.close());queue.start();
  await wait(()=>tasks.get('resource').waitReason&&tasks.get('binding').waitReason);
  for(const uid of tasks.keys()){
    const receipt=queue.submit({action:'get_task_receipt',scope,args:{uid}});
    assert.equal(receipt.status,'running');
    assert.equal(receipt.waitingFor,'等待资源');
    assert.equal(tasks.get(uid).waitSince,'2026-01-01T00:00:00Z');
  }
  assert.deepEqual(delivered,[]);
});

test('reopening persisted v1 image search tasks keeps the legacy executor and callback result format readable',async t=>{
  let receipt;
  const f=await fixture(t,{runner:async req=>{
    if(isChild(req)){
      if(!req.signal.aborted)await new Promise(resolve=>req.signal.addEventListener('abort',resolve,{once:true}));
      return;
    }
    if(req.contextId.startsWith('async-search:')){
      assert.equal(req.maxSteps,99);
      const urls=await req.tools.find_image_sources({query:'legacy'});
      const image=await req.tools.collect_image({candidate:urls.candidates[0].candidate});
      return req.tools.finish_image_search({images:[image.image]});
    }
    if(isCallback(req))return reply(req,'旧任务已完成');
    receipt=await start(req,'旧任务');
    return {status:'completed'};
  }});
  const original=await f.input('旧任务');
  await wait(()=>f.calls.some(isChild));
  await f.reopen(()=>{
    const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));
    try{
      const row=db.prepare("SELECT payload FROM entities WHERE kind='async-role-task' AND id=?").get(receipt.taskId);
      const {callback_msg,inputMessageIds,...task}=JSON.parse(row.payload);
      db.prepare("UPDATE entities SET payload=? WHERE kind='async-role-task' AND id=?")
        .run(JSON.stringify({...task,kind:'image_search',references:[]}),receipt.taskId);
    }finally{db.close();}
  });
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  assert.equal(task.kind,'image_search');
  assert.equal(task.id,receipt.taskId);
  assert.equal(f.book.snapshot().messages.find(row=>row.source?.taskId===receipt.taskId).replyToMessageId,original.message.id);
});

test('ordinary state admission tracks committed task snapshots across restart, revision, callbacks and legacy sessions',async t=>{
  const hold=gate(),watch=gate(),entered=gate();
  t.after(()=>{hold.release();watch.release();});
  let receipt,mode='start';
  const seen=[];
  const f=await fixture(t,{kind:'group',runner:async req=>{
    if(isChild(req)){
      await Promise.race([hold.promise,new Promise(resolve=>req.signal.addEventListener('abort',resolve,{once:true}))]);
      req.signal.throwIfAborted();
      return req.tools.submit_task_result({text:'结果'});
    }
    const prepared=await req.prepareInput({limits:{text:{maxInputTokens:100000},images:{supported:false}},measure:()=>1,signal:req.signal});
    req.onEvent({type:'input-admitted',contextId:req.contextId,inputDigest:createHash('sha256').update(prepared.inputPrompt).digest('hex'),sessionId:'fixture',messageId:req.runId});
    if(isCallback(req))return reply(req,'交付结果');
    seen.push(inputTasks(prepared));
    if(mode==='start'){mode='read';receipt=await start(req,'初次需求');}
    if(mode==='update'){mode='read';await req.tools.update_task({uid:receipt.uid,revision:1,prompt:'最新需求'});}
    if(mode==='watch'){mode='read';entered.release();await watch.promise;}
    return reply(req,'收到');
  }});
  const ask=async text=>{const response=await f.input(text);assert.equal(response.runs[0].status,'completed',JSON.stringify(response.runs[0]));return seen.at(-1);};
  const empty={pending:false,mine:[],others:{}};
  assert.deepEqual(await ask('开始'),empty);
  assert.equal(receipt.uid,receipt.taskId);
  await wait(()=>f.tasks()[0]?.status==='running');
  const current=(revision,prompt,status='running')=>({pending:true,mine:[{uid:receipt.uid,revision,kind:'delegated',status,prompt}],others:{}});
  assert.deepEqual(await ask('进展'),current(1,'初次需求'));
  assert.equal(await ask('再看'),undefined);
  // Simulate an older persisted context whose fingerprint knew only emotion and environment.
  await f.reopen(()=>{const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));
    try{db.prepare("UPDATE entities SET payload=json_set(payload,'$.stateFingerprint','legacy') WHERE kind='context'").run();}finally{db.close();}});
  await wait(()=>f.tasks()[0]?.status==='running');
  mode='update';assert.deepEqual(await ask('改口'),current(1,'初次需求'));
  await wait(()=>f.tasks()[0]?.status==='running'&&f.tasks()[0].revision===2);
  assert.deepEqual(await ask('改口以后的进展'),current(2,'最新需求'));
  const other=f.book.createConversation({kind:'group',channel:'desktop',participantIds:['aiko']});
  await f.book.sendMessage({conversationId:other.id,text:'同角色另一会话',mentionIds:['aiko']});
  assert.deepEqual(seen.at(-1),empty);
  mode='watch';const watching=ask('排队中');await entered.promise;
  const queued=f.input('在回调之前查看');
  await wait(()=>f.book.snapshot().messages.some(message=>message.text==='在回调之前查看'));
  hold.release();await wait(()=>f.tasks()[0]?.status==='ready');
  watch.release();await watching;await queued;
  await wait(()=>f.tasks()[0]?.status==='delivered');
  assert(seen.some(state=>state?.mine[0]?.status==='awaiting_callback'));
  assert.deepEqual(await ask('回调交付后'),empty);
  assert.equal(await ask('再看一次'),undefined);
});

test('a declared file obligation survives handoff and a spoken callback cannot satisfy it',async t=>{
  let uid;
  const f=await fixture(t,{runner:async req=>{
    if(isChild(req)){
      assert.deepEqual(JSON.parse(req.inputPrompt).inputs.required_outputs,{files:1,images:0});
      await assert.rejects(req.tools.submit_task_result({text:'稍后提供'}),{code:'TASK_RESULT_INVALID'});
      return {text:'稍后完成'};
    }
    if(isCallback(req))return reply(req,'没有取得要求的文件，任务未完成');
    for(const name of ['start_task','send_message'])
      assert.ok(req.toolDefinitions.find(tool=>tool.name===name).parameters.properties.required_outputs);
    await req.tools.send_message({content:'我会发一份文件',terminate:false,required_outputs:{files:1}});
    await assert.rejects(req.tools.send_message({content:'已经准备好了',terminate:true}),{code:'TASK_OUTPUT_MISSING'});
    uid=(await start(req,'交付一份文件')).uid;
  }});
  await f.input('给我文件');
  const task=await wait(()=>f.tasks().find(row=>row.id===uid&&row.status==='failed'));
  assert.equal(task.result.failure,'TASK_RESULT_MISSING');
  assert.ok(task.deliveredAt);
  const callback=f.book.snapshot().messages.filter(row=>row.source?.taskId===uid);
  assert.equal(callback.length,1);
  assert.equal(callback[0].text,'没有取得要求的文件，任务未完成');
  assert.equal(callback[0].blocks.filter(block=>block.type==='file').length,0);
  await f.reopen();
  assert.equal(f.book.snapshot().messages.filter(row=>row.source?.taskId===uid).length,1);
});

test('lookup recovers each accepted attachment across restart without more callback messages',async t=>{
  let verified=false,receipt,reads=[];
  const f=await fixture(t,{channel:'onebot',runner:async req=>{
    if(isChild(req)){
      const files=[];
      for(const name of ['a.csv','b.csv'])files.push(await req.tools.suna_task_create_file({name,text:name}));
      return req.tools.submit_task_result({attachments:files.map(({ref})=>({ref}))});
    }
    if(isCallback(req))return reply(req,'交付附件');
    receipt=await req.tools.start_task({prompt:'制作表格',callback_msg:'交付',required_outputs:{files:2}});
  },send:async({message})=>({status:'accepted',messageId:message.attachments[0].name,accountId:'test-account'}),
  lookupDelivery:async({message})=>{reads.push(message.externalId);return verified||message.externalId==='a.csv';}});
  await f.input('表格');
  await wait(()=>f.tasks()[0]?.status==='delivery-unknown');
  assert.deepEqual(reads,['a.csv','b.csv']);
  assert.equal(f.deliveries.length,2);
  verified=true;
  await f.reopen();
  assert.equal(f.tasks()[0].status,'delivered');
  assert.deepEqual(reads,['a.csv','b.csv','b.csv']);
  assert.equal(f.deliveries.filter(row=>row.message.source.taskId===receipt.uid).length,2);
});

test('ordinary final acceptance reconciles by external ID after restart and preserves the original send count',async t=>{
  let lookup=false,reads=0;
  const f=await fixture(t,{channel:'onebot',runner:async req=>{
    await req.tools.send_message({content:'正在处理',terminate:false});
    return reply(req,'最终正文');
  },send:async({message})=>({ok:true,status:message.text==='最终正文'?'accepted':'completed',messageId:message.text,accountId:'test-account'}),
  lookupDelivery:async()=>{reads++;return lookup;}});
  const first=await f.input('任务');
  assert.equal(first.runs[0].code,'DELIVERY_UNCERTAIN');
  assert.equal(f.deliveries.length,2);
  lookup=true;await f.reopen();
  assert.equal(f.book.getStoredConversation(f.conv.id).runOutcomes.aiko.status,'completed');
  assert.equal(f.tasks('outbox-task').filter(row=>row.status==='completed').length,2);
  assert.equal(f.deliveries.length,2);
  assert.equal(reads,2);
});

test('collection task delivers a 22068262-byte ZIP with three workspace originals and its source file',async t=>{
  const hashes=[];
  const entries=new Map([['data.bin',Buffer.alloc(22068262-114)]]);
  const archiveBytes=createZip(entries);assert.equal(archiveBytes.length,22068262);
  const f=await fixture(t,{runner:async req=>{
    if(isCallback(req))return reply(req,'交付图片和来源');
    if(!isChild(req))return req.tools.start_task({prompt:'整理三份图片原件与出处',callback_msg:'交付',
      required_outputs:{files:1,images:3}});
    const attach=name=>req.tools.suna_task_attach_file({name});
    await writeFile(path.join(req.workspace,'collection.zip'),archiveBytes);
    const archive=await attach('collection.zip');
    await writeFile(path.join(req.workspace,'sources.md'),'# Sources');
    const source=await attach('sources.md');
    await assert.rejects(req.tools.submit_task_result({attachments:[{ref:source.ref}]}),{code:'TASK_RESULT_INVALID'});
    const attachments=[{ref:source.ref},{ref:archive.ref}];
    for(const size of [6194631,4245357,1612068]){
      const bytes=Buffer.concat([png.subarray(0,-12),pngChunk('sUNa',Buffer.alloc(size-png.length-12)),png.subarray(-12)]);
      const name=`sample-${size}.png`;await writeFile(path.join(req.workspace,name),bytes);
      hashes.push(createHash('sha256').update(bytes).digest('hex'));
      const image=await attach(name);assert.equal(image.width,1);
      attachments.push({ref:image.ref});
    }
    return req.tools.submit_task_result({attachments});
  }});
  await f.input('整理三张图片及出处');
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'),()=>f.tasks().map(t=>t.status));
  assert.deepEqual(task.result.items.filter(item=>item.image).map(item=>item.image.sha256),hashes);
  assert.equal(task.result.items.filter(item=>item.file).length,2);
  const zip=task.result.items.find(item=>item.file?.name==='collection.zip').file;
  assert.equal(zip.size,22068262);
  const got=await f.composerAttachments.download({conversationId:f.conv.id,attachmentId:zip.id});
  assert.deepEqual(readZip(got.bytes,{maxBytes:got.bytes.length}).get('data.bin'),entries.get('data.bin'));
  assert.equal(zip.sha256,createHash('sha256').update(archiveBytes).digest('hex'));
  const delivered=f.book.snapshot().messages.filter(m=>m.source?.taskId===task.id&&m.status==='delivered');
  assert.equal(delivered.flatMap(m=>m.blocks??[]).filter(b=>b.type==='image').length,3);
  assert.equal(delivered.flatMap(m=>m.blocks??[]).filter(b=>b.type==='file').length,2);
});
