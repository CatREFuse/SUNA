import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile,realpath,access,link,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {crc32,deflateSync} from 'node:zlib';
import {unlinkSync} from 'node:fs';
import imageManifest from '../plugins/codex-image/manifest.json' with {type:'json'};
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {createBookService} from '../src/core/book-service.mjs';
import {createCodexImageService} from '../src/client/codex-image-service.mjs';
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

async function fixture(t,{kind='direct',channel='desktop',runner,edit,channelSource}={}){
  const dataDir=await realpath(await mkdtemp(path.join(tmpdir(),'suna-async-tasks-')));
  const media=createWorkbenchMedia({workspace:path.join(dataDir,'images'),mediaDir:path.join(dataDir,'attachments')});
  const image=await media.persistBytes(png);
  const deliveries=[];
  const channels={
    replyLease:({conversation,character})=>({...conversation.channelTarget,conversationId:conversation.id,characterId:character.id,generation:1,selfId:'70001'}),
    canReply:({replyLease})=>!replyLease||replyLease.generation===1,
    permissionStatus:()=>({ready:true,accountId:'test-account'}),
    send:async request=>{deliveries.push(request);return {ok:true,messageId:'sent-'+deliveries.length,accountId:'test-account'};},
    channelSource,
  };
  const runtime={run:runner};
  const toolServices={
    toolPlugins:{createBindings({runId,media,signal,characterId,conversationId,workspace,assertCurrent}){
      const definitions=imageManifest.tools.map(tool=>({...tool,permissionId:'plugin:suna-codex-image:'+tool.name}));
      const handlers=Object.fromEntries(definitions.map(({name})=>[name,async args=>{
        for(const ref of args.references??[]){
          const reference=await media.resolveReference(ref,{signal});assert.deepEqual(reference.data,png);reference.data.fill(0);
        }
        const result=await edit(args,signal,{runId,name,characterId,conversationId,workspace,media,assertCurrent});
        if(result)return result;
        return {ok:true,media:image,terminate:false};
      }]));
      return {definitions,handlers,dispose:async()=>{}};
    }},
  };
  const book=createBookService({dataDir,channels,runtime,toolServices,cancellationGraceMs:10,
    directInputTimers:{now:()=>Date.now()*100,setTimeout:(callback,delay)=>setTimeout(callback,Math.ceil(delay/100))}});
  book.setSettings({toneEnabled:false,developerMode:true,background:{enabled:false,diaryEnabled:false},
    groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
  const target={platform:'qq',accountId:'test-account',kind:kind==='group'?'group':'private',targetId:'test-target',externalTargetId:'80001'};
  const conv=book.createConversation({kind,channel,participantIds:['aiko'],...(channel==='desktop'?{}:{replyEnabled:true,channelTarget:target})});
  await book.start();
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  let serial=0;
  async function input(text,{sender='80001',withImage=false,dispatch=true,unavailableImage=false}={}){
    const requestId='request-'+(++serial),mentions=kind==='group'?['aiko']:[];
    if(channel==='desktop')return book.sendMessage({conversationId:conv.id,requestId,text,mentionIds:mentions});
    return book.ingestChannelEvent({conversationId:conv.id,text,messageId:requestId,dispatch,
      sender:{id:sender,name:'Requester'},admissionAccountId:'test-account',mentionIds:mentions,
      ...(withImage?{blocks:[{type:'image',...image,alt:'参考图'}]}:unavailableImage?{blocks:[{type:'unavailable',text:'图片无法加载',mediaType:'image'}]}:{})});
  }
  function tasks(kind='async-role-task'){
    const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});
    try{return db.prepare('SELECT payload FROM entities WHERE kind=?').all(kind).map(row=>JSON.parse(row.payload));}
    finally{db.close();}
  }
  return {input,tasks,deliveries,conv,dataDir,image,book};
}

const reply=(req,content='已受理')=>req.tools.send_message({content,terminate:true});
const isCallback=req=>Object.keys(req.tools).join()==='send_message';
function gate(){
  let release;
  const promise=new Promise(resolve=>{release=resolve;});
  return {promise,release};
}

test('direct image tool channel source uses an independently fetched lease after parent cleanup and releases its copy',async t=>{
  const done=gate();
  t.after(done.release);
  let parentCopy,taskCopy,origin,receipt,f;
  let downloadCount=0;
  const channelSource=async({ref,message,assertCurrent})=>{
    assertCurrent();
    assert.equal(message.id,origin??message.id);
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
    if(isCallback(req))return reply(req,'编辑完成');
    const message=req.messages.find(item=>item.sender?.type==='human');
    origin=message.id;
    const sources=await req.tools.suna_channel_source({messageId:origin});
    await req.tools.suna_channel_source({messageId:origin,ref:sources.sources[0].ref});
    receipt=await req.tools.suna_generate_image({async:true,callback_msg:'说明修改',prompt:'编辑',references:[{kind:'media',id:sources.sources[0].taskRef}]});
    return {status:'completed'};
  }});
  const initial=await f.input('编辑频道原图',{unavailableImage:true});
  assert.equal(receipt?.terminate,true,JSON.stringify(initial.runs));
  assert.equal(initial.runs[0].status,'completed');
  assert.equal(f.deliveries.length,0);
  await assert.rejects(access(parentCopy),{code:'ENOENT'});
  done.release();
  const task=await wait(()=>f.tasks().find(row=>row.status==='delivered'));
  await assert.rejects(access(taskCopy),{code:'ENOENT'});
  assert.equal(downloadCount,2);
  assert.equal(f.deliveries.find(row=>row.message.source?.taskId===task.id).message.replyToMessageId,origin);
});

for(const name of ['suna_generate_image','suna_selfie']){
  test(name+' accepts background generation, releases the parent and invokes the original tool',async t=>{
    const hold=gate();t.after(hold.release);
    let receipt;
    const executions=[];
    const f=await fixture(t,{kind:'group',channel:'onebot',edit:async(args,signal,scope)=>{
      executions.push({args,scope});
      if(scope.runId.startsWith('async-edit:'))await hold.promise;
    },runner:async req=>{
      if(isCallback(req)){assert.match(req.inputPrompt,/请说明画面/);return reply(req,'图片完成');}
      if(receipt){
        const tasks=JSON.parse(req.inputPrompt.match(/<state_updated>([^]*?)<\/state_updated>/)[1]).tasks;
        assert.equal(receipt.uid,receipt.taskId);
        assert.deepEqual(tasks.mine,[{uid:receipt.uid,revision:1,kind:'image_tool',status:'running',prompt:'后台'}]);
        return reply(req,'普通回复');
      }
      const tool=req.tools[name];
      assert.equal((await tool({prompt:'同步',async:false})).terminate,false);
      await assert.rejects(tool({prompt:'缺少说明',async:true}),{code:'IMAGE_ARGUMENTS_INVALID'});
      const ref=req.inputPrompt.match(/suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)/)?.[0];
      receipt=await tool({prompt:'后台',size:'1024x1536',quality:'high',async:true,callback_msg:'请说明画面',
        ...(name==='suna_selfie'?{references:[{kind:'media',id:ref}]}:{})});
      return receipt;
    }});
    const result=await f.input('生成图片',{withImage:true});
    assert.equal(receipt?.terminate,true,JSON.stringify(result.runs));
    await wait(()=>executions.length===2);
    const next=await f.input('新的问题');assert.equal(next.runs[0].status,'completed',JSON.stringify(next.runs[0]));
    const task=f.tasks()[0];
    assert.equal(task.status,'running');
    const row=f.book.snapshot().taskReceipts.find(item=>item.uid===task.id);
    assert.deepEqual([row.phase,row.triggerId,row.conversationId],['running',result.message.id,f.conv.id]);
    assert.equal(row.title,'生成图片');assert.equal(row.startedAt,task.startedAt);assert.equal(row.latestMessage,undefined);
    assert.equal(task.callback_msg,'请说明画面');
    assert.equal(task.imageTool,name);assert.ok(task.parentReleasedAt);assert.ok(task.nextRunStartedAt);
    const execution=executions[1];assert.equal(execution.scope.name,name);assert.equal(execution.scope.characterId,'aiko');
    assert.equal(execution.scope.conversationId,f.conv.id);
    assert.equal(execution.args.size,'1024x1536');assert.equal(execution.args.quality,'high');
    assert.equal(execution.args.async,undefined);assert.equal(execution.args.callback_msg,undefined);
    hold.release();
    await wait(()=>f.tasks()[0].status==='delivered');
    const delivered=f.deliveries.find(item=>item.message.source?.taskId===task.id).message;
    assert.equal(delivered.replyToMessageId,result.message.id);
    assert.deepEqual(delivered.blocks.map(block=>block.type),['text','image']);
  });
}

test('background image pins authorized workspace bytes and rejects foreign workspace access',async t=>{
  let f,receipt;
  const hold=gate();t.after(hold.release);
  f=await fixture(t,{edit:async()=>{await hold.promise;},runner:async req=>{
    if(isCallback(req))return reply(req,'完成');
    const file=path.join(f.dataDir,'workspaces','aiko','ref.png');
    await writeFile(file,png);
    receipt=await req.tools.suna_generate_image({async:true,callback_msg:'完成时回报',prompt:'编辑原图',references:[{kind:'workbench',path:'ref.png'}]});
    unlinkSync(file);
    return receipt;
  }});
  const input=await f.input('修改工作区图片');
  assert.equal(receipt?.status,'accepted',JSON.stringify(input.runs));
  const task=f.tasks()[0];assert.deepEqual(task.references,[{workbench:true,relativePath:f.image.relativePath}]);
  hold.release();await wait(()=>f.tasks()[0].status==='delivered');

  let groupReceipt,edits=0,checked=false;
  const service=createCodexImageService({imageTransport:async({referenceImages})=>{
    assert.deepEqual(referenceImages[0].bytes,png);edits++;return {bytes:Buffer.from(png)};
  }});
  const other=await fixture(t,{kind:'group',channel:'onebot',edit:async(args,signal,scope)=>{
    const result=await service.generate(args,{...scope,toolName:scope.name,signal});
    assert.deepEqual(await readFile(path.join(scope.workspace,result.media.src)),png);return result;
  },runner:async req=>{
    if(isCallback(req))return reply(req,'已发送');
    assert.match(req.developerPrompt,/<workspace_access mode="task-only">/);
    assert.equal(req.runtimeReviewInstruction,undefined);
    const workspace=path.join(other.dataDir,'workspaces','aiko');
    await writeFile(path.join(workspace,'ref.png'),png);
    const imageArgs={prompt:'编辑图片',references:[{kind:'workbench',path:'ref.png'}]};
    await req.tools.suna_generate_image(imageArgs);
    const outside=path.join(other.dataDir,'private-image.png');await writeFile(outside,png);
    await symlink(outside,path.join(workspace,'indirect.png'));await link(outside,path.join(workspace,'alias.png'));
    for(const source of ['../another-character/ref.png','/tmp/ref.png','indirect.png','alias.png']){
      await assert.rejects(req.tools.suna_generate_image({...imageArgs,references:[{kind:'workbench',path:source}]}),{code:'MEDIA_PATH_INVALID'});
    }
    groupReceipt=await req.tools.suna_generate_image({...imageArgs,async:true,callback_msg:'完成后发送'});
    checked=true;return groupReceipt;
  }});
  const group=await other.input('给图片换背景');
  assert.ok(checked,JSON.stringify(group.runs));assert.equal(groupReceipt.status,'accepted');
  await wait(()=>other.tasks()[0]?.status==='delivered');assert.equal(edits,2);
  let observed=false;
  const denied=await fixture(t,{kind:'group',channel:'onebot',edit:async()=>assert.fail('explicit deny'),runner:async req=>{
    if(req.tools.suna_generate_image)await assert.rejects(req.tools.suna_generate_image({prompt:'编辑图片'}),{code:'permission.denied'});
    observed=true;return reply(req,'当前工具已禁用');
  }});
  denied.book.setPermission({characterId:'aiko',scope:'role',tool:'image_gen',field:'group',value:'deny',expectedVersion:denied.book.getPermissions().version});
  await denied.input('编辑图片');assert.ok(observed);assert.equal(denied.tasks().length,0);
});

test('failed background selfie keeps the reason internal and delivers one role-authored failure reply',async t=>{
  const callbackInstruction='说明自拍结果 INTERNAL_SELFIE_CALLBACK';
  const authoredReply='缺少自拍参考图，这次还没有生成。';
  let receipt;
  const f=await fixture(t,{edit:async()=>({ok:false,error:{code:'SELFIE_REFERENCES_MISSING'}}),runner:async req=>{
    if(isCallback(req)){
      assert(req.inputPrompt.includes(JSON.stringify(callbackInstruction)));
      assert.match(req.inputPrompt,/"failure":"SELFIE_REFERENCES_MISSING"/);
      assert(req.inputPrompt.includes('当前角色的自拍图库为空'));
      return reply(req,authoredReply);
    }
    receipt=await req.tools.suna_selfie({async:true,callback_msg:callbackInstruction,prompt:'自拍'});
    return receipt;
  }});
  const input=await f.input('自拍');
  assert.equal(receipt?.status,'accepted');
  const task=await wait(()=>f.tasks().find(row=>row.status==='failed'&&row.deliveredAt));
  const snapshot=f.book.snapshot();
  const row=snapshot.taskReceipts.find(item=>item.uid===task.id);
  assert.deepEqual([row.phase,row.execution,row.callback,row.executionCode],['execution_failed','failed','delivered',task.result.failure]);
  assert.equal(task.result.failure,'SELFIE_REFERENCES_MISSING');
  assert.deepEqual(task.result.items,[]);
  const replies=snapshot.messages.filter(row=>row.source?.taskId===task.id);
  assert.equal(replies.length,1);
  assert.equal(replies[0].replyToMessageId,input.message.id);
  assert.deepEqual(replies[0].blocks.map(block=>block.type),['text']);
  assert.equal(replies[0].text,authoredReply);
});

test('revoking an accepted image tool allows only the failure receipt to the original conversation',async t=>{
  const entered=gate(),release=gate();t.after(release.release);
  let accepted;
  const f=await fixture(t,{edit:async()=>{entered.release();await release.promise;},runner:async req=>{
    if(isCallback(req))return reply(req,'图片权限已收回');
    accepted=await req.tools.suna_generate_image({async:true,prompt:'生成图片',callback_msg:'交付图片'});
    return accepted;
  }});
  await f.input('生成');await entered.promise;
  f.book.publishPrompt({characterId:'aiko',scope:'tool',name:'suna_generate_image',content:'生成图片',metadata:{enabled:false}});
  release.release();
  const task=await wait(()=>f.tasks().find(row=>row.status==='failed'&&row.deliveredAt));
  assert.equal(task.id,accepted.uid);
  const row=f.book.snapshot().taskReceipts.find(item=>item.uid===task.id);
  assert.deepEqual([row.phase,row.execution,row.callback,row.executionCode],['execution_failed','failed','delivered',task.result.failure]);
  assert.equal(task.result.failure,'TASK_PERMISSION_REVOKED');
  const message=f.book.snapshot().messages.find(row=>row.source?.taskId===task.id);
  assert.deepEqual(message.blocks.map(block=>block.type),['text']);
});

test('a durable group image reference is reusable for synchronous editing and a later async task',async t=>{
  let turn=0,stable,accepted,executions=0;
  const f=await fixture(t,{kind:'group',channel:'onebot',edit:async()=>{
    executions++;
  },runner:async req=>{
    if(isCallback(req))return reply(req,'已送出图片');
    turn++;
    if(turn===1){
      stable=req.inputPrompt.match(/suna-media:\/\/[a-f0-9]{64}\.png/)?.[0];
      assert.match(stable,/^suna-media:\/\/[a-f0-9]{64}\.png$/);
      return reply(req);
    }
    const image={prompt:'以已经归档的图片为参照',references:[{kind:'media',id:stable}]};
    assert.equal((await req.tools.suna_generate_image(image)).ok,true);
    accepted=await req.tools.suna_generate_image({...image,async:true,callback_msg:'报告旧图编辑结果'});
    return accepted;
  }});
  await f.input('第一轮', {withImage:true});
  await f.input('之后编辑同一张图');
  assert.equal(accepted.status,'accepted');
  const task=await wait(()=>f.tasks().find(row=>row.id===accepted.taskId&&row.status==='delivered'));
  assert.deepEqual(task.references,[{archivedImage:true,relativePath:f.image.relativePath}]);
  assert.equal(executions,2);
});
