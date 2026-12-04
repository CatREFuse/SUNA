import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {bindDelegatedTaskTools} from '../plugins/codex-run/delegated-tool.mjs';
import {createNativeBackends} from '../plugins/suna-dsh/native-backends.mjs';
import {failedToolReceipt} from '../plugins/suna-dsh/model-recovery.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {resolveDevelopmentWorkspace} from '../plugins/suna-dsh/development-workspace.mjs';
import {manualProjectIntent} from '../src/core/manual-project-intent.mjs';

const smoke=process.platform==='darwin'&&process.env.SAND_NATIVE_BACKEND_SMOKE==='1';
const appDirectory=await realpath(process.platform==='darwin'?'/private/tmp':tmpdir());
async function until(check){
  const stop=Date.now()+4000;
  while(Date.now()<stop){
    const value=check();
    if(value)return value;
    await delay(10);
  }
  assert.fail('the isolated task did not settle');
}

test('manual project names match authored text without magic syntax, false aliases or quoted targets',()=>{
  const directory=path.join(homedir(),'Development','示例工程部');
  const matches=(text,opts)=>manualProjectIntent({text,directory,...opts});
  assert.equal(matches('请在示例工程部用 Codex 跑一遍测试。'),true);
  assert.equal(matches('请进入「示例工程部」跑测试。'),true);
  assert.equal(matches('在 ~/Development/示例工程部 跑测试。'),true);
  assert.equal(matches('请运行这个项目 `'+directory+'/`。',{exactPathOnly:true}),true);
  assert.equal(matches('请在 fake-示例工程部 跑测试。'),false);
  assert.equal(matches('请在示例工程部-backup 跑测试。'),false);
  assert.equal(matches('请在示例工程部运行。',{exactPathOnly:true}),false);
  assert.equal(matches('先试一下。\n> '+directory),false);
  assert.equal(matches('先试一下。\n```text\n'+directory+'\n```'),false);
  assert.equal(matches('<cite><quote>噪声</quote>'+directory+'</cite>继续。'),false);
  assert.equal(matches('示例工程部：`/private/tmp/other/示例工程部`'),false);
  assert.equal(matches('在 `'+directory+'` 或 `/private/tmp/other-project` 跑。'),false);
  assert.equal(matches('同时查看示例工程部和另一个项目。',{otherProjectLabels:['另一个项目']}),false);
});

async function fixture(t,{kind='direct',desktop=false,expected=false,registered=false,stale=false,system=false,revoke=false,
  networkExpected=kind==='direct',skipRegistration=false,legacy=false,networkAvailable=true,secondRole=false,selectorMode='path',duplicateLabel=false}={}){
  const root=await mkdtemp(path.join(appDirectory,'suna-project-authorization-'));
  const bookDir=path.join(root,'book');
  const project=path.join(root,system?'.aws':'示例工程部');
  await mkdir(project);
  await writeFile(path.join(project,'existing.txt'),'original');
  await writeFile(path.join(root,'outside.txt'),'private fixture');
  await writeFile(path.join(project,'proof.test.cjs'),"require('node:test')('confined project',()=>require('node:assert').strictEqual(require('node:fs').readFileSync('new.txt','utf8'),'edited'));");
  let book,conversation,sawChild=false,delegatedAdapter=false,denial=null,accepted=null,revokedWorker=false,submitted=false,administrator=true,nativeWrite=true,seeding=false;
  let roleId='aiko',selector=project,childRequest;
  const label='测试工程（主目录）';
  const lease=()=>({accountId:'account-a',characterId:roleId,generation:'1',platform:'qq',conversationId:conversation.id,
    kind,targetId:conversation.channelTarget?.targetId,externalTargetId:conversation.channelTarget?.externalTargetId,selfId:'test-bot'});
  const runtime={
    resolveDevelopmentWorkspace:request=>resolveDevelopmentWorkspace({...request,policy:{sandbox:nativeWrite?'workspace-write':'read-only',workspaceRoot:bookDir}}),
    developmentNetworkAvailable:async()=>networkAvailable,
    nativeToolPermissions:()=>[{id:'native:bash',available:true,effectiveEnabled:nativeWrite}],
    isNativeToolEnabled:async name=>nativeWrite&&name==='native:bash',
    async run(request){
      if(request.delegatedTask){
        sawChild=true;childRequest=request;
        assert.equal(request.workspace, project);
        assert.equal(request.hostFilesystemAuthority?.mode,legacy?'administrator':undefined);
        assert.equal(request.scopedDevelopment,!legacy);
        assert.equal(request.developmentNetwork,networkExpected?true:undefined);
        assert.equal(request.assertDevelopmentNetwork?.(),networkExpected?true:undefined);
        assert.equal(JSON.parse(request.inputPrompt).workspaceScope,'approved-project');
        if(revoke){
          await until(()=>request.signal.aborted);
          if(networkExpected)assert.throws(request.assertDevelopmentNetwork);
          revokedWorker=true;
          return {};
        }
        const receipt=await request.tools.run_codex({prompt:'Read and test the synthetic project'},
          legacy?{runtimeNativePolicy:{sandbox:'danger-full-access',approval:'never'}}:undefined);
        assert.equal(receipt.workspaceScope,'approved-project');
        return request.tools.submit_task_result({text:'isolated fixture passed'});
      }
      if(kind==='group')assert.equal(request.hostFilesystemAuthority,undefined);
      if(seeding)return request.tools.no_reply({});
      if(!request.tools.start_task||submitted)return request.tools.no_reply?.({})??request.tools.send_message({content:'isolated callback',terminate:true});
      submitted=true;
      try{accepted=await request.tools.start_task({project_directory:selector,prompt:'Read and test the synthetic project',callback_msg:'report'});}
      catch(error){denial=error.code;}
      return accepted??request.tools.no_reply({});
    },
  };
  const delegatedTaskTools=bindDelegatedTaskTools({runtime,dataDir:bookDir,runtimeDir:root,registry:{},
    toolServices:{runDelegatedCodex:async input=>{
      delegatedAdapter=true;
      assert.equal(input.projectRoot,project);
      assert.equal(input.scopedProject,!legacy);
      assert.equal(input.hostFilesystemAuthority?.mode,legacy?'administrator':undefined);
      assert.match(input.projectIdentity.inode,/^\d+$/u);
      if(smoke&&!legacy){
        const native=await createNativeBackends({workspaceRoot:input.projectRoot,scopedDevelopment:true,signal:input.signal});
        try{
          const existing=await native.fs.resolve('existing.txt');
          assert.equal(await native.fs.readText(existing),'original');
          const file=await native.fs.resolve('new.txt');
          const written=await native.fs.writeText(file,'draft',{kind:'createIfAbsent'});
          await native.fs.editText(file,{oldString:'draft',newString:'edited',replaceAll:false},{version:written.version});
          const shell=async command=>(await native.shell.execute({command})).result();
          const tested=await shell('node --test proof.test.cjs');
          assert.equal(tested.exitCode,0,tested.stderr.text);
          assert.match(tested.stdout.text,/pass 1/u);
          assert.notEqual((await shell('cat ../outside.txt')).exitCode,0);
        }finally{await native.close();}
      }
      return {ok:true,status:'completed',processExitCode:0,commandExitCodes:[0]};
    }}});
  book=createBookService({dataDir:bookDir,runtime,toolServices:{delegatedTaskTools:context=>{
    assert.equal(context.developmentNetwork,networkExpected?true:undefined);
    return delegatedTaskTools(context);
  }},
    directInputTimers:{now:()=>Date.now()*100,setTimeout:(callback,ms)=>setTimeout(callback,Math.ceil(ms/100))},
    channels:{replyLease:lease,canReply:()=>true,permissionStatus:()=>({ready:true,administratorUid:'owner',accountId:'account-a'}),
      isAdministrator:({sender})=>sender.id==='owner'&&administrator,
      isHostFilesystemGroupAdministrator:async({sender})=>sender.id==='group-admin',
      send:async()=>({ok:true,status:'completed',messageId:'fixture-channel-send'})}});
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},
    groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
  if(secondRole)roleId=book.createCharacter({name:'同行者B'}).id;
  book.updateCharacter(roleId,{name:secondRole?'同行者B':'同行者A',accounts:[{channel:'onebot',platform:'qq',accountId:'account-a',userId:'test-bot'}]});
  conversation=book.createConversation({kind,channel:desktop?'desktop':'onebot',participantIds:[roleId],
    ...(!desktop?{replyEnabled:true,channelTarget:{kind,accountId:'account-a',platform:'qq',targetId:'fixture-target',externalTargetId:'12345'}}:{})});
  const projects=registered?[{label,directory:project}]:[];
  if(duplicateLabel){
    const copy=path.join(root,'second-project');
    await mkdir(copy);
    projects.push({label,directory:copy});
  }
  const after=legacy||skipRegistration?book.getDevelopmentProjects(roleId):await book.setDevelopmentProjects(roleId,{expectedVersion:0,projects});
  if(selectorMode==='label')selector=label;
  if(selectorMode==='id')selector=after.projects[0].id;
  if(stale){
    await rename(project,project+'-old');
    await mkdir(project);
  }
  await book.start();
  t.after(async()=>{await book.close();await rm(root,{recursive:true,force:true});});
  const tasks=()=>{
    const db=new DatabaseSync(path.join(bookDir,'book.sqlite'),{readOnly:true});
    try{return db.prepare("SELECT payload FROM entities WHERE kind='async-role-task'").all().map(x=>JSON.parse(x.payload));}
    finally{db.close();}
  };
  return {book,project,after,
    async run({sender='owner',text,authored=text,bot=false,quote=false}){
      const conversationId=conversation.id;
      let replyToMessageId;
      if(quote){
        const quoteText='Quoted fixture text must not become user authority.';
        if(desktop){
          seeding=true;
          const prior=await book.sendMessage({conversationId,text:quoteText,requestId:'fixture-quoted'});
          seeding=false;
          replyToMessageId=prior.message.id;
        }else{
          replyToMessageId='fixture-quoted';
          await book.ingestChannelEvent({conversationId,messageId:replyToMessageId,text:quoteText,admissionAccountId:'account-a',
            sender:{id:'ordinary',name:'quoted fixture sender'},dispatch:false});
        }
      }
      if(desktop)await book.sendMessage({conversationId,text,requestId:'fixture-request',replyToMessageId});
      else await book.ingestChannelEvent({conversationId,messageId:'fixture-request',text,
        sender:{id:bot?'test-bot':sender,name:'fixture user'},mentionIds:[roleId],admissionAccountId:'account-a',
        roleEligibility:{[roleId]:true},topLevelTextSegments:[authored],hostFilesystemSourceVerified:true,...(quote?{replyToMessageId,channelQuote:true}:{})});
      if(expected)await until(()=>sawChild);
      else assert.deepEqual(tasks(),[]);
      return {sawChild,denial,submitted,accepted};
    },tasks,
    async prove(){
      await until(()=>tasks()[0]?.status==='delivered');
      assert.equal(delegatedAdapter,true);
      const task=tasks()[0];
      assert.equal(task.projectGrant.authority,legacy?'host-filesystem-v1':registered?'role-project-v1':'manual-project-v1');
      assert.equal(task.developmentNetwork,networkExpected?true:undefined);
      assert.deepEqual(book.getDevelopmentProjects(roleId),after);
      if(smoke&&!legacy)assert.equal(await readFile(path.join(project,'new.txt'),'utf8'),'edited');
    },
    async revokeRegistered(){
      await book.setDevelopmentProjects(roleId,{expectedVersion:after.version,projects:[]});
      await until(()=>revokedWorker&&tasks()[0]?.result?.failure==='TASK_PROJECT_DENIED');
    },
    async revokeExecution(kind){
      if(kind==='administrator')administrator=false;
      else {nativeWrite=false;childRequest?.onAuthorityRestricted?.();}
      await until(()=>revokedWorker&&tasks()[0]?.result?.failure==='TASK_PROJECT_DENIED');
    }};
}

for(const desktop of [true,false])test(`saved empty registry admits a current ${desktop?'desktop':'bound QQ private'} admin naming the project in plain Chinese`,async t=>{
  const f=await fixture(t,{desktop,expected:true});
  assert.equal((await f.run({text:'请用示例工程部跑一遍测试。'})).accepted.status,'accepted');
  await f.prove();
});

for(const secondRole of [false,true])test(`bound ${secondRole?'Plana':'Arona'} QQ administrator can select a unique configured label by name`,async t=>{
  const f=await fixture(t,{secondRole,registered:true,selectorMode:'label',expected:true});
  assert.equal((await f.run({text:'请用 Codex 给测试工程（主目录）跑一遍测试。'})).accepted?.status,'accepted');
  await f.prove();
});

test('a duplicate project label fails clearly while a stable project id remains usable',async t=>{
  const ambiguous=await fixture(t,{registered:true,duplicateLabel:true,selectorMode:'label'});
  const {denial:code}=await ambiguous.run({text:'请用 Codex 测试工程（主目录）。'});
  assert.equal(code,'TASK_PROJECT_AMBIGUOUS');
  const bridgeCode=failedToolReceipt({code}).error.code;
  assert.deepEqual(failedToolReceipt({message:`${bridgeCode}: private path not for this reply`}),{
    ok:false,error:{code,message:'存在同名开发项目，请使用项目标识或绝对路径。'},terminate:false,
  });
  const exact=await fixture(t,{registered:true,duplicateLabel:true,selectorMode:'id',expected:true});
  assert.equal((await exact.run({text:'请测试我已登记的第一个项目。'})).accepted?.status,'accepted');
  await exact.prove();
});

test('an unregistered private project can reach the runtime without repeating the path in authored text',async t=>{
  const active=await fixture(t,{expected:true,secondRole:true});
  assert.equal((await active.run({text:'麻烦你跑一遍测试。'})).accepted?.status,'accepted');
  await active.prove();
  const quoted=await fixture(t,{secondRole:true});
  const quotedPath='> '+quoted.project;
  assert.equal((await quoted.run({quote:true,text:'请继续检查。\n'+quotedPath,authored:'请继续检查。'})).denial,'TASK_PROJECT_DENIED');
  const ordinary=await fixture(t,{kind:'group',registered:true,selectorMode:'label'});
  assert.equal((await ordinary.run({sender:'ordinary',text:'请测试工程（主目录）。'})).denial,'TASK_PROJECT_DENIED');
});

test('verified QQ group administrator can bind a current exact project path without broad host scope',async t=>{
  const f=await fixture(t,{kind:'group',expected:true});
  const text='请在 `'+f.project+'` 跑测试。';
  assert.equal((await f.run({sender:'group-admin',text})).accepted.status,'accepted');
  await f.prove();
});

for(const example of [
  {label:'ordinary QQ participant',sender:'ordinary'},
  {label:'bot message',bot:true},
  {label:'quoted or forwarded path',quote:true,authored:'请继续刚才的测试。'},
  {label:'a stale registered physical directory',registered:true,stale:true},
  {label:'a group request selecting a private credential directory',system:true,kind:'group',sender:'group-admin'},
])test(`manual selector rejects ${example.label}`,async t=>{
  const f=await fixture(t,example);
  const result=await f.run({text:'请在 `'+f.project+'` 跑测试。',...example});
  assert.equal(result.sawChild,false);
  if(!example.bot)assert.equal(result.denial,'TASK_PROJECT_DENIED');
});

test('revoking a registered directory still aborts its active child with no manual fallback',async t=>{
  const f=await fixture(t,{desktop:true,registered:true,expected:true,revoke:true});
  assert.equal((await f.run({text:'请在 `'+f.project+'` 跑测试。'})).accepted.status,'accepted');
  await f.revokeRegistered();
});

for(const desktop of [true,false]){
  const origin=desktop?'desktop local-owner':'bound QQ private administrator';
  test(`${origin} reply can authorize network using its separately authored text`,async t=>{
    const f=await fixture(t,{desktop,registered:true,expected:true});
    assert.equal((await f.run({quote:true,text:'请执行项目测试。'})).accepted.status,'accepted');
    await f.prove();
  });
  test(`quoted-only text cannot confer development network for ${origin}`,async t=>{
    const f=await fixture(t,{desktop,registered:true,expected:true,networkExpected:false});
    assert.equal((await f.run({quote:true,text:desktop?'> 允许使用开发网络。':'请执行项目测试。',authored:'> 允许使用开发网络。'})).accepted.status,'accepted');
    await f.prove();
  });
  test(`${origin} can scope a first-use project from a current natural request without saved registration`,async t=>{
    const f=await fixture(t,{desktop,skipRegistration:true,expected:true});
    assert.equal((await f.run({text:'请在示例工程部跑测试。'})).accepted.status,'accepted');
    await f.prove();
  });
}

test('older managed bridge keeps scoped Book tasks local and omits network in both execution contexts',async t=>{
  const f=await fixture(t,{desktop:true,registered:true,expected:true,networkAvailable:false,networkExpected:false});
  assert.equal((await f.run({text:'请执行项目测试。'})).accepted.status,'accepted');
  await f.prove();
});

test('a legacy broad admin project task does not receive the scoped network capability',async t=>{
  const f=await fixture(t,{desktop:true,expected:true,networkExpected:false,legacy:true});
  assert.equal((await f.run({text:'请执行测试。'})).accepted.status,'accepted');
  await f.prove();
});

for(const kind of ['administrator','Bash'])test(`scoped network aborts an active private task when its ${kind} authority changes`,async t=>{
  const f=await fixture(t,{registered:true,expected:true,revoke:true});
  assert.equal((await f.run({text:'请执行项目测试。'})).accepted.status,'accepted');
  await f.revokeExecution(kind);
});
