import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';
import {primaryUserSender} from '../src/core/primary-user-label.mjs';

const protocol={version:1,field:'administratorUid',scope:'character-account',managedBy:'host'};
async function fixture(t){
 const directory=await mkdtemp(path.join(tmpdir(),'suna-admin-fast-'));let router;
 const calls=[];
 const book=createBookService({dataDir:path.join(directory,'book'),channels:{isAdministrator:input=>router?.isAdministrator(input)??false},workerClient:{request:async request=>{calls.push(request);return {text:'<dialog>测试回复</dialog>'};}}});
 book.setSettings({background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
 class Host extends EventEmitter {listPlugins(){return [{id:'qq',platform:'qq',administratorProtocol:protocol,configSchema:{}}];}listConnections(){return [];}async createConnection(){}async close(){}}
 router=await createChannelRouter({dataDir:directory,host:new Host(),book,changed(){},log(){}});
 await router.create({accountId:'account',pluginId:'qq',characterId:'aiko'});
 await router.setAdministrator('account',{characterId:'aiko',administratorUid:'123456'});
 const group=()=>book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:false},channelTarget:{accountId:'account',platform:'qq',kind:'group',externalTargetId:'456789'}});
 const db=new DatabaseSync(path.join(directory,'book/book.sqlite'));
 t.after(async()=>{await router.close();await book.close();db.close();await rm(directory,{recursive:true,force:true});});
 return {directory,book,router,group,db,calls};
}

test('administrator projections use current Core role existence and never ask for the full book snapshot',async t=>{
 const f=await fixture(t),conv=f.group(),original=f.book.hasCharacter.bind(f.book);let existenceReads=0,snapshots=0;
 f.book.hasCharacter=id=>{existenceReads++;return original(id);};
 f.book.snapshot=()=>{snapshots++;throw new Error('FULL_BOOK_PROJECTION_FORBIDDEN');};
 for(let n=0;n<3000;n++){
  const sender=primaryUserSender({conversationId:conv.id,sender:{type:'human',id:'123456',source:'channel'}},{conversation:conv,character:{id:'aiko'},isAdministrator:input=>f.router.isAdministrator(input)});
  assert.equal(sender.label,'[主用户]');
 }
 assert.equal(snapshots,0);assert.equal(existenceReads,3000);
 assert.equal(f.router.permissionStatus({accountId:'account',characterId:'aiko'}).ready,true);
 await f.router.setAdministrator('account',{characterId:'aiko',administratorUid:''});
 assert.equal(f.router.isAdministrator({conversation:conv,character:{id:'aiko'},sender:{type:'human',id:'123456',source:'channel'}}),false);
 await f.router.setAdministrator('account',{characterId:'aiko',administratorUid:'123456'});
 f.db.prepare("DELETE FROM entities WHERE kind='character' AND id='aiko'").run();
 assert.equal(f.book.hasCharacter('aiko'),false);
 assert.equal(f.router.permissionStatus({accountId:'account',characterId:'aiko'}).reason,'character-unavailable');
 assert.equal(f.router.isAdministrator({conversation:conv,character:{id:'aiko'},sender:{type:'human',id:'123456',source:'channel'}}),false);
 assert.equal(snapshots,0);
});

test('a real Core Tone snapshot labels the current Channel history with bounded administrator lookups',async t=>{
 const f=await fixture(t),current=f.group(),other=f.group();
 const insert=f.db.prepare('INSERT INTO messages(id,conversation_id,sequence,payload) VALUES(?,?,?,?)');
 const count=1200;
 f.db.exec('BEGIN');
 try{for(const conv of [current,other])for(let index=1;index<=count/2;index++){
  const human=index%2===1,message={id:`${conv.id}:${index}`,conversationId:conv.id,sequence:index,role:human?'user':'assistant',sender:human?{type:'human',id:'123456',name:'用户',source:'channel'}:{type:'character',id:'aiko',name:'助手'},text:conv===other?'另一个群的独有消息':human?'测试问题':'测试回答',blocks:[],status:'delivered',createdAt:new Date(Date.UTC(2026,0,1,0,0,index)).toISOString()};
  insert.run(message.id,conv.id,index,JSON.stringify(message));
 }f.db.exec('COMMIT');}catch(error){f.db.exec('ROLLBACK');throw error;}
 const original=f.book.hasCharacter.bind(f.book);let existenceReads=0,snapshots=0;
 f.book.hasCharacter=id=>{existenceReads++;return original(id);};
 f.book.snapshot=()=>{snapshots++;throw new Error('FULL_BOOK_PROJECTION_FORBIDDEN');};
 const result=await f.book.runBackground({type:'tone',characterId:'aiko',conversationId:current.id,input:'<dialog>测试回复</dialog>',wait:true});
 assert.equal(result.status,'completed');assert.equal(result.result,'<dialog>测试回复</dialog>');assert.equal(result.fallback,undefined);
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].name,'tone');
 assert.ok(f.calls[0].messages.some(message=>message.content.includes('[主用户]')),'Tone receives server-projected primary user labels');
 assert.ok(f.calls[0].messages.every(message=>!message.content.includes('另一个群的独有消息')));
 assert.equal(snapshots,0);
 // Sender labels may be projected more than once over the same 32-row window.
 assert.ok(existenceReads>0&&existenceReads<=64,`Expected bounded administrator lookups for one Channel history, got ${existenceReads}`);
 t.diagnostic(`Administrator lookups: ${existenceReads} across ${count} seeded rows`);
});

test('Core role existence rejects absent/invalid ids and does not project or cache a role',async t=>{
 const f=await fixture(t);assert.equal(f.book.hasCharacter('aiko'),true);
 for(const id of ['missing','',null,undefined,123])assert.equal(f.book.hasCharacter(id),false);
 f.db.prepare("DELETE FROM entities WHERE kind='character' AND id='aiko'").run();assert.equal(f.book.hasCharacter('aiko'),false);
});
