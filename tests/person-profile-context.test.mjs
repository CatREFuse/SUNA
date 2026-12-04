import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';

test('actual Book freezes exact and related portraits separately while retaining the current-speaker write binding',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'suna-profile-context-'));let step=0,observed;
  const runtime={run:async request=>{
    step++;
    if(step===1)await request.tools.add_user_profile({action:'record',profile:'偏好咖啡，使用手冲器具',addressNames:['咖啡朋友']});
    if(step===2)await request.tools.add_user_profile({action:'record',profile:'偏好茶，使用玻璃茶具',addressNames:['茶友']});
    if(step===3){
      assert.doesNotMatch(request.prompt,/<suna_person_profile>/);
      observed=JSON.parse(request.inputPrompt.match(/<suna_person_profile>\n([\s\S]*?)\n<\/suna_person_profile>/)[1]);
      assert.equal(observed.subject.id,'tea-contact');assert.equal(observed.profile,'偏好茶，使用玻璃茶具');
      assert.equal(observed.relatedProfiles.length,1);assert.equal(observed.relatedProfiles[0].score,undefined);assert.equal(observed.relatedProfiles[0].subject.id,'coffee-contact');assert.equal(observed.relatedProfiles[0].profile,'偏好咖啡，使用手冲器具');
      const recalled=await request.tools.recall_user_profile({nickname:'咖啡朋友'});
      assert.equal(recalled.status,'found');
      assert.equal(recalled.subject.id,'coffee-contact');
      assert.equal(recalled.profile,'偏好咖啡，使用手冲器具');
      assert.deepEqual(await request.tools.recall_user_profile({userId:'coffee-contact',platform:'qq'}),recalled);
      await assert.rejects(request.tools.recall_user_profile({nickname:'咖啡朋友',characterId:'other'}),{code:'PROFILE_LOOKUP_INVALID'});
      assert.ok(request.toolDefinitions.find(tool=>tool.name==='recall_user_profile').parameters.properties.roleId);
      await request.tools.add_user_profile({action:'record',profile:'仍偏好茶，也讨论过咖啡朋友',addressNames:['茶友']});
    }
    await request.tools.send_message({content:'<dialog>本地隔离回复</dialog>',terminate:true});return {};
  }};
  const book=createBookService({dataDir:directory,runtime,channels:{send:async()=>({ok:true,messageId:`local-${step}`})}});
  t.after(async()=>{await book.close();await rm(directory,{recursive:true,force:true})});book.setSettings({toneEnabled:false,background:{diaryEnabled:false}});
  const conv=book.createConversation({kind:'direct',participantIds:['aiko'],channel:'onebot',channelTarget:{platform:'qq',kind:'private',targetId:'isolated',accountId:'test'},replyEnabled:true});
  for(const [sender,text] of [['coffee-contact','咖啡'],['tea-contact','茶'],['tea-contact','咖啡朋友']]){const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:`input-${step}`,sender:{id:sender,name:sender},text});assert.equal(result.runs[0].status,'completed',result.runs[0].error);}
  const items=book.listPersonProfiles({characterId:'aiko'}).items;
  assert.equal(items.find(item=>item.subject.id==='coffee-contact').profile,'偏好咖啡，使用手冲器具');
  assert.equal(items.find(item=>item.subject.id==='tea-contact').profile,'仍偏好茶，也讨论过咖啡朋友');
  assert.equal(observed.relatedProfiles[0].source,undefined);
});
