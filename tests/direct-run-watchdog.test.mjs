import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';

for (const channel of ['desktop','onebot']) {
  test(`${channel} allows a silent week before one terminal response`,async t=>{
    const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-run-lifetime-'));
    const entered=Promise.withResolvers(),release=Promise.withResolvers(),sent=[];
    const book=createBookService({dataDir,runtime:{async run(request){
      entered.resolve(request);
      await release.promise;
      return request.tools.send_message({content:'completed',idempotencyKey:'final'});
    }},channels:{canReply:()=>true,send:async input=>{sent.push(input);return {ok:true,messageId:'delivery'};}}});
    t.after(async()=>{release.resolve();await book.close();await rm(dataDir,{recursive:true,force:true});});
    book.setSettings({toneEnabled:false,groupScheduler:{runTimeoutMs:1000},channelGroupScheduler:{directDebounceMs:0},background:{enabled:false,diaryEnabled:false}});
    const conv=channel==='onebot'?book.createConversation({kind:'group',channel,participantIds:['aiko'],replyEnabled:true,channelTarget:{platform:'qq',accountId:'test',kind:'group',targetId:'test'}}):null;
    t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
    const result=conv?book.ingestChannelEvent({conversationId:conv.id,messageId:'input',sender:{id:'visitor',name:'Visitor'},mentionIds:['aiko'],text:'research',roleEligibility:{aiko:true},replyLeases:{aiko:{accountId:'test'}}}):book.sendMessage({conversationId:'welcome',text:'research'});
    // Allow any ingress batching timer to dispatch before advancing the entire turn.
    for(let i=0;i<5;i++){await new Promise(resolve=>setImmediate(resolve));t.mock.timers.tick(1);}
    const request=await entered.promise;
    t.mock.timers.tick(7*24*3600000);
    assert.equal(request.signal.aborted,false);
    release.resolve();
    const response=await result;
    assert.equal(response.runs[0].status,'completed');
    assert.equal(book.snapshot().messages.filter(m=>m.text==='completed').length,1);
    assert.equal(sent.length,conv?1:0);
  });
}
