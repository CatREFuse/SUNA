import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {createChannelRouter} from '../src/server/channel-router.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {supportsAdministratorProtocol} from '../src/channels/archive.mjs';
const protocol={version:1,field:'administratorUid',scope:'character-account',managedBy:'host'};
async function fixture(t){
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-channel-admin-')),revoked=[];
 class Host extends EventEmitter {definitions=[{id:'qq',platform:'qq',administratorProtocol:protocol,configSchema:{token:{type:'secret'}}},{id:'legacy',platform:'qq',configSchema:{}},{id:'other',platform:'test',administratorProtocol:protocol,configSchema:{}}];configs=[];listPlugins(){return this.definitions;}listConnections(){return [];}async createConnection(input){this.configs.push(structuredClone(input.config));}async removeConnection(){}async close(){}}
 const host=new Host(),book=createBookService({dataDir:path.join(dataDir,'book')}),other=book.createCharacter({name:'Other'});
 const router=await createChannelRouter({dataDir,host,book,changed(){},log(){},onPermissionsChanged:value=>revoked.push(value)});
 t.after(async()=>{await router.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
 await router.create({accountId:'a',pluginId:'qq',characterId:'aiko'});await router.create({accountId:'b',pluginId:'qq',characterId:other.id});
 revoked.length=0;
 const conv={id:'g',channel:'onebot',kind:'group',participantIds:['aiko',other.id],channelTarget:{kind:'group',platform:'qq',accountId:'a'}};
 return {dataDir,router,host,book,other,conv,revoked};
}
test('single administrator protocol validates exact capability contract',()=>{
 assert.equal(supportsAdministratorProtocol({administratorProtocol:protocol}),true);
 for(const value of [undefined,{},[],{...protocol,version:2},{...protocol,field:'administratorUids'},{...protocol,managedBy:'adapter'},{...protocol,scope:'global'},{...protocol,extra:true}])assert.equal(supportsAdministratorProtocol({administratorProtocol:value}),false);
});

test('confirmed administrator save persists independently of adapter status and survives router reload',async t=>{
 const {dataDir,router,host,book}=await fixture(t);
 const saved=await router.setAdministrator('a',{characterId:'aiko',administratorUid:'234567'});
 assert.equal(saved.administratorUid,'234567');
 const persisted=JSON.parse(await readFile(path.join(dataDir,'channels/accounts.json'),'utf8'));
 assert.equal(persisted.accounts.find(account=>account.accountId==='a').administratorUid,'234567');
 await router.close();
 const reloaded=await createChannelRouter({dataDir,host,book,changed(){},log(){}});
 try{assert.equal(reloaded.list().connections.find(account=>account.accountId==='a').administratorUid,'234567');assert.equal(reloaded.permissionStatus({accountId:'a',characterId:'aiko'}).ready,true);}finally{await reloaded.close();}
});
test('administrator is host-owned, role/account scoped, live and fail-closed',async t=>{
 const {router,conv,other,host,revoked}=await fixture(t),character={id:'aiko'},sender={type:'human',id:'123456'};
 assert.equal(router.permissionStatus({accountId:'a',characterId:'aiko'}).reason,'administrator-missing');
 await router.setAdministrator('a',{characterId:'aiko',administratorUid:' 123456 '});
 assert.equal(router.isAdministrator({conversation:conv,character,sender}),true);assert.deepEqual(revoked,[{accountId:'a',characterId:'aiko'}]);
 assert.equal(router.list().connections.find(a=>a.accountId==='a').administratorUid,'123456');assert.equal(router.list().connections.find(a=>a.accountId==='a').administratorStatus.ready,true);
 for(const bad of [{type:'human',id:'999999',role:'admin',name:'123456'},{type:'character',id:'123456'},{type:'human',id:'123456',automatic:true},{type:'human',id:'123456',source:'desktop'},{id:'123456'},null])assert.equal(router.isAdministrator({conversation:conv,character,sender:bad}),false);
 assert.equal(router.isAdministrator({conversation:conv,character:{id:other.id},sender}),false,'another role does not borrow account A admins');
 await router.setAdministrator('b',{characterId:other.id,administratorUid:'234567'});assert.equal(router.isAdministrator({conversation:conv,character:{id:other.id},sender:{type:'human',id:'234567'}}),true,'shared group unique role B account is explicit');
 await router.create({accountId:'b2',pluginId:'qq',characterId:other.id});assert.equal(router.permissionStatus({conversation:conv,character:{id:other.id}}).reason,'account-ambiguous');
 assert.equal(router.isAdministrator({conversation:{...conv,channelTarget:{...conv.channelTarget,kind:'private'}},character:{id:other.id},sender:{type:'human',id:'234567'}}),false,'private routing never borrows a different role account');
 assert.equal(router.permissionStatus({conversation:{...conv,channelTarget:{...conv.channelTarget,accountId:'unknown'}},character}).ready,false);
 await router.setAdministrator('a',{characterId:'aiko',administratorUid:''});assert.equal(router.isAdministrator({conversation:conv,character,sender}),false);
 assert.ok(host.configs.every(config=>!Object.hasOwn(config,'administratorUid')),'adapter config never receives administrator identity');
});
test('UID syntax, stale edits, unsupported plugins and remote connector patches cannot grant authority',async t=>{
 const {router,other,dataDir,revoked}=await fixture(t);
 for(const uid of ['1234','1'.repeat(21),'12345\n67890','12345,67890','<script>',123456,['123456']])await assert.rejects(router.setAdministrator('a',{characterId:'aiko',administratorUid:uid}),error=>error.code==='CHANNEL_ADMINISTRATOR_INVALID');
 await router.create({accountId:'old',pluginId:'legacy',characterId:'aiko'});assert.equal(router.permissionStatus({accountId:'old',characterId:'aiko'}).reason,'protocol-unsupported');await assert.rejects(router.setAdministrator('old',{characterId:'aiko',administratorUid:'123456'}),error=>error.code==='CHANNEL_ADMINISTRATOR_UNSUPPORTED');
 await router.saveConfig('a',{administratorUid:'123456',administratorUids:['123456']});assert.equal(router.permissionStatus({accountId:'a',characterId:'aiko'}).ready,false);assert.equal(router.list().connections.find(a=>a.accountId==='a').config.administratorUid,undefined);
 await router.update('a',{administratorUid:'123456',config:{administratorUid:'123456'}});assert.equal(router.permissionStatus({accountId:'a',characterId:'aiko'}).ready,false);
 await router.setAdministrator('a',{characterId:'aiko',administratorUid:'123456'});await router.update('a',{characterId:other.id});assert.equal(router.permissionStatus({accountId:'a',characterId:other.id}).reason,'administrator-missing');
 await assert.rejects(router.setAdministrator('a',{characterId:'aiko',administratorUid:'123456'}),error=>error.code==='CHANNEL_ACCOUNT_CHANGED');
 assert.ok(revoked.some(item=>item.accountId==='a'&&item.characterId===other.id));
 const persisted=JSON.parse(await readFile(path.join(dataDir,'channels/accounts.json'),'utf8')).accounts.find(a=>a.accountId==='a');assert.equal(persisted.administratorUid,'');assert.equal(Object.hasOwn(persisted.config,'administratorUid'),false);
 await router.create({accountId:'generic',pluginId:'other',characterId:'aiko'});await router.setAdministrator('generic',{characterId:'aiko',administratorUid:'name:abc_@-1.test'});assert.equal(router.permissionStatus({accountId:'generic',characterId:'aiko'}).ready,true);
 await router.remove('generic');assert.deepEqual(revoked.at(-1),{accountId:'generic',characterId:'aiko'});
});

test('deleting shared group origin invalidates another role active run and ephemeral image permission',async t=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-admin-origin-'));let router,request,started,release;
 const entered=new Promise(resolve=>started=resolve),hold=new Promise(resolve=>release=resolve),revoked=[];
 class Host extends EventEmitter {listPlugins(){return [{id:'qq',platform:'qq',administratorProtocol:protocol,configSchema:{}}];}listConnections(){return [];}async createConnection(){}async removeConnection(){}async close(){}}
 const book=createBookService({dataDir:path.join(dataDir,'book'),channels:{permissionStatus:input=>router.permissionStatus(input),isAdministrator:input=>router.isAdministrator(input),canReply:()=>true},runtime:{revokeImages:pair=>revoked.push(pair),run:async value=>{request=value;started();await hold;await value.tools.no_reply({});}}});
 const other=book.createCharacter({name:'B'});
 router=await createChannelRouter({dataDir,host:new Host(),book,changed(){},log(){},onPermissionsChanged:pair=>book.revokeToolPermissions(pair)});
 t.after(async()=>{release();await router.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
 await router.create({accountId:'a',pluginId:'qq',characterId:'aiko'});await router.create({accountId:'b',pluginId:'qq',characterId:other.id});await router.setAdministrator('a',{characterId:'aiko',administratorUid:'111111'});await router.setAdministrator('b',{characterId:other.id,administratorUid:'222222'});
 const conv=book.createConversation({kind:'group',replyEnabled:true,participantIds:['aiko',other.id],channel:'onebot',channelTarget:{kind:'group',platform:'qq',accountId:'a',targetId:'qq:group:12345',externalTargetId:'12345'}});
 assert.equal(router.permissionStatus({conversation:conv,character:other}).ready,true);
 const pending=book.ingestChannelEvent({conversationId:conv.id,messageId:'run-b',sender:{id:'222222'},text:'permission check',mentionIds:[other.id]});await entered;
 assert.equal(request.signal.aborted,false);await router.remove('a');assert.equal(router.permissionStatus({conversation:conv,character:other}).ready,false);assert.equal(request.signal.aborted,true);assert.ok(revoked.some(pair=>pair.characterId===other.id&&pair.conversationId===conv.id));
 release();const result=await pending;assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'RUN_PERMISSION_REVOKED');
});

test('origin rebinding/reload notify every participant and extra account creation invalidates ambiguous role',async t=>{
 const {router,book,other,revoked}=await fixture(t);
 const conv=book.createConversation({kind:'group',participantIds:['aiko',other.id],channel:'onebot',channelTarget:{kind:'group',platform:'qq',accountId:'a',targetId:'qq:group:12345'}});
 revoked.length=0;await router.update('a',{characterId:other.id});assert.deepEqual(new Set(revoked.map(item=>item.characterId)),new Set(conv.participantIds));
 revoked.length=0;await router.reloadPlugin('qq');assert.ok(revoked.some(item=>item.characterId==='aiko'));assert.ok(revoked.some(item=>item.characterId===other.id));
 revoked.length=0;await router.create({accountId:'b-extra',pluginId:'qq',characterId:other.id});assert.ok(revoked.some(item=>item.characterId===other.id));
});

test('administrator revoke queued during reconnect applies to the committed binding',async t=>{
 const {router,host,revoked}=await fixture(t);await router.setAdministrator('a',{characterId:'aiko',administratorUid:'123456'});
 let release,entered;const gate=new Promise(resolve=>entered=resolve),hold=new Promise(resolve=>release=resolve);host.removeConnection=async()=>{entered();await hold;};
 const updating=router.update('a',{autoConnect:true});await gate;
 assert.equal(router.permissionStatus({accountId:'a',characterId:'aiko'}).ready,false,'lifecycle transition suspends permission');
 const revoking=router.setAdministrator('a',{characterId:'aiko',administratorUid:''});
 assert.equal(router.permissionStatus({accountId:'a',characterId:'aiko'}).ready,false,'queued authority stays unavailable during reconnect');
 release();await updating;await revoking;assert.equal(router.account('a').administratorUid,'');assert.equal(router.permissionStatus({accountId:'a',characterId:'aiko'}).reason,'administrator-missing');assert.ok(revoked.length>=2);
});

test('connector disabling during reconnect immediately invalidates all origin participants and survives commit',async t=>{
 const {router,host,book,other,revoked}=await fixture(t);await router.setAdministrator('a',{characterId:'aiko',administratorUid:'123456'});
 book.createConversation({kind:'group',participantIds:['aiko',other.id],channel:'onebot',channelTarget:{kind:'group',platform:'qq',accountId:'a',targetId:'qq:group:11111'}});
 let release,entered;const gate=new Promise(resolve=>entered=resolve),hold=new Promise(resolve=>release=resolve);host.removeConnection=async()=>{entered();await hold;};
 const updating=router.update('a',{autoConnect:true});await gate;revoked.length=0;await router.saveConfig('a',{disabled:true});
 assert.deepEqual(new Set(revoked.map(value=>value.characterId)),new Set(['aiko',other.id]));release();await updating;
 assert.equal(router.account('a').config.disabled,true);assert.equal(router.permissionStatus({accountId:'a',characterId:'aiko'}).reason,'account-disabled');
});


test('host filesystem group authority uses exact uncached member role without changing SUNA administrator',async t=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-host-group-admin-'));
 const calls=[],notices=[];
 let role='admin',responseGroup='20001',responseUser='30001',hold;
 class Host extends EventEmitter{
   listPlugins(){return [{id:'suna-napcat',platform:'qq',administratorProtocol:protocol,configSchema:{}}];}
   listConnections(){return [{accountId:'bound',status:'connected'}];}
   async createConnection(){}
   async close(){}
   async execute(accountId,action,params){
     calls.push({accountId,action,params});
     await hold?.();
     return {status:'ok',retcode:0,data:{role,group_id:responseGroup,user_id:responseUser}};
   }
 }
 const conversation={id:'group-one',channel:'onebot',kind:'group',replyEnabled:true,participantIds:['aiko'],
   channelTarget:{kind:'group',platform:'qq',accountId:'bound',targetId:'qq:group:20001',externalTargetId:'20001'}};
 const book={snapshot:()=>({characters:[{id:'aiko'}],conversations:[]}),findChannelConversation:()=>conversation,
   revokeHostFilesystemGroupMember:(...args)=>notices.push(args)};
 await mkdir(path.join(dataDir,'channels'));
 await writeFile(path.join(dataDir,'channels','accounts.json'),JSON.stringify({accounts:[
   {accountId:'bound',pluginId:'suna-napcat',platform:'qq',characterId:'aiko',selfId:'10001',config:{}}
 ]}));
 const router=await createChannelRouter({dataDir,host:new Host(),book,changed(){},log(){}});
 t.after(async()=>{await router.close();await rm(dataDir,{recursive:true,force:true});});
 const character={id:'aiko'},sender={id:'30001',type:'human',source:'onebot'},ref={conversation,character,sender};
 const replyLease=router.replyLease(ref);
 assert.equal(await router.isHostFilesystemGroupAdministrator({...ref,replyLease}),true);
 assert.equal(router.isAdministrator(ref),false);
 assert.deepEqual(calls.at(-1),{accountId:'bound',action:'get_group_member_info',params:{group_id:'20001',user_id:'30001',no_cache:true}});
 role='member';
 assert.equal(await router.isHostFilesystemGroupAdministrator({...ref,replyLease}),false);
 role='owner';responseGroup='99999';
 assert.equal(await router.isHostFilesystemGroupAdministrator({...ref,replyLease}),false);
 responseGroup='20001';responseUser='99999';
 assert.equal(await router.isHostFilesystemGroupAdministrator({...ref,replyLease}),false);
 assert.equal(await router.isHostFilesystemGroupAdministrator({...ref,replyLease:{...replyLease,selfId:'99999'}}),false);
 responseUser='30001';
 let release;
 hold=()=>new Promise(resolve=>{release=resolve;});
 const racing=router.isHostFilesystemGroupAdministrator({...ref,replyLease});
 const notice={post_type:'notice',notice_type:'group_admin',sub_type:'unset',self_id:'10001',group_id:'20001',user_id:'30001'};
 await router.incoming({accountId:'bound',pluginId:'suna-napcat',event:notice});
 release();hold=undefined;
 assert.equal(await racing,false);
 const count=calls.length;
 assert.equal(await router.isHostFilesystemGroupAdministrator({...ref,replyLease}),false);
 assert.equal(calls.length,count,'fresh lookup cannot cross an in-flight demotion');
 await router.incoming({accountId:'bound',pluginId:'suna-napcat',event:{...notice,sub_type:'set'}});
 assert.equal(await router.isHostFilesystemGroupAdministrator({...ref,replyLease}),true);
 assert.deepEqual(notices,[['group-one','30001']]);
});
