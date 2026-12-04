import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {DatabaseSync} from 'node:sqlite';

const image = letter => ({type:'image', url:`/media-local/${letter.repeat(64)}.png`, alt:`image-${letter}`});
const pause = () => {let resolve; const promise=new Promise(done=>resolve=done); return {promise,resolve};};
async function fixture(t, run) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-group-image-boundary-')), calls=[];
  const book=createBookService({dataDir,runtime:{run:async request=>{calls.push(request);await run?.(request,calls.length);await request.tools.no_reply({});}}});
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
  book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'fixture',userId:'10001'}]});
  const group=title=>book.createConversation({title,kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:false},channelTarget:{platform:'qq',accountId:'fixture',kind:'group',targetId:title}});
  const incoming=(conversation,messageId,extra={})=>book.ingestChannelEvent({conversationId:conversation.id,messageId,text:'[图片]',sender:{id:'20001',name:'发送者'},...extra});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  return {book,calls,group,incoming,dataDir};
}

test('group runtime receives opaque media references from its own history, including image-only current input',async t=>{
  const f=await fixture(t),c=f.group('same-group'),other=f.group('other-group');
  const previous=await f.incoming(c,'previous',{blocks:[image('a')],dispatch:false});
  await f.incoming(other,'other',{blocks:[image('b')],dispatch:false});
  const current=await f.incoming(c,'current',{blocks:[image('c')],mentionIds:['aiko']});
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.calls[0].messages.map(m=>m.id),[previous.message.id,current.message.id]);
  assert.deepEqual(f.calls[0].messages.flatMap(m=>m.blocks??[]).map(b=>b.text.replace(/suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)/,'REF')),['图片描述：image-a\n媒体链接：REF','图片描述：image-c\n媒体链接：REF']);
  assert.equal(f.calls[0].imageAccess,undefined,'incoming attachments must not acquire screen capture authority');
  assert.notEqual(f.calls[0].authority.screenPermissionGranted,true);
});

test('queued group input excludes images received beyond its frozen trigger sequence',async t=>{
  const entered=pause(),release=pause();t.after(()=>release.resolve());
  const f=await fixture(t,async(_request,number)=>{if(number===1){entered.resolve();await release.promise;}}),c=f.group('frozen-group');
  const first=f.incoming(c,'first',{blocks:[image('a')],mentionIds:['aiko']});await entered.promise;
  const queued=f.incoming(c,'queued',{blocks:[image('b')],mentionIds:['aiko']});
  const future=await f.incoming(c,'future',{blocks:[image('c')],dispatch:false});
  release.resolve();await Promise.all([first,queued]);
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.calls[1].messages.flatMap(m=>m.blocks??[]).map(b=>b.text.split('\n')[0]),['图片描述：image-a','图片描述：image-b']);
  assert.equal(f.calls[1].messages.some(m=>m.id===future.message.id),false);
});

test('an earlier archived group image reaches the trusted port when the triggering message is text',async t=>{
  const bytes=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');let seen;
  const f=await fixture(t,async request=>{
    const ref=request.messages[0].blocks[0].text.match(/suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)/)[0];
    const result=await request.manualMessageAccess.read(ref);seen=[{...result,bytes:Buffer.from(result.bytes)}];
    assert.equal(request.imageAccess,undefined);
    assert.equal(request.authority.isOwner,false);
    request.onAuthorityRestricted();
    assert.throws(()=>request.manualMessageAccess.assertCurrent(),{code:'RUN_CANCELLED'});
    await assert.rejects(request.manualMessageAccess.read(ref),{code:'RUN_CANCELLED'});
  }),c=f.group('early-image-text-trigger');
  const media=createWorkbenchMedia({workspace:path.join(f.dataDir,'fixture-workspace'),mediaDir:path.join(f.dataDir,'attachments')}),saved=await media.persistBytes(bytes);
  const early=await f.incoming(c,'early',{blocks:[{type:'image',url:saved.url}],dispatch:false});
  const legacy=structuredClone(early.message);delete legacy.sender.name;
  const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(legacy),legacy.id);db.close();
  await f.incoming(c,'text-trigger',{text:'这张图是什么？',mentionIds:['aiko']});
  assert.equal(seen.length,1);assert.equal(seen[0].messageId,early.message.id);assert.deepEqual(seen[0].bytes,bytes);seen[0].bytes.fill(0);
  assert.deepEqual(seen[0].sender,{type:'human',id:'20001',name:''});
  assert.equal(JSON.stringify(f.book.snapshot()).includes(bytes.toString('base64')),false);
  assert.throws(()=>f.calls[0].manualMessageAccess.assertCurrent(),{code:'RUN_CANCELLED'});
});
