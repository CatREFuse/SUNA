import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const runtimeDir=process.env.SUNA_TEST_SELECTED_RUNTIME;
const app=path.resolve(import.meta.dirname,'..');
function reportRows(db,query){return db.prepare(query).all().map(({payload})=>JSON.parse(payload));}
async function until(check){for(let i=0;i<300;i++){const value=check();if(value)return value;await delay(25);}assert.fail('isolated condition did not settle');}

test('real Book to official DSH moves project admission and same private retry without registration', {skip:!runtimeDir},async t=>{
  const root=await mkdtemp('/private/tmp/suna-runtime-workspace-integration-');
  const project=path.join(root,'project with spaces'),requested=project+'/.',bookData=path.join(root,'book');
  await mkdir(project);
  const runtime=createDshRuntime({projectRoot:app,dataDir:path.join(root,'runtime'),runtimeDir});
  let book,conversation,phase='initial',registeredId;
  t.after(async()=>{await book?.close();await runtime.close();await rm(root,{recursive:true,force:true});});
  const counts={initial:0,followup:0,denied:0,registered:0,registeredFollowup:0,child:0,callback:0},signals=[];
  let checkedRefusal=false;
  const gateway=http.createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const data=JSON.parse(Buffer.concat(chunks));
    const names=data.tools?.map(tool=>tool.function.name)??[];
    const last=JSON.stringify(data.messages.findLast(message=>message.role==='tool')?.content??'');
    let name,args;
    try{
      if(names.includes('submit_task_result')){
        if(last.includes('RUNTIME_TASK_EXECUTED')){
          name='submit_task_result';args={text:'project finished'};
        }else{
          counts.child++;name='bash';
          args={description:'Verify the runtime project directory',command:`test "$(pwd -P)" = ${JSON.stringify(project)} && printf 'runtime-child-%s' ${counts.child} > run-${counts.child}.txt && printf RUNTIME_TASK_EXECUTED`};
        }
      }else if(names.includes('start_task')){
        if(phase==='denied'&&counts.denied){
          checkedRefusal=last.includes('TASK_PROJECT_DENIED')&&last.includes('当前任务无权使用指定目录');
          name='send_message';args={content:'已核对运行时拒绝。',terminate:true};
        }else{
          counts[phase]++;name='start_task';
          args={prompt:'Validate the target project',callback_msg:'Return the real result',...(phase==='initial'?{project_directory:requested}:
            phase==='denied'?{project_directory:path.join(root,'does-not-exist')}:phase==='registered'?{project_directory:registeredId}:{})};
        }
      }else if(names.includes('send_message')){
        counts.callback++;name='send_message';args={content:'本地合成任务回执。',terminate:true};
      }else{
        // Auxiliary provider calls are outside the tested delegated flow.
        res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: [DONE]\n\n');return;
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      const id='fixture-'+Object.values(counts).join('-');
      const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id,object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
      frame({role:'assistant',tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
      frame({},'tool_calls');res.end('data: [DONE]\n\n');
    }catch(error){signals.push(error.message);if(!res.headersSent)res.writeHead(500);res.end();}
  });
  gateway.listen(0,'127.0.0.1');await once(gateway,'listening');
  t.after(()=>new Promise(resolve=>{gateway.close(resolve);gateway.closeAllConnections();}));
  await runtime.setModelConfig({provider:'fixture',model:'fixture',apiKey:'test-key',baseURL:`http://127.0.0.1:${gateway.address().port}/v1`});
  const health=await runtime.start();
  assert.ok(health.capabilities.includes('development-workspace-v1'));
  const native=await runtime.getNativeTools();
  await runtime.setNativeTools({targetId:native.targetId,generation:native.generation,catalogRevision:native.catalogRevision,expectedVersion:native.version,changes:[{id:'native:bash',enabled:true}]});
  let serial=0;
  const replyLease=()=>({accountId:'test-channel',characterId:'aiko',generation:'1',kind:'direct',platform:'qq',selfId:'fixture-bot',
    conversationId:conversation.id,targetId:'fixture-direct',externalTargetId:'fixture-owner'});
  book=createBookService({dataDir:bookData,runtime,directInputTimers:{now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.max(1,Math.ceil(ms/100)))},
    channels:{replyLease,canReply:()=>true,permissionStatus:()=>({ready:true,administratorUid:'fixture-owner',accountId:'test-channel'}),
      isAdministrator:({sender})=>sender.id==='fixture-owner',send:async()=>({ok:true,status:'completed',messageId:'fixture-channel-'+(++serial)})}});
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false}});
  book.updateCharacter('aiko',{name:'测试角色',accounts:[{channel:'onebot',platform:'qq',accountId:'test-channel',userId:'fixture-bot'}]});
  conversation=book.createConversation({kind:'direct',channel:'onebot',participantIds:['aiko'],replyEnabled:true,
    channelTarget:{kind:'direct',platform:'qq',targetId:'fixture-direct',externalTargetId:'fixture-owner',accountId:'test-channel'}});
  await book.setDevelopmentProjects('aiko',{expectedVersion:0,projects:[]});
  await book.start();
  const db=new DatabaseSync(path.join(bookData,'book.sqlite'),{readOnly:true});t.after(()=>db.close());
  const tasks=()=>reportRows(db,"SELECT payload FROM entities WHERE kind='async-role-task' ORDER BY rowid");
  const send=text=>book.ingestChannelEvent({conversationId:conversation.id,messageId:'fixture-input-'+phase,text,
    sender:{id:'fixture-owner',name:'Synthetic administrator'},admissionAccountId:'test-channel',roleEligibility:{aiko:true},
    hostFilesystemSourceVerified:true,topLevelTextSegments:[text]});
  await send(`请在 \`${requested}\` 执行测试。`);
  await until(()=>tasks()[0]?.status==='delivered');
  assert.equal(tasks()[0].projectGrant.requestedDirectory,requested);
  assert.equal(await readFile(path.join(project,'run-1.txt'),'utf8'),'runtime-child-1');
  phase='followup';await send('那，麻烦把这件事做完。');
  await until(()=>tasks()[1]?.status==='delivered');
  assert.equal(tasks()[1].projectGrant.root,project);
  assert.notEqual(tasks()[1].triggerId,tasks()[0].triggerId);
  assert.equal(await readFile(path.join(project,'run-2.txt'),'utf8'),'runtime-child-2');
  phase='denied';await send('另一个不存在的工程，试着检查。');
  await until(()=>checkedRefusal);
  assert.equal(tasks().length,2);
  const empty=book.getDevelopmentProjects('aiko');
  assert.deepEqual(empty.projects,[]);
  registeredId=(await book.setDevelopmentProjects('aiko',{expectedVersion:empty.version,projects:[{label:'registered fixture',directory:project}]})).projects[0].id;
  phase='registered';await send('请验证已经登记的工程。');
  await until(()=>tasks()[2]?.status==='delivered');
  assert.equal(tasks()[2].projectGrant.projectId,registeredId);
  assert.equal(await readFile(path.join(project,'run-3.txt'),'utf8'),'runtime-child-3');
  phase='registeredFollowup';await send('还要再看一眼那个结果。');
  await until(()=>tasks()[3]?.status==='delivered');
  assert.equal(tasks()[3].projectGrant.projectId,registeredId);
  assert.equal(await readFile(path.join(project,'run-4.txt'),'utf8'),'runtime-child-4');
  assert.deepEqual(signals,[]);
});
