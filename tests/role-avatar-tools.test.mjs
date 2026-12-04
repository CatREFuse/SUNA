import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {crc32,deflateSync} from 'node:zlib';
import {createBookService} from '../src/core/book-service.mjs';
import {createCodexImageService} from '../src/client/codex-image-service.mjs';
import {createCharacterAvatars} from '../src/plugins/character-avatars.mjs';
import {createSelfieLibrary} from '../src/plugins/selfie-library.mjs';
import {ToolPluginHost} from '../src/plugins/tool-host.mjs';
import {petIdentity} from '../src/runtime/pet-capture-contract.mjs';

const pet={type:'live2d',url:'/assets-local/pet/model.json'};
function png(red){
  function chunk(name,data){
    const kind=Buffer.from(name),length=Buffer.alloc(4),crc=Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(Buffer.concat([kind,data])));
    return Buffer.concat([length,kind,data,crc]);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',Buffer.from('00000001000000010806000000','hex')),
    chunk('IDAT',deflateSync(Buffer.from([0,red,80,40,255]))),chunk('IEND',Buffer.alloc(0))]);
}
const portrait=png(30),avatar=png(60),generated=png(90),newAvatar=png(120),libraryImage=png(150);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const archivedRef=bytes=>'suna-media://'+hash(bytes)+'.png';

async function fixture(t,run){
  const root=await fs.realpath(await fs.mkdtemp(path.join(tmpdir(),'suna-role-avatar-')));
  const dataDir=path.join(root,'book'),assetRoot=path.join(root,'assets'),uiDir=path.join(root,'ui');
  await fs.mkdir(path.join(assetRoot,'pet'),{recursive:true});
  await fs.mkdir(path.join(uiDir,'characters'),{recursive:true});
  await fs.writeFile(path.join(assetRoot,'pet/model.json'),'{}');
  await fs.writeFile(path.join(uiDir,'characters/aiko.png'),portrait);
  const reader=createCharacterAvatars({uiDir});
  const selfieLibrary=createSelfieLibrary({root:path.join(root,'library')});
  const {items}=await selfieLibrary.add({characterId:'aiko',bytes:libraryImage,note:'现有图库',expectedVersion:0});
  const f={root,captures:0,executions:[],rewrites:0,captureBytes:avatar,captureScope:'character'};
  const imageService=createCodexImageService({selfieLibrary,rewriteSelfie:async()=>{
    f.rewrites++;
    return {prompt:'来自自拍图库',selectedSelfieReferenceIds:[items[0].id]};
  },imageTransport:async({prompt,referenceImages})=>{
    f.executions.push({prompt,references:referenceImages.map(image=>Buffer.from(image.bytes))});
    return {bytes:Buffer.from(generated)};
  }});
  const host=new ToolPluginHost({pluginRoot:path.join(root,'tools'),services:{'image.generate':imageService.generate}});
  let book;
  t.after(async()=>{
    await book?.close();await host.close();await fs.rm(root,{recursive:true,force:true});
  });
  await host.init();
  await host.installBuiltin(path.resolve('plugins/codex-image'));
  await host.start('suna-codex-image');
  book=createBookService({dataDir,runtime:{run},
    directInputTimers:{now:()=>Date.now()*100,setTimeout:(callback,delay)=>setTimeout(callback,Math.ceil(delay/100))},media:{assetRoot,resolveAsset:url=>fs.realpath(path.join(assetRoot,url.slice('/assets-local/'.length)))},toolServices:{
    toolPlugins:host,readCharacterAvatar:reader.read,
    captureSelfie:async({characterId,pet:current,signal})=>{
      assert.equal(characterId,'aiko');
      assert.equal(petIdentity(current),petIdentity(pet));
      signal?.throwIfAborted();
      f.captures++;
      if(f.captureError)throw Object.assign(new Error('private renderer path'),{code:f.captureError});
      return {mime:'image/png',data:f.captureBytes.toString('base64'),width:1,height:1,source:{
        scope:f.captureScope,characterId,assetIdentity:petIdentity(current),assetUrl:current.url,assetType:current.type,
      }};
    },
  }});
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false}});
  book.updateCharacter('aiko',{pet,avatarUrl:'/characters/aiko.png'});
  const conversation=book.createConversation({kind:'direct',channel:'desktop',participantIds:['aiko']});
  await book.start();
  return Object.assign(f,{book,conversation,
    message:text=>book.sendMessage({conversationId:conversation.id,text}),
    tasks(){
      const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});
      try{return db.prepare("SELECT payload FROM entities WHERE kind='async-role-task'").all().map(row=>JSON.parse(row.payload));}
      finally{db.close();}
    },
  });
}

async function waitFor(check){
  for(let attempt=0;attempt<300;attempt++){
    const done=check();
    if(done)return done;
    await sleep(10);
  }
  assert.fail('后台任务状态未确认');
}
const reply=req=>req.tools.send_message({content:'<dialog>完成</dialog>',terminate:true});
const isCallback=req=>Object.keys(req.tools).join()==='send_message';

test('get_avatar returns current portrait and isolated pet pixels through the existing image reader',async t=>{
  let f;
  f=await fixture(t,async req=>{
    const definition=req.toolDefinitions.find(tool=>tool.name==='get_avatar');
    assert.equal(definition.terminate,false);
    assert(!req.terminalTools.includes('get_avatar'));
    assert.deepEqual(definition.parameters,{type:'object',properties:{},additionalProperties:false});
    await assert.rejects(req.tools.get_avatar({characterId:'another-role'}),{code:'AVATAR_ARGUMENTS_INVALID'});
    const both=await req.tools.get_avatar();
    assert.equal(both.status,'completed');
    assert.equal(both.terminate,false);
    assert.equal(f.captures,1);
    for(const [picture,bytes] of [[both.inAppAvatar,portrait],[both.avatar,avatar]]){
      assert.equal(picture.status,'available');
      assert.equal(picture.ref,archivedRef(bytes));
      assert.equal(picture.sha256,hash(bytes));
      assert.equal(picture.mime,'image/png');
      assert.equal(picture.data,undefined);
      const seen=await req.tools.read_message_image({ref:picture.ref},{readMessageImage:async ref=>{
        const result=await req.manualMessageAccess.read(ref);
        assert.equal(result.sourceSha256,hash(bytes));
        assert.equal(result.width,1);
        assert.equal(result.height,1);
        assert(result.bytes.length);
        result.bytes.fill(0);
        return {ok:true,ref,...result,ephemeral:true};
      }});
      assert.equal(seen.archiveRef,picture.ref);
      assert.equal(seen.bytes,undefined);
    }
    return req.tools.send_message({content:'<img src="'+both.avatar.src+'" alt="桌宠"/>',terminate:true});
  });
  f.book.publishPrompt({characterId:'aiko',scope:'tool',name:'get_selfie',content:'截图',metadata:{enabled:true,terminate:true}});
  const result=await f.message('取头像并发送桌宠');
  assert.equal(result.runs[0].status,'completed',JSON.stringify(result.runs));
  const messages=f.book.snapshot({conversationId:f.conversation.id}).messages;
  assert.equal(messages.find(row=>row.sender.type==='character')?.blocks[0].url,'/media-local/'+hash(avatar)+'.png');
});

test('an invalid pet source yields a portrait-only result and cannot replace the default selfie catalog',async t=>{
  let f;
  f=await fixture(t,async req=>{
    f.captureScope='scene';
    const receipt=await req.tools.get_avatar();
    assert.equal(receipt.status,'partial');
    assert.equal(receipt.inAppAvatar.ref,archivedRef(portrait));
    assert.deepEqual(receipt.avatar,{status:'unavailable',code:'SELFIE_SOURCE_MISMATCH'});
    const requested=await req.tools.suna_selfie({prompt:'使用桌宠',reference_source:'avatar'});
    assert.equal(requested.error.code,'SELFIE_SOURCE_MISMATCH');
    const background=await req.tools.suna_selfie({prompt:'异步桌宠',reference_source:'avatar',async:true,callback_msg:'结果'});
    assert.equal(background.error.code,'SELFIE_SOURCE_MISMATCH');
    assert.equal(f.executions.length,0);
    assert.equal(f.tasks().length,0);
    f.captureError='SELFIE_CAPTURE_TIMEOUT';
    const timeout=await req.tools.get_avatar();
    assert.deepEqual(timeout.avatar,{status:'unavailable',code:'SELFIE_CAPTURE_TIMEOUT'});
    const failed=await req.tools.suna_selfie({prompt:'当前桌宠',reference_source:'avatar'});
    assert.equal(failed.error.code,'SELFIE_CAPTURE_TIMEOUT');
    assert(!JSON.stringify(failed).includes('private renderer path'));
    assert.equal((await req.tools.suna_selfie({prompt:'通常的自拍'})).ok,true);
    assert.deepEqual(f.executions[0].references,[libraryImage]);
    assert.equal(f.rewrites,1);
    return reply(req);
  });
  const result=await f.message('头像和自拍');
  assert.equal(result.runs[0].status,'completed',JSON.stringify(result.runs));
  assert.equal(f.captures,5);
});

test('sync avatar selfie uses the pet first and async selfie preserves admission pixels through callback',async t=>{
  let f,accepted;
  f=await fixture(t,async req=>{
    if(isCallback(req))return reply(req);
    const {inAppAvatar}=await req.tools.get_avatar();
    const sync=await req.tools.suna_selfie({prompt:'复用当前桌宠',reference_source:'avatar',references:[{kind:'media',id:inAppAvatar.ref}]});
    assert.equal(sync.ok,true);
    assert.match(f.executions[0].prompt,/第一张输入图.*身份参考/);
    assert.deepEqual(f.executions[0].references,[avatar,portrait]);
    accepted=await req.tools.suna_selfie({prompt:'异步复用当前桌宠',reference_source:'avatar',async:true,callback_msg:'说明用的是原截图'});
    f.captureBytes=newAvatar;
    return accepted;
  });
  const result=await f.message('使用当前桌宠自拍');
  assert.equal(result.runs[0].status,'completed',JSON.stringify(result.runs));
  assert.equal(accepted.status,'accepted');
  const task=await waitFor(()=>f.tasks().find(row=>row.status==='delivered'));
  assert.equal(task.id,accepted.taskId);
  assert.deepEqual(task.avatarReference,{relativePath:hash(avatar)+'.png'});
  assert.deepEqual(f.executions[1].references,[avatar]);
  assert.equal(f.captures,3);
  assert.equal(f.rewrites,0);
  const callback=f.book.snapshot({conversationId:f.conversation.id}).messages.find(row=>row.source?.taskId===task.id);
  assert.equal(callback.replyToMessageId,result.message.id);
  assert.deepEqual(callback.blocks.map(block=>block.type),['text','image']);
});

test('selfie capture permission controls both direct role avatar and opted-in photo capture',async t=>{
  const f=await fixture(t,async req=>{
    await assert.rejects(req.tools.get_avatar(),{code:'permission.denied'});
    await assert.rejects(req.tools.suna_selfie({prompt:'试图截桌宠',reference_source:'avatar'}),{code:'permission.denied'});
    await assert.rejects(req.tools.suna_selfie({prompt:'试图截桌宠',reference_source:'avatar',async:true,callback_msg:'返回'}),{code:'permission.denied'});
    return reply(req);
  });
  f.book.setPermission({characterId:'aiko',scope:'role',tool:'get_selfie',field:'local',value:'deny',expectedVersion:f.book.getPermissions().version});
  const result=await f.message('检查权限');
  assert.equal(result.runs[0].status,'completed',JSON.stringify(result.runs));
  assert.equal(f.captures,0);
  assert.equal(f.tasks().length,0);
});
