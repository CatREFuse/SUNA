import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';

test('real-time Tone renders this conversation without parsing other timelines or unrelated memories',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'suna-realtime-snapshot-')),requests=[];
  const input='<dialog>synthetic response</dialog>';
  const book=createBookService({dataDir:dir,workerClient:{async request(args){requests.push(args);return {text:args.name==='env_update'?JSON.stringify({description:'测试环境'}):input};}}});
  const db=new DatabaseSync(path.join(dir,'book.sqlite'));
  t.after(async()=>{db.close();await book.close();await rm(dir,{recursive:true,force:true});});
  const other=book.createConversation({kind:'group',participantIds:['aiko'],title:'Other'});
  const insert=db.prepare('INSERT INTO messages VALUES(?,?,?,?)');
  for(const conv of ['welcome',other.id])for(let i=0;i<40;i++){
    const id=conv+i,role=i%2?'assistant':'user',text=(conv==='welcome'?'local turn ':'unrelated-history-marker ')+i;
    insert.run(id,conv,i+1,JSON.stringify({id,sequence:i+1,conversationId:conv,role,sender:{type:i%2?'character':'human',id:i%2?'aiko':'user'},status:'delivered',text,createdAt:new Date(i*1000).toISOString()}));
  }
  const parse=JSON.parse;let unrelated=0;
  JSON.parse=(s,...args)=>{if(typeof s==='string'&&s.includes('unrelated-history-marker'))unrelated++;return parse(s,...args);};
  let result;
  try{result=await book.runBackground({characterId:'aiko',conversationId:'welcome',name:'tone',input,wait:true});}finally{JSON.parse=parse;}
  assert.equal(result.status,'completed');assert.equal(requests.length,1);assert.equal(unrelated,0);
  const rendered=JSON.stringify(requests[0].messages);
  assert.match(rendered,/local turn 37/);assert.doesNotMatch(rendered,/local turn 1\D|unrelated-history-marker/);
  assert.ok(Buffer.byteLength(db.prepare("select payload from entities where kind='worker-task' and id=?").get(result.id).payload)<5120);

  // The built-in environment template uses the role's working memory and all
  // of the established recent_messages window, not the Tone page size.
  const memory={id:'working',characterId:'aiko',text:'environment-memory-marker'};
  db.prepare("INSERT INTO entities VALUES('memory',?,1,?)").run(memory.id,JSON.stringify(memory));
  const accepted=await book.runBackground({characterId:'aiko',conversationId:'welcome',name:'env_update',input:'environment'});
  for(let i=0;i<100&&!requests.some(r=>r.name==='env_update');i++)await new Promise(resolve=>setTimeout(resolve,10));
  const env=JSON.stringify(requests.find(r=>r.name==='env_update')?.messages);
  assert.match(env,/local turn 0/);assert.match(env,/local turn 39/);assert.match(env,/environment-memory-marker/);
  assert.doesNotMatch(env,/unrelated-history-marker/);
  assert.ok(accepted.task_id);

  for(let i=40;i<110;i++){
    const role=i===109?'user':'assistant',id='long'+i;
    insert.run(id,'welcome',i+1,JSON.stringify({id,sequence:i+1,conversationId:'welcome',role,sender:{type:role==='user'?'human':'character',id:role==='user'?'user':'aiko'},status:'delivered',text:'long bubble '+i,createdAt:new Date(i*1000).toISOString()}));
  }
  await book.runBackground({characterId:'aiko',conversationId:'welcome',name:'tone',input,wait:true});
  const longInput=JSON.stringify(requests.at(-1).messages);
  assert.match(longInput,/local turn 34/);assert.match(longInput,/long bubble 108/);
  assert.doesNotMatch(longInput,/local turn 32/);

  book.setSettings({developerMode:true});
  const base=book.snapshot().prompts.find(p=>p.scope==='worker'&&p.name==='tone'&&!p.characterId);
  for(const [variable,expected] of [['recent_messages',/local turn 10/],['source_messages',/unrelated-history-marker/]]){
    const template=JSON.parse(base.content);template.messages=[{role:'user',content:'{{'+variable+'}} {{worker_input}}'}];
    book.savePromptDraft({scope:'worker',name:'tone',characterId:'aiko',content:JSON.stringify(template)});
    book.publishPrompt({scope:'worker',name:'tone',characterId:'aiko'});
    const updated=await book.runBackground({characterId:'aiko',conversationId:'welcome',name:'tone',input,wait:true});
    assert.equal(updated.status,'completed');assert.match(JSON.stringify(requests.at(-1).messages),expected);
  }
});
