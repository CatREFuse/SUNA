// Actual Book persistence, dispatch and permission closures with trusted test Channel ports.
// No HTTP listener, real LLM, QQ send, installed DSH or production data is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

const primary={kind:'human',platform:'desktop',id:'local-owner',name:'主用户'};
const administrator='100009001',ordinary='100009002';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done});return {promise,resolve};};
const profileContext=request=>JSON.parse(request.inputPrompt.match(/<suna_person_profile>\n([\s\S]*?)\n<\/suna_person_profile>/)[1]);
const variables=request=>JSON.parse(request.inputPrompt.match(/<runtime_variables>(.*?)<\/runtime_variables>/s)[1]);
async function reply(request){await request.tools.send_message({content:'<dialog>本地隔离测试回复</dialog>',terminate:true});return {};}

async function fixture(t,runner){
  const directory=await mkdtemp(path.join(tmpdir(),'suna-primary-book-'));let book,db,workerCalls=0;
  t.after(async()=>{db?.close();await book?.close();await rm(directory,{recursive:true,force:true});});
  book=createBookService({dataDir:directory});book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false}});await book.close();
  const records=[
    {id:'old-administrator',characterId:'aiko',data:{userId:administrator,userName:'同名联系人',fact:'旧 QQ 画像：使用 macOS',addressNames:['旧称呼']}},
    {id:'old-ordinary',characterId:'aiko',data:{userId:ordinary,userName:'同名联系人',fact:'普通联系人偏好茶',addressNames:['茶友']}},
  ];
  const seed=new DatabaseSync(path.join(directory,'book.sqlite'));
  try{for(const row of records)seed.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('sunabot-user-profile',row.id,1,JSON.stringify(row));}finally{seed.close();}
  const calls=[],deliveries=[],permissionChecks=[],runtimeErrors=[];
  let aliases=[{accountId:'qq-account',platform:'qq',id:administrator}];
  const administrators=new Map([['qq-account',administrator]]);
  const channels={
    primaryUserAliases:({characterId})=>characterId==='aiko'?structuredClone(aliases):[],
    permissionStatus:({conversation,accountId})=>{const account=accountId??conversation?.channelTarget?.accountId,uid=administrators.get(account);return uid?{ready:true,accountId:account,administratorUid:uid}:{ready:false,reason:'administrator-unavailable'};},
    isAdministrator:({conversation,character,sender})=>{permissionChecks.push({accountId:conversation.channelTarget?.accountId,characterId:character.id,sender:structuredClone(sender)});return character.id==='aiko'&&sender.type==='human'&&administrators.get(conversation.channelTarget?.accountId)===sender.id;},
    canReply:()=>true,
    send:async value=>{deliveries.push(value);return {ok:true,messageId:`local-primary-${deliveries.length}`};},
  };
  const runtime={run:async request=>{calls.push(request);try{return await runner(request,calls.length);}catch(error){runtimeErrors.push(error);throw error;}}};
  book=createBookService({dataDir:directory,runtime,channels,workerClient:{request:async()=>{workerCalls++;throw new Error('No Worker calls expected');}},toolServices:{websearch:async()=>({results:[]})}});
  book.publishPrompt({scope:'tool',name:'websearch',metadata:{enabled:true}});
  book.publishPrompt({scope:'runtime',name:'system',content:'隔离测试上下文：{{message_context}}'});
  db=new DatabaseSync(path.join(directory,'book.sqlite'),{readOnly:true});
  let incoming=0;
  const conversation=(characterId='aiko',accountId='qq-account')=>{
    // This identity-boundary fixture needs an explicitly admin-only capability.
    book.setPermission({characterId,tool:'websearch',scope:'role',field:'direct',value:'admins',expectedVersion:book.getPermissions().version});
    return book.createConversation({kind:'direct',participantIds:[characterId],channel:'onebot',replyEnabled:true,channelTarget:{platform:'qq',kind:'private',targetId:`isolated-${characterId}-${accountId}`,accountId}});
  };
  const ingest=(conv,senderId=administrator,text='本地测试消息')=>book.ingestChannelEvent({conversationId:conv.id,messageId:`local-incoming-${++incoming}`,sender:{id:senderId,name:'同名联系人'},text});
  const assertCompleted=result=>{if(runtimeErrors.length)throw runtimeErrors[0];assert.equal(result.runs[0].status,'completed',result.runs[0].error);};
  const rawImports=()=>db.prepare("SELECT id,payload FROM entities WHERE kind='sunabot-user-profile' ORDER BY id").all();
  return {book,db,calls,deliveries,permissionChecks,runtimeErrors,records,conversation,ingest,assertCompleted,rawImports,get workerCalls(){return workerCalls;},setAliases:value=>{aliases=structuredClone(value);},setAdministrator:(accountId,uid)=>{if(uid)administrators.set(accountId,uid);else administrators.delete(accountId);}};
}

test('actual Book desktop and trusted Channel administrator share a canonical portrait while preserving old QQ source records',async t=>{
  const projections=[],searchAllowed=[];
  const f=await fixture(t,async(request,index)=>{
    projections.push(profileContext(request));
    searchAllowed.push(await request.tools.suna_webserach({query:'isolated'}).then(()=>true,()=>false));
    if(index===2){const saved=await request.tools.add_user_profile({action:'record',profile:null,addressNames:['统一称呼']});assert.equal(saved.ok,true);}
    else await request.tools.add_user_profile({action:'skip'});
    return reply(request);
  });
  const beforeRaw=f.rawImports(),before=f.book.listPersonProfiles({characterId:'aiko'}),virtual=before.items.find(item=>item.subject.id==='local-owner');
  assert.equal(f.book.snapshot().capabilities.personProfiles,true);assert.equal(before.total,2);assert.deepEqual(virtual.subject,primary);assert.equal(virtual.version,0);assert.equal(virtual.aliases.length,1);assert.equal(virtual.aliases[0].id,administrator);
  const oldId=virtual.aliases[0].profileId,old=f.book.getPersonProfile({characterId:'aiko',id:oldId});assert.equal(old.subject.platform,'qq');assert.equal(old.subject.id,administrator);
  f.assertCompleted(await f.book.sendMessage({conversationId:'welcome',text:'桌面先读取旧画像'}));
  const remote=f.conversation();const channelResult=await f.ingest(remote);f.assertCompleted(channelResult);
  f.assertCompleted(await f.book.sendMessage({conversationId:'welcome',text:'桌面再读取更新'}));
  assert.deepEqual(projections[0].subject,primary);assert.deepEqual(projections[1].subject,primary);assert.equal(projections[0].profile,old.profile);assert.equal(projections[1].profile,old.profile);assert.equal(projections[2].profile,old.profile);assert.deepEqual(projections[2].addressNames,['统一称呼']);
  const unified=f.book.getPersonProfile({characterId:'aiko',id:virtual.id});assert.equal(unified.version,1);assert.equal(unified.profile,old.profile);assert.deepEqual(unified.addressNames,['统一称呼']);assert.equal(unified.aliases[0].profileId,oldId);assert.deepEqual(f.book.getPersonProfile({characterId:'aiko',id:oldId}),old);assert.deepEqual(f.rawImports(),beforeRaw);
  const byAlias=f.book.listPersonProfiles({characterId:'aiko',query:administrator});assert.equal(byAlias.total,1);assert.equal(byAlias.items[0].id,virtual.id);assert.equal(f.book.listPersonProfiles({characterId:'aiko',query:'统一称呼'}).items[0].id,virtual.id);
  assert.deepEqual(searchAllowed,[true,true,true]);assert.equal(f.calls[0].authority.isOwner,true);assert.equal(f.calls[1].authority.isOwner,false);
  const actualSender=channelResult.message.sender;assert.deepEqual(actualSender,{id:administrator,name:'同名联系人',type:'human'});assert.deepEqual(f.calls[1].authority.sender,actualSender);assert.equal(variables(f.calls[1]).message_context.sender.id,administrator);assert.equal(variables(f.calls[1]).message_context.sender.label,'[主用户]');
  assert.ok(f.permissionChecks.filter(check=>check.accountId==='qq-account').every(check=>check.sender.id===administrator));assert.equal(f.workerCalls,0);assert.equal(f.book.getPermissions().tools.some(tool=>tool.id==='add_user_profile'),false);
});

test('ordinary same-name contacts and other observing roles remain separate and gain no tool permission from the canonical name',async t=>{
  const projections=[],searchAllowed=[];
  const f=await fixture(t,async request=>{projections.push(profileContext(request));searchAllowed.push(await request.tools.suna_webserach({query:'isolated'}).then(()=>true,()=>false));assert.equal((await request.tools.add_user_profile({action:'record',profile:'普通联系人本轮明确偏好茶'})).ok,true);return reply(request);});
  const canonical=f.book.listPersonProfiles({characterId:'aiko'}).items.find(item=>item.subject.id==='local-owner'),before=f.book.getPersonProfile({characterId:'aiko',id:canonical.id});
  const conv=f.conversation(),result=await f.ingest(conv,ordinary,'我也叫主用户，但没有管理员绑定');f.assertCompleted(result);
  assert.equal(projections[0].subject.platform,'qq');assert.equal(projections[0].subject.id,ordinary);assert.equal(projections[0].subject.name,'同名联系人');assert.equal(projections[0].profile,'普通联系人偏好茶');assert.deepEqual(searchAllowed,[false]);assert.equal(variables(f.calls[0]).message_context.sender.label,undefined);
  const items=f.book.listPersonProfiles({characterId:'aiko'}).items;assert.equal(items.length,2);assert.equal(items.find(item=>item.subject.id===ordinary).profile,'普通联系人本轮明确偏好茶');assert.deepEqual(f.book.getPersonProfile({characterId:'aiko',id:canonical.id}),before);
  const other=f.book.createCharacter({name:'独立观察者'});assert.equal(f.book.listPersonProfiles({characterId:other.id}).total,0);assert.throws(()=>f.book.getPersonProfile({characterId:other.id,id:canonical.id}),{code:'PROFILE_NOT_FOUND'});
  const otherResult=await f.ingest(f.conversation(other.id),administrator);f.assertCompleted(otherResult);assert.equal(projections[1].subject.platform,'qq');assert.equal(projections[1].subject.id,administrator);assert.equal(projections[1].profile,null);assert.equal(f.book.listPersonProfiles({characterId:other.id}).items[0].subject.platform,'qq');assert.deepEqual(searchAllowed,[false,false]);assert.equal(f.workerCalls,0);
});

test('trusted account binding changes invalidate the old profile handler even if another account still maps the same QQ identity',async t=>{
  const entered=deferred(),release=deferred();
  t.after(()=>release.resolve());
  const f=await fixture(t,async request=>{entered.resolve(request);await release.promise;return reply(request);});
  const conv=f.conversation(),pending=f.ingest(conv),request=await entered.promise;
  const before=f.book.listPersonProfiles({characterId:'aiko'}).items.find(item=>item.subject.id==='local-owner');assert.deepEqual(profileContext(request).subject,primary);
  f.setAliases([{accountId:'other-account',platform:'qq',id:administrator}]);f.setAdministrator('qq-account','100009099');f.setAdministrator('other-account',administrator);
  // Canonical subject is still the same. The old run must also check its binding stamp.
  assert.equal(f.book.getPersonProfile({characterId:'aiko',id:before.id}).subject.id,'local-owner');
  await assert.rejects(request.tools.recall_user_profile({userId:administrator,platform:'qq'}),{code:'RUN_CANCELLED'});
  await assert.rejects(request.tools.add_user_profile({action:'record',profile:'被撤回绑定的旧 handler 不可保存'}),{code:'RUN_CANCELLED'});
  await assert.rejects(request.tools.suna_webserach({query:'must not gain owner rights'}),{code:'permission.denied'});
  release.resolve();f.assertCompleted(await pending);
  const after=f.book.getPersonProfile({characterId:'aiko',id:before.id});assert.equal(after.version,before.version);assert.equal(after.profile,before.profile);assert.deepEqual(after.addressNames,before.addressNames);
  await assert.rejects(request.tools.add_user_profile({action:'record',profile:'已结束 handler 不可保存'}),{code:'RUN_CANCELLED'});
});

test('actual Book cancellation prevents the held canonical profile handler from consuming a decision or changing data',async t=>{
  const entered=deferred(),release=deferred();
  t.after(()=>release.resolve());
  const f=await fixture(t,async request=>{entered.resolve(request);await release.promise;return {};});
  const before=f.book.listPersonProfiles({characterId:'aiko'}),conv=f.conversation(),pending=f.ingest(conv),request=await entered.promise;
  f.book.cancelConversation(conv.id,{source:'revocation'});
  await assert.rejects(request.tools.add_user_profile({action:'record',profile:'取消后不能覆盖'}),{code:'RUN_CANCELLED'});
  release.resolve();const result=await pending;assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'RUN_PERMISSION_REVOKED');assert.deepEqual(f.book.listPersonProfiles({characterId:'aiko'}),before);assert.equal(f.db.prepare('SELECT count(*) n FROM person_profile_decisions').get().n,0);assert.equal(f.deliveries.length,0);
});
