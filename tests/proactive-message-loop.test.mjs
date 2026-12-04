import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {proactiveMessageBody} from '../src/core/proactive-prompt.mjs';

async function fixture(t,run){
  const dir=await mkdtemp(path.join(os.tmpdir(),'suna-proactive-book-'));
  let time=new Date(2026,10,24,12).getTime(),tick;
  const book=createBookService({dataDir:dir,directInputTimers:{now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))},clock:()=>new Date(time).toISOString(),runtime:{run},proactiveMessages:true,
    toolServices:{screenAccess:{capture:()=>assert.fail('Test does not access any screen')}},
    builtinTimers:{setInterval:fn=>{tick=fn;return {unref(){}};},clearInterval(){}}});
  const db=new DatabaseSync(path.join(dir,'book.sqlite'),{readOnly:true});
  t.after(async()=>{await book.close();db.close();await rm(dir,{recursive:true,force:true});});
  book.setSettings({toneEnabled:false,background:{enabled:false}});
  book.updateCharacter('aiko',{proactiveMessagesEnabled:true});
  book.setPermission({expectedVersion:book.getPermissions().version,characterId:'aiko',tool:'screenshot',scope:'conversation',conversationId:'welcome',field:'local',value:'deny'});
  await book.start();
  return {book,advance(minutes){time+=minutes*60000;tick();},async settled(count){
    for(let i=0;i<200;i++){
      const rows=db.prepare('SELECT payload FROM runs ORDER BY rowid').all().map(r=>JSON.parse(r.payload)).filter(r=>r.proactive);
      if(rows.length===count&&rows.every(r=>!['running','queued'].includes(r.status)))return rows;
      await new Promise(r=>setTimeout(r,10));
    }
    assert.fail('Proactive turn did not settle');
  }};
}

function assertProactivePrompt(request,deliveryId){
  const events=[...request.inputPrompt.matchAll(/<event-message([^>]*)>\n([\s\S]*?)\n<\/event-message>/g)];
  assert.equal(events.length,1);
  assert.match(events[0][1],/kind="proactive-message"/);
  assert.ok(events[0][1].includes(`id="${deliveryId}"`));
  assert.equal(events[0][2],'\n'+proactiveMessageBody+'\n');
  assert.match(request.inputPrompt,/管理员上次活动后 10 分钟/);
  assert.doesNotMatch(request.prompt,/\[可选话题 Case/);
  assert.doesNotMatch(request.developerPrompt,/\[可选话题 Case/);
  assert.match(request.developerPrompt,/用 update_activity.*同一次 send_message/);
}

test('local main conversation uses a queued system notice, updates role state before a response and observes screen denial',async t=>{
  let runs=0;
  const {book,advance,settled}=await fixture(t,async request=>{
    if(request.inputSource?.kind==='suna-proactive'){
      runs++;assert.equal(request.authority.isOwner,false);assert.equal(request.authority.sender.type,'system');assert.equal(request.imageAccess,undefined);
      assert.equal(request.tools.screenshot,undefined);assert.equal(request.tools.ask,undefined);assert.equal(request.runtimePermissionPreset,undefined);
      assertProactivePrompt(request,request.inputSource.deliveryId);
      const prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000}},measure:()=>1});
      assertProactivePrompt(prepared,request.inputSource.deliveryId);
      await assert.rejects(request.tools.send_message({content:'早'}),{code:'ACTIVITY_UPDATE_REQUIRED'});
      await request.tools.update_activity({activity:'整理书桌，给窗边的小花浇水。'});
      await request.tools.no_reply({});
    }else await request.tools.send_message({content:'<dialog>午安。</dialog>'});
    return {sessionId:'fixture'};
  });
  await book.sendMessage({conversationId:'welcome',text:'午安'});advance(10);advance(0);
  const [run]=await settled(1);
  assert.equal(run.status,'silent');assert.equal(runs,1);assert.equal(book.snapshot().characters.find(c=>c.id==='aiko').state.environment,'整理书桌，给窗边的小花浇水。');
});

test('custom input template can omit user input and a proactive turn may silently finish after the state update',async t=>{
  let proactiveCalls=0;
  const {book,advance,settled}=await fixture(t,async request=>{
    if(request.inputSource?.kind==='suna-proactive'){
      proactiveCalls++;
      assertProactivePrompt(request,request.inputSource.deliveryId);
      assert.match(request.inputPrompt,/角色自定义输入/);
      const prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000}},measure:()=>1});
      assertProactivePrompt(prepared,request.inputSource.deliveryId);
      await request.tools.update_activity({activity:'收好新买的小书。'});
      return {text:'现在没有合适的切入点。',sessionId:'fixture'};
    }
    await request.tools.send_message({content:'<dialog>午安。</dialog>'});
    return {sessionId:'fixture'};
  });
  book.publishPrompt({characterId:'aiko',scope:'runtime',name:'user_input',content:'角色自定义输入'});
  await book.sendMessage({conversationId:'welcome',text:'午安'});advance(10);advance(0);
  const [run]=await settled(1);
  assert.equal(proactiveCalls,1);assert.equal(run.status,'silent');
  assert.equal(book.snapshot().characters.find(c=>c.id==='aiko').state.environment,'收好新买的小书。');
  assert.equal(book.snapshot().messages.some(m=>m.source?.type==='proactive-message'),false);
});

test('repeated user input variables keep one proactive event and one send can deliver three short messages',async t=>{
  const {book,advance,settled}=await fixture(t,async request=>{
    if(request.inputSource?.kind==='suna-proactive'){
      assertProactivePrompt(request,request.inputSource.deliveryId);
      const prepared=await request.prepareInput({limits:{text:{maxInputTokens:100000}},measure:()=>1});
      assertProactivePrompt(prepared,request.inputSource.deliveryId);
      await request.tools.update_activity({activity:'泡好了一杯茶。'});
      await request.tools.send_message({content:'<dialog>午后的茶刚好喝。</dialog><dialog>窗边能听到鸟叫。</dialog><dialog>想起你说的那本书。</dialog>'});
    }else await request.tools.send_message({content:'<dialog>午安。</dialog>'});
    return {sessionId:'fixture'};
  });
  book.publishPrompt({characterId:'aiko',scope:'runtime',name:'user_input',content:'{{user_input}}\n{{user_input}}'});
  await book.sendMessage({conversationId:'welcome',text:'午安'});advance(10);advance(0);
  const [run]=await settled(1);
  assert.equal(run.status,'completed');
  assert.deepEqual(book.snapshot().messages.filter(m=>m.source?.type==='proactive-message').map(m=>m.text),
    ['午后的茶刚好喝。','窗边能听到鸟叫。','想起你说的那本书。']);
});

test('new human activity aborts an ongoing idle turn and blocks stale callbacks',async t=>{
  let enter,entered=new Promise(resolve=>enter=resolve),stale;
  const {book,advance,settled}=await fixture(t,async request=>{
    if(request.inputSource?.kind==='suna-proactive'){
      stale=request.tools;enter();await new Promise(resolve=>request.signal.addEventListener('abort',resolve,{once:true}));
      await assert.rejects(stale.update_activity({activity:'旧回合'}),{code:'RUN_CANCELLED'});
    }else await request.tools.send_message({content:'<dialog>收到。</dialog>'});
    return {sessionId:'fixture'};
  });
  await book.sendMessage({conversationId:'welcome',text:'你好'});advance(10);await entered;
  await book.sendMessage({conversationId:'welcome',text:'我回来了'});
  const [run]=await settled(1);assert.equal(run.status,'cancelled');
  await assert.rejects(stale.send_message({content:'旧内容'}),{code:'RUN_CANCELLED'});
  assert.equal(book.snapshot().messages.filter(m=>m.source?.type==='proactive-message').length,0);
});
