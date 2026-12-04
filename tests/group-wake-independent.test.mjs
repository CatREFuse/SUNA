import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

async function fixture(t,{channels={}}={}){
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'wake-independent-')),runs=[];
  const book=createBookService({dataDir,channels,runtime:{run:async request=>{runs.push(request);await request.tools.no_reply({reason:'isolated fixture'});}}});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false},groupScheduler:{enabled:false,maxAutoTurns:0}});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  const stored=()=>{const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});try{return db.prepare("SELECT payload FROM entities WHERE kind='character' AND id='aiko'").get().payload;}finally{db.close();}};
  return {book,runs,stored};
}

test('independent wake: legacy reads do not migrate; invalid config and stale CAS cannot partially change persona or other settings',async t=>{
  const {book,stored}=await fixture(t);const raw=stored();
  assert.equal(Object.hasOwn(JSON.parse(raw),'groupWakeWords'),false);
  assert.deepEqual(book.snapshot().characters.find(c=>c.id==='aiko').groupWakeWords,[]);assert.equal(stored(),raw);
  const original=book.snapshot().characters.find(c=>c.id==='aiko');
  for(const groupWakeWords of [null,{},7,[true],['valid',null],Array.from({length:33},(_,i)=>'w'+i),'😀'.repeat(65),'x'.repeat(4097),'valid\u0000']){
    assert.throws(()=>book.updateCharacter('aiko',{groupWakeWords,persona:'must-not-save',toneEnabled:false},{expectedVersion:original.version}),{code:'INVALID_GROUP_WAKE_WORDS'});
    assert.equal(stored(),raw);
  }
  const updated=book.updateCharacter('aiko',{groupWakeWords:'Hello，hello, 😀'+', ,'} ,{expectedVersion:original.version});
  assert.deepEqual(updated.groupWakeWords,['Hello','😀']);assert.equal(updated.persona,original.persona);assert.equal(updated.personaVersion,original.personaVersion);
  const after=stored();assert.throws(()=>book.updateCharacter('aiko',{groupWakeWords:[],persona:'stale'},{expectedVersion:original.version}),{code:'VERSION_CONFLICT'});assert.equal(stored(),after);
  const max=book.updateCharacter('aiko',{groupWakeWords:['😀'.repeat(64)]},{expectedVersion:updated.version});assert.equal([...max.groupWakeWords[0]].length,64);
});

test('independent wake: overlap wakes each permitted role once and never upgrades a frozen account lease',async t=>{
  let leaseValid=true;
  const {book,runs}=await fixture(t,{channels:{canReply:({replyLease})=>leaseValid&&replyLease?.revision===7}});
  book.updateCharacter('aiko',{groupWakeWords:['ANA']});const b=book.createCharacter({name:'Other role',groupWakeWords:['plana']});
  const c=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko',b.id],replyEnabled:true,scheduler:{enabled:false},channelTarget:{platform:'qq',kind:'group',accountId:'fixture-account',targetId:'fixture-group'}});
  const input={conversationId:c.id,messageId:'overlap',text:'PLANA',topLevelTextSegments:['PLANA'],sender:{id:'human'},mentionIds:['aiko'],roleEligibility:{aiko:true,[b.id]:true},replyLeases:{aiko:{revision:7},[b.id]:{revision:7}}};
  const result=await book.ingestChannelEvent(input);
  assert.equal(runs.length,2);assert.ok(result.runs.every(run=>run.route==='direct'));
  assert.deepEqual(new Set(runs.map(run=>run.character.id)),new Set(['aiko',b.id]));
  assert.deepEqual(result.message.mentionIds,['aiko']);assert.deepEqual(result.message.wakeCharacterIds,['aiko',b.id]);
  leaseValid=false;await book.ingestChannelEvent({...input,messageId:'expired'});assert.equal(runs.length,2);
  leaseValid=true;await book.ingestChannelEvent({...input,messageId:'expired',replyLeases:{aiko:{revision:8},[b.id]:{revision:8}}});assert.equal(runs.length,2);
  book.updateCharacter(b.id,{groupWakeWords:[]});await book.ingestChannelEvent(input);assert.equal(runs.length,2);
});

test('independent wake: expanded-only text, CQ metadata and separate segments cannot become a human top-level match',async t=>{
  const {book,runs}=await fixture(t);book.updateCharacter('aiko',{groupWakeWords:['hello']});
  const c=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:false},channelTarget:{platform:'qq',kind:'group',targetId:'isolated'}});
  for(const [i,topLevelTextSegments]of [[],['he','llo'],['[CQ:json,data=hello]'],['he[CQ:image,file=x]llo']].entries()){
    const result=await book.ingestChannelEvent({conversationId:c.id,messageId:'not-top-'+i,text:'expanded nested hello',topLevelTextSegments,sender:{id:'human'}});
    assert.deepEqual(result.message.wakeCharacterIds,[]);
  }
  assert.equal(runs.length,0);
  await book.ingestChannelEvent({conversationId:c.id,messageId:'top',text:'hello',topLevelTextSegments:['say HeLLo now'],sender:{id:'human'}});
  assert.equal(runs.length,1);
});
