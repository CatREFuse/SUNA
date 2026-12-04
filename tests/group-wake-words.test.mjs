import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {normalizeGroupWakeWords as normalize,matchingWakeCharacterIds as match} from '../src/core/group-wake-words.mjs';

test('wake words normalize literal comma lists with bounded Unicode words and ASCII case folding',()=>{
  assert.deepEqual(normalize(' 助手， AIKO,aiko, , .* '),['助手','AIKO','.*']);
  assert.deepEqual(normalize([]),[]);assert.deepEqual(normalize(''),[]);
  for(const value of [null,42,{},[{}],['bad\nword'],'x'.repeat(65),'x'.repeat(4097),Array.from({length:33},(_,i)=>String(i))])assert.throws(()=>normalize(value),{code:'INVALID_GROUP_WAKE_WORDS'});
  assert.equal(normalize('😀'.repeat(64))[0].length,128);
});
test('only top-level human group literal segments match without joining or nested CQ metadata',()=>{
  const base={conversation:{kind:'group',participantIds:['a']},characters:[{id:'a',groupWakeWords:['AIKO','.*','hello']}],textSegments:['say aIkO']};
  assert.deepEqual(match(base),['a']);assert.deepEqual(match({...base,textSegments:['aI','KO']}),[]);
  assert.deepEqual(match({...base,textSegments:['[CQ:image,file=AIKO]']}),[]);assert.deepEqual(match({...base,textSegments:['AI[CQ:image,file=x]KO']}),[]);
  assert.deepEqual(match({...base,textSegments:['anything']}),[]);assert.deepEqual(match({...base,textSegments:['literal .*']}),['a']);
  for(const patch of [{senderType:'character'},{sourceType:'plugin'},{conversation:{kind:'direct',participantIds:['a']}},{textSegments:[{text:'AIKO'}]}])assert.deepEqual(match({...base,...patch}),[]);
});
test('QQ speech can wake Mandarin homophones down to two syllables while typed Han keeps exact matching',()=>{
  const conversation={kind:'group',channel:'onebot',channelTarget:{platform:'qq'},participantIds:['plana','arona','aiko','short']};
  const characters=[{id:'plana',name:'同行者B'},{id:'arona',name:'同行者A'},{id:'aiko',name:'助手'},{id:'short',name:'喵'}];
  const base={conversation,characters};
  assert.deepEqual(match({...base,verifiedSpeech:true,speechSegments:['请普拉那、阿罗纳跟艾克听一下。苗。']}),['plana','arona','aiko']);
  assert.deepEqual(match({...base,textSegments:['请普拉那、阿罗纳跟艾克听一下。']}),[]);
  assert.deepEqual(match({...base,speechSegments:['请普拉那听一下。']}),[]);
  assert.deepEqual(match({...base,verifiedSpeech:true,speechSegments:['喵！']}),['short']);
  for(const speechSegments of [['普，拉那'],['普','拉那'],['普[CQ:record,name=x]拉那'],['普8拉那']]){
    assert.deepEqual(match({...base,verifiedSpeech:true,speechSegments}),[]);
  }
});
test('written pinyin accepts toned, spaced, or whole compact tokens with Mandarin ü and v equivalence',()=>{
  const base={conversation:{kind:'group',participantIds:['a','b','c']},characters:[{id:'a',name:'同行者B'},{id:'b',name:'女娲'},{id:'c',groupWakeWords:['ā luó nà']}]};
  assert.deepEqual(match({...base,textSegments:["请 PǓ LĀ NÀ 和 NU\u0308\u030c WA，还有 A'LUO'NA 看一下"]}),['a','b','c']);
  assert.deepEqual(match({...base,textSegments:['PULANA NVWA ALUONA']}),['a','b','c']);
  assert.deepEqual(match({...base,textSegments:['prepulana, pulana2, _nvwa, A LUO NANA, pu', 'la na']}),[]);
  assert.deepEqual(match({...base,textSegments:['[CQ:text,text=pulana]']}),[]);
  for(const sourceType of ['plugin','hook-message','ttm','system'])assert.deepEqual(match({...base,textSegments:['pulana'],sourceType}),[]);
  assert.deepEqual(match({...base,textSegments:['pulana'],senderType:'character'}),[]);
});
test('an exact role suppresses its confusable phonetic alternative while other names can also wake',()=>{
  const base={conversation:{kind:'group',channel:'onebot',channelTarget:{platform:'qq'},participantIds:['a','b','c']},characters:[
    {id:'a',name:'同行者B'},{id:'b',name:'普拉那'},{id:'c',groupWakeWords:['ā luó nà']},
  ],verifiedSpeech:true};
  assert.deepEqual(match({...base,speechSegments:['普拉那，请叫一下阿罗纳。']}),['b','c']);
  assert.deepEqual(match({...base,speechSegments:['同行者B、普拉那。']}),['a','b']);
});
async function fixture(t){const dir=await mkdtemp(path.join(tmpdir(),'suna-wake-')),calls=[];const book=createBookService({dataDir:dir,runtime:{run:async args=>{calls.push(args.character.id);await args.tools.no_reply({});}}});book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});t.after(async()=>{await book.close();await rm(dir,{recursive:true,force:true});});return {book,calls};}
test('character wake configuration supports CAS, clear and projection defaults without persona changes',async t=>{
 const {book}=await fixture(t);const original=book.snapshot().characters.find(c=>c.id==='aiko');assert.deepEqual(original.groupWakeWords,[]);
 const updated=book.updateCharacter('aiko',{groupWakeWords:['AIKO','aiko']},{expectedVersion:original.version});assert.deepEqual(updated.groupWakeWords,['AIKO']);assert.equal(updated.personaVersion,original.personaVersion);
 assert.throws(()=>book.updateCharacter('aiko',{groupWakeWords:[]},{expectedVersion:original.version}),{code:'VERSION_CONFLICT'});
 assert.throws(()=>book.updateCharacter('aiko',{groupWakeWords:null}),{code:'INVALID_GROUP_WAKE_WORDS'});
 assert.deepEqual(book.updateCharacter('aiko',{groupWakeWords:[]}).groupWakeWords,[]);
 assert.deepEqual(book.createCharacter({name:'new',groupWakeWords:'Hey，hey'}).groupWakeWords,['Hey']);
});
test('group wake becomes one direct run per role; mention and duplicate events never rerun it',async t=>{
 const {book,calls}=await fixture(t);book.updateCharacter('aiko',{groupWakeWords:['AIKO','助手']});const b=book.createCharacter({name:'B',groupWakeWords:['other']});
 const conv=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko',b.id],replyEnabled:true,scheduler:{enabled:false},channelTarget:{platform:'qq',targetId:'wake-group'}});
 const input={conversationId:conv.id,messageId:'one',text:'aiko 助手',topLevelTextSegments:['aiko 助手'],sender:{id:'human'},mentionIds:['aiko'],wakeCharacterIds:[b.id]};
 const result=await book.ingestChannelEvent(input);assert.deepEqual(calls,['aiko']);assert.deepEqual(result.message.wakeCharacterIds,['aiko']);assert.deepEqual(result.message.mentionIds,['aiko']);assert.equal(result.runs.length,1);assert.equal(result.runs[0].route,'direct');
 book.updateCharacter(b.id,{groupWakeWords:['aiko']});await book.ingestChannelEvent(input);assert.deepEqual(calls,['aiko']);
 const unmatched=await book.ingestChannelEvent({...input,messageId:'nested',text:'aiko',topLevelTextSegments:[],mentionIds:[]});assert.deepEqual(unmatched.message.wakeCharacterIds,[]);assert.deepEqual(calls,['aiko']);
 book.updateConversation(conv.id,{replyEnabled:false});await book.ingestChannelEvent({...input,messageId:'disabled'});assert.deepEqual(calls,['aiko']);
});
test('local group input wakes independently but private chats retain their original direct behavior',async t=>{
 const {book,calls}=await fixture(t);book.updateCharacter('aiko',{groupWakeWords:['hey']});const b=book.createCharacter({name:'B'});
 const conv=book.createConversation({kind:'group',participantIds:['aiko',b.id],scheduler:{enabled:false}});
 const result=await book.sendMessage({conversationId:conv.id,text:'HEY there',requestId:'once'});assert.deepEqual(result.message.wakeCharacterIds,['aiko']);assert.deepEqual(calls,['aiko']);
 await book.sendMessage({conversationId:conv.id,text:'HEY there',requestId:'once'});assert.deepEqual(calls,['aiko']);
 const direct=book.createConversation({kind:'direct',participantIds:[b.id]});const sent=await book.sendMessage({conversationId:direct.id,text:'hey'});assert.deepEqual(sent.message.wakeCharacterIds,[]);assert.deepEqual(calls,['aiko',b.id]);
});
test('frozen eligibility, disabled dispatch and role echoes cannot be bypassed by matching text',async t=>{
 const {book,calls}=await fixture(t);book.updateCharacter('aiko',{groupWakeWords:['hey'],accounts:[{channel:'onebot',platform:'qq',userId:'1001'}]});
 const conv=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:false},channelTarget:{platform:'qq',targetId:'wake-denied'}});
 const base={conversationId:conv.id,text:'hey',topLevelTextSegments:['hey'],sender:{id:'human'}};
 await book.ingestChannelEvent({...base,messageId:'denied',roleEligibility:{aiko:false}});
 await book.ingestChannelEvent({...base,messageId:'dispatch-off',dispatch:false});
 const echo=await book.ingestChannelEvent({...base,messageId:'role-echo',sender:{id:'1001'}});assert.deepEqual(echo.message.wakeCharacterIds,[]);
 await book.ingestChannelEvent({...base,messageId:'denied',roleEligibility:{aiko:true}});assert.deepEqual(calls,[]);
});
test('a prior event without a wake match never gains one through configuration edits or receipt repair',async t=>{
 const {book,calls}=await fixture(t);const conv=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:false},channelTarget:{platform:'qq',targetId:'wake-old'}});
 const base={conversationId:conv.id,messageId:'old',text:'hey',topLevelTextSegments:['hey'],sender:{id:'human'}};
 await book.ingestChannelEvent(base);book.updateCharacter('aiko',{groupWakeWords:['hey']});const duplicate=await book.ingestChannelEvent({...base,wakeCharacterIds:['aiko']});assert.deepEqual(duplicate.runs,[]);assert.deepEqual(calls,[]);assert.deepEqual(book.snapshot().messages.find(m=>m.externalId==='old').wakeCharacterIds,[]);
});
