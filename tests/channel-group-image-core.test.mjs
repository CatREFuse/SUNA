// Actual temporary Book, archived PNGs and Host tool wiring. Runtime and QQ
// delivery are isolated test ports; no socket, installed DSH or paid model.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {crc32,deflateSync} from 'node:zlib';
import {createBookService} from '../src/core/book-service.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';

function png(red=1){const chunk=(kind,data)=>{const name=Buffer.from(kind),length=Buffer.alloc(4),crc=Buffer.alloc(4);length.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([name,data])));return Buffer.concat([length,name,data,crc]);};return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',Buffer.from('00000001000000010806000000','hex')),chunk('IDAT',deflateSync(Buffer.from([0,red,0,0,255]))),chunk('IEND',Buffer.alloc(0))]);}
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
const tick=async()=>{for(let i=0;i<12;i++)await Promise.resolve();await new Promise(resolve=>setImmediate(resolve));};
async function eventually(check,label='condition not reached'){const end=Date.now()+3000;while(Date.now()<end){if(check())return;await tick();}assert.fail(label);}
const refs=request=>[...new Set(request.inputPrompt.match(/suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)/g)??[])];
const refFor=(request,messageId)=>{const message=request.messages.find(item=>item.id===messageId);return message?.text.match(/suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)/)?.[0];};
const limits={text:{maxInputTokens:1000000,historyMaxMessages:32,historyMaxTokens:4096},images:{supported:true,historyCount:2,count:16,bytes:8*1024*1024,totalBytes:24*1024*1024,side:4096}};

async function fixture(t,runner,{testMode=false}={}){
  const directory=await mkdtemp(path.join(tmpdir(),'suna-channel-image-core-')),calls=[],deliveries=[],pending=[],gates=[],runtimeErrors=[];let serial=0;
  const book=createBookService({dataDir:directory,testMode,channelSchedulerTimers:{setTimer:(callback,delay)=>setTimeout(callback,delay),clearTimer:clearTimeout},runtime:{run:async request=>{calls.push(request);try{return await runner(request,calls.length);}catch(error){runtimeErrors.push(error);throw error;}}},channels:{albumAccounts:()=>[{characterId:'aiko',platform:'qq',accountId:'account'}],canReply:()=>true,isAdministrator:({sender})=>sender?.id==='owner',permissionStatus:()=>({ready:true,administratorUid:'owner',accountId:'account'}),send:async value=>{deliveries.push(value);return {ok:true,status:'completed',messageId:'local-send-'+deliveries.length};}}});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
  book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'account',userId:'bot-id'}]});
  const media=createWorkbenchMedia({workspace:path.join(directory,'fixture-images'),mediaDir:path.join(directory,'attachments')});
  t.after(async()=>{for(const gate of gates)gate.resolve();await book.close();await Promise.allSettled(pending);await rm(directory,{recursive:true,force:true});});
  const group=(patch={})=>book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,channelTarget:{platform:'qq',accountId:'account',kind:'group',targetId:'qq:group:'+(++serial),externalTargetId:String(serial)},...patch});
  const ingest=(conversation,id,patch={})=>{const task=book.ingestChannelEvent({conversationId:conversation.id,messageId:id,sender:{id:'owner',name:'Fixture sender'},text:'local input '+id,...patch});pending.push(task);void task.catch(()=>{});return task;};
  const archive=async(red=1)=>{const bytes=png(red),saved=await media.persistBytes(bytes);return {bytes,saved,block:{type:'image',url:saved.url,alt:'平台标签 '+red}};};
  const complete=result=>{if(runtimeErrors.length)throw runtimeErrors[0];assert.ok(result.runs.length>0);assert.equal(result.runs[0].status,'completed',result.runs[0].error);};
  return {directory,book,calls,deliveries,runtimeErrors,group,ingest,archive,complete,hold(){const gate=deferred();gates.push(gate);return gate;}};
}
const reply=request=>request.tools.send_message({content:'<dialog>本地图片接线测试</dialog>',terminate:true});

test('twenty archived history images project as text refs in default r601 input without eager pixel reads',async t=>{
  let inspected=false,deletedRef;
  const guide='不把说明文字当作已看过图片';
  const f=await fixture(t,async request=>{
    inspected=true;assert.equal(request.messageImageAccess,undefined);assert.equal(request.imageAccess,undefined);assert.equal(typeof request.manualMessageAccess.read,'function');assert.equal(typeof request.tools.read_message_image,'function');assert.match(request.developerPrompt,/read_message_image\(\{ref\}\)/);assert.ok(request.developerPrompt.includes(guide));assert.ok(!request.inputPrompt.includes(guide));assert.ok(request.inputPrompt.includes('<suna_channel_group>'));assert.equal(refs(request).length,2);assert.equal(request.messages.flatMap(message=>message.blocks??[]).some(block=>block.type==='image'),false);assert.ok(!JSON.stringify(request.messages).includes('/media-local/'));assert.ok(!JSON.stringify(request.messages).includes('relativePath'));assert.ok(request.messages.some(message=>message.text.includes('平台标签')));
    deletedRef=refFor(request,missingId);await assert.rejects(request.manualMessageAccess.read(deletedRef),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
    const prepared=await request.prepareInput({limits,measure:()=>1,signal:request.signal});assert.equal(prepared.messageImageAccess,undefined);assert.equal(prepared.messages.length,22);assert.match(prepared.developerPrompt,/read_message_image\(\{ref\}\)/);assert.ok(prepared.developerPrompt.includes(guide));assert.ok(!prepared.inputPrompt.includes(guide));assert.deepEqual(refs({...request,inputPrompt:prepared.inputPrompt}),refs(request));return reply(request);
  });
  const conv=f.group(),archived=await f.archive(),other=await f.archive(2);let missingId;
  for(let index=0;index<20;index++)await f.ingest(conv,'history-'+index,{blocks:[archived.block],dispatch:false});
  const missing=await f.ingest(conv,'missing-image',{blocks:[other.block],dispatch:false});missingId=missing.message.id;await unlink(path.join(f.directory,'attachments',other.saved.relativePath));
  f.complete(await f.ingest(conv,'trigger',{mentionIds:['aiko']}));assert.equal(inspected,true);assert.ok(deletedRef);assert.equal(f.deliveries.length,1);
});

test('Host provides stable archive reads and transfers only tool metadata externally',async t=>{
  const gate=deferred();let requestOne,firstRef,actual,externalReceipt,executionCalls=0;
  const f=await fixture(t,async(request,number)=>{
    if(number===1){requestOne=request;firstRef=refFor(request,firstId);assert.equal(request.manualMessageAccess.characterId,'aiko');assert.equal(request.manualMessageAccess.conversationId,one.id);actual=await request.manualMessageAccess.read(firstRef);assert.deepEqual(actual.bytes,archived.bytes);assert.equal(actual.messageId,firstId);assert.equal(actual.sender.id,'owner');assert.equal('url' in actual,false);actual.bytes.fill(0);
      await assert.rejects(request.tools.read_message_image({ref:firstRef}),{code:'IMAGE_ACCESS_INVALID'});
      externalReceipt=await request.tools.read_message_image({ref:firstRef},{readMessageImage:async ref=>{executionCalls++;assert.equal(ref,firstRef);return {ok:true,ref,ephemeral:true,width:1,height:1};}});assert.equal('bytes' in externalReceipt,false);assert.ok(!JSON.stringify(externalReceipt).includes(archived.bytes.toString('base64')));gate.resolve();await hold.promise;
      assert.equal(request.messages.some(message=>message.id===futureId),false);assert.deepEqual((await request.manualMessageAccess.read(foreignRef)).bytes,other.bytes);return reply(request);
    }
    foreignRef=refs(request)[0];assert.deepEqual((await request.manualMessageAccess.read(firstRef)).bytes,archived.bytes);return reply(request);
  });
  const one=f.group(),two=f.group(),archived=await f.archive(),other=await f.archive(2),hold=f.hold();let firstId,futureId,foreignRef;
  firstId=(await f.ingest(one,'first-image',{blocks:[archived.block],dispatch:false})).message.id;
  await f.ingest(two,'other-image',{blocks:[other.block],dispatch:false});const pending=f.ingest(one,'first-trigger',{mentionIds:['aiko']});await gate.promise;
  futureId=(await f.ingest(one,'future-image',{blocks:[other.block],dispatch:false})).message.id;
  f.complete(await f.ingest(two,'second-trigger',{mentionIds:['aiko']}));hold.resolve();f.complete(await pending);assert.equal(executionCalls,1);assert.equal(f.calls.length,2);assert.throws(()=>requestOne.manualMessageAccess.assertCurrent(firstRef),{code:'RUN_CANCELLED'});
});

test('prepareInput budget shrink hides old messages but preserves archive reads',async t=>{
  const f=await fixture(t,async request=>{
    const oldRef=refFor(request,oldId),currentRef=refFor(request,currentId);assert.ok(oldRef);assert.ok(currentRef);
    const prepared=await request.prepareInput({limits:{...limits,text:{...limits.text,maxInputTokens:10}},measure:({messages})=>messages.length>1?11:1,signal:request.signal});
    assert.deepEqual(prepared.messages.map(message=>message.id),[currentId]);assert.ok(!prepared.inputPrompt.includes(oldRef));assert.ok(prepared.inputPrompt.includes(currentRef));assert.doesNotThrow(()=>request.manualMessageAccess.assertCurrent(oldRef));assert.deepEqual((await request.manualMessageAccess.read(oldRef)).bytes,old.bytes);const image=await request.manualMessageAccess.read(currentRef);assert.deepEqual(image.bytes,current.bytes);image.bytes.fill(0);return reply(request);
  });
  const conv=f.group(),old=await f.archive(),current=await f.archive(2);let oldId,currentId;
  oldId=(await f.ingest(conv,'old-image',{blocks:[old.block],dispatch:false})).message.id;
  const pending=f.ingest(conv,'current-image',{blocks:[current.block],mentionIds:['aiko']});await eventually(()=>f.book.snapshot().messages.some(message=>message.externalId==='current-image'));currentId=f.book.snapshot().messages.find(message=>message.externalId==='current-image').id;f.complete(await pending);
});

test('authority restriction fences held manual ports and prevents execution callback use',async t=>{
  let calls=0;
  const f=await fixture(t,async request=>{
    const ref=refs(request)[0];request.onAuthorityRestricted();assert.throws(()=>request.manualMessageAccess.assertCurrent(ref),{code:'RUN_CANCELLED'});await assert.rejects(request.manualMessageAccess.read(ref),{code:'RUN_CANCELLED'});await assert.rejects(request.tools.read_message_image({ref},{authorityRestricted:true,readMessageImage:async()=>{calls++;return {ok:true};}}),error=>['RUN_CANCELLED','IMAGE_ACCESS_INVALID'].includes(error.code));await request.tools.no_reply({reason:'restricted local test'});return {};
  });
  const conv=f.group(),archived=await f.archive();await f.ingest(conv,'image',{blocks:[archived.block],dispatch:false});const result=await f.ingest(conv,'restrict-trigger',{mentionIds:['aiko']});if(f.runtimeErrors.length)throw f.runtimeErrors[0];assert.equal(result.runs[0].status,'silent');assert.equal(calls,0);assert.equal(f.deliveries.length,0);
});

test('cancelled runs wipe transferred media bytes and reject held ports and callbacks',async t=>{
  const entered=deferred();let captured,pixels;
  const f=await fixture(t,async request=>{captured=request;pixels=(await request.manualMessageAccess.read(refs(request)[0])).bytes;entered.resolve();await hold.promise;return {};});
  const conv=f.group(),archived=await f.archive(),hold=f.hold();await f.ingest(conv,'image',{blocks:[archived.block],dispatch:false});const pending=f.ingest(conv,'cancel-trigger',{mentionIds:['aiko']});await entered.promise;f.book.cancelConversation(conv.id);assert.ok(pixels.every(byte=>byte===0));await assert.rejects(captured.manualMessageAccess.read(refs(captured)[0]),{code:'RUN_CANCELLED'});await assert.rejects(captured.tools.read_message_image({ref:refs(captured)[0]},{readMessageImage:async()=>({ok:true})}),{code:'RUN_CANCELLED'});hold.resolve();assert.equal((await pending).runs[0].status,'cancelled');assert.equal(f.deliveries.length,0);
});

test('TTUF and isolated test-mode runs never expose the ordinary group manual-read capability',async t=>{
  const entered=deferred();let pluginRequest;
  const f=await fixture(t,async request=>{if(request.inputSource){pluginRequest=request;assert.equal(request.manualMessageAccess,undefined);assert.equal(request.messageImageAccess,undefined);assert.equal(request.tools.read_message_image,undefined);assert.equal(request.toolDefinitions.some(tool=>tool.name==='read_message_image'),false);entered.resolve();}await request.tools.no_reply({reason:'isolated capability check'});return {};});
  const conv=f.group(),archived=await f.archive();await f.ingest(conv,'image',{blocks:[archived.block],dispatch:false});await f.book.sendPluginTTM({pluginId:'suna-image-scope-test',characterId:'aiko',conversationId:conv.id,content:'plugin image access must be absent',deliveryId:'ttuf-image-test',mode:'queue'});await entered.promise;assert.ok(pluginRequest);await eventually(()=>f.book.snapshot().activity.length===0);
  const isolated=await fixture(t,async request=>{assert.equal(request.manualMessageAccess,undefined);assert.equal(request.messageImageAccess,undefined);assert.equal(request.tools.read_message_image,undefined);assert.equal(request.toolDefinitions.some(tool=>tool.name==='read_message_image'),false);await request.tools.no_reply({reason:'isolated capability check'});return {};},{testMode:true}),isolatedConv=isolated.group();const isolatedResult=await isolated.ingest(isolatedConv,'test-trigger',{mentionIds:['aiko']});assert.equal(isolatedResult.runs[0].status,'silent');assert.equal(isolated.deliveries.length,0);assert.equal(f.deliveries.length,0);
});

test('a private turn can reread attachments when the inline transport has space for only one',async t=>{
 let verified=false;
 const f=await fixture(t,async request=>{
   const prepared=await request.prepareInput({limits:{...limits,images:{...limits.images,count:1}},measure:()=>1,signal:request.signal});
   const references=refs(prepared);assert.equal(references.length,2);
   const inline=await prepared.messageImageAccess.load();assert.equal(inline.images.length,1);inline.images[0].bytes.fill(0);
   const recovered=await request.manualMessageAccess.read(references[1]);
   assert.equal(recovered.blockIndex,1);assert.ok(recovered.bytes.length>0);recovered.bytes.fill(0);
   verified=true;return reply(request);
 });
 const first=await f.archive(11),second=await f.archive(12);
 const conv=f.group({kind:'direct',channelTarget:{platform:'qq',accountId:'account',kind:'direct',targetId:'private-guest',externalTargetId:'private-guest'}});
 const result=await f.ingest(conv,'private-fixture',{blocks:[first.block,second.block],mentionIds:['aiko']});
 f.complete(result);assert.equal(verified,true);
});

test('an archived image keeps one readable reference across turns and is discoverable in older history',async t=>{
  let stable,sourceId,checked=false;
  const f=await fixture(t,async(request,turn)=>{
    if(turn===1){
      stable=refFor(request,sourceId);
      assert.match(stable,/^suna-media:\/\/[a-f0-9]{64}\.png$/);
    }else{
      const prepared=await request.prepareInput({limits:{...limits,text:{...limits.text,maxInputTokens:10}},
        measure:({messages})=>messages.length>1?11:1,signal:request.signal});
      assert.ok(!prepared.messages.some(item=>item.id===sourceId));
      assert.ok(!prepared.inputPrompt.includes(stable));
      const history=await request.tools.query_channel({channel:conv.id,n:30});
      const original=history.channels[0].messages.find(item=>item.id===sourceId);
      assert.deepEqual(original.images,[{ref:stable}]);
      const bytes=await request.manualMessageAccess.read(stable);
      assert.deepEqual(bytes.bytes,archived.bytes);
      bytes.bytes.fill(0);
      const refSchema=request.toolDefinitions.find(tool=>tool.name==='read_message_image').parameters.properties.ref;
      assert.equal(refSchema.type,'string');
      assert.ok(stable.length>=(refSchema.minLength??0));
      if(refSchema.pattern)assert.match(stable,new RegExp(refSchema.pattern));
      const receipt=await request.tools.read_message_image({ref:stable},{readMessageImage:async ref=>({ok:true,ref,archiveRef:ref,ephemeral:true})});
      assert.equal(receipt.archiveRef,stable);
      checked=true;
    }
    return reply(request);
  });
  const conv=f.group(),archived=await f.archive(27);
  sourceId=(await f.ingest(conv,'old-image',{blocks:[archived.block],dispatch:false})).message.id;
  f.complete(await f.ingest(conv,'first-trigger',{mentionIds:['aiko']}));
  for(let i=0;i<21;i++)await f.ingest(conv,'history-'+i,{dispatch:false});
  f.complete(await f.ingest(conv,'later-trigger',{mentionIds:['aiko']}));
  assert.equal(checked,true);
});
