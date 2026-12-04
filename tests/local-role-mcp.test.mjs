import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createLocalRoleService} from '../src/core/local-role-service.mjs';
import {createLocalRoleMcpBinding} from '../src/mcp/local-role-client.mjs';
import {LOCAL_ROLE_CAPABILITIES} from '../src/core/local-role-schema.mjs';
async function fixture(t,{deliver=async()=>({status:'accepted'})}={}){
 const dir=await mkdtemp(path.join(os.tmpdir(),'local-role-unit-')),db=new DatabaseSync(path.join(dir,'test.sqlite'));
 db.exec('CREATE TABLE rows(kind TEXT,id TEXT,payload TEXT,PRIMARY KEY(kind,id))');
 const read=(kind,id)=>{const row=db.prepare('SELECT payload FROM rows WHERE kind=? AND id=?').get(kind,id);return row?JSON.parse(row.payload):null;};
 const list=kind=>db.prepare('SELECT payload FROM rows WHERE kind=? ORDER BY rowid').all(kind).map(row=>JSON.parse(row.payload));
 const put=(kind,id,value)=>{const row={...value,id,version:(read(kind,id)?.version??0)+1};db.prepare('INSERT INTO rows VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload').run(kind,id,JSON.stringify(row));return row;};
 const transaction=f=>{db.exec('BEGIN');try{const result=f();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
 for(const id of ['a','b','c'])put('character',id,{name:id,role:'companion',persona:'initial',memoryVersion:0});
 put('conversation','direct',{channel:'desktop',kind:'direct',participantIds:['a']});put('conversation','group',{channel:'desktop',kind:'group',title:'Group',participantIds:['a','b']});
 let counter=0;const deliveries=[];
 const service=createLocalRoleService({read,list,put,transaction,remove:(kind,id)=>db.prepare('DELETE FROM rows WHERE kind=? AND id=?').run(kind,id),createCharacter:args=>put('character',`child${++counter}`,{...args,role:'companion',memoryVersion:0}),updateCharacter:(id,patch)=>put('character',id,{...read('character',id),...patch}),createConversation:args=>put('conversation',`group${++counter}`,args),addParticipants:(id,ids)=>put('conversation',id,{...read('conversation',id),participantIds:[...new Set([...read('conversation',id).participantIds,...ids])]}),peers:{enqueue:()=>{throw Error('Peer is tested in dedicated A2A suite');},revokeRole:()=>{},drain:async()=>{},recover:async()=>{},close:async()=>{}}});
 t.after(async()=>{await service.close();db.close();await rm(dir,{recursive:true,force:true});});
 const grant=(id,caps=[],patch={})=>put('local-role-grant',id,{characterId:id,capabilities:[...caps],contactIds:[],acceptFromIds:[],groupIds:[],limits:{createdBots:0,createdGroups:0,members:1,dailyMessages:0,maxHops:1,chainMessages:1},...patch});
 const bind=(id='a',extra={})=>service.bind({characterId:id,conversationId:'direct',runId:'run',trigger:{id:'human1',sender:{type:'human',source:'desktop',id:'local-owner'}},authorizedHuman:true,assertCurrent:()=>true,...extra});
 return {service,db,read,list,put,transaction,grant,bind,deliveries};
}

test('all roles have intrinsic abilities; historical deny/zero budgets remain stored but have no authority',async t=>{
 const f=await fixture(t);const before=f.service.getCapabilities('a');assert.equal(before.intrinsic,true);assert.deepEqual(before.capabilities,[...LOCAL_ROLE_CAPABILITIES]);
 assert.equal(f.service.setGrant,undefined);assert.equal(f.service.getGrant,undefined);assert.equal(f.list('local-role-grant').length,0);
 const legacy=f.grant('a');f.grant('b');assert.deepEqual(f.service.getCapabilities('a'),before);assert.deepEqual(f.read('local-role-grant','a'),legacy);
 const p=f.bind('a',{peerAvailable:true});assert.deepEqual(p.definitions.map(x=>x.name),['suna_role_capabilities','suna_self','suna_memory','suna_contacts','suna_create_bot','suna_create_group','suna_invite','suna_peer_message']);
 await p.execute('suna_self',{mode:'get'});f.grant('a');await p.execute('suna_self',{mode:'get'});assert.equal(f.service.getCapabilities('a').limits.createdBots,5);
});
test('normal role identity is bound to the live conversation, independent of owner/human/TTM/Channel trigger',async t=>{
 const f=await fixture(t);f.put('conversation','channel',{channel:'napcat',kind:'group',participantIds:['a']});
 for(const extra of [{authorizedHuman:false},{trigger:{id:'ttm',kind:'ttm',source:{internal:true},sender:{type:'system'}}},{trigger:{id:'other',sender:{type:'character',id:'b'}}},{conversationId:'channel',trigger:{id:'qq',sender:{type:'human',source:'qq',id:'member'}}}]){
  const p=f.bind('a',extra);assert((await p.execute('suna_self',{mode:'get'})).id==='a');p.dispose();
 }
 assert.throws(()=>f.bind('b'),{code:'LOCAL_ROLE_CONTEXT_INVALID'});
 const p=f.bind();f.put('conversation','direct',{channel:'desktop',kind:'direct',participantIds:[]});await assert.rejects(p.execute('suna_self',{mode:'get'}),{code:'LOCAL_ROLE_CONTEXT_INVALID'});
});
test('real stdio MCP self updates enforce role ownership, CAS and idempotency without a grant',async t=>{
 const f=await fixture(t);f.grant('a');const binding=await createLocalRoleMcpBinding({port:f.bind()});t.after(()=>binding.dispose());
 assert.equal(binding.protocolVersion,'2025-11-25');assert.match(binding.skill,/name: role-social/);
 const self=await binding.handlers.suna_self({mode:'get'}),args={mode:'update',requestId:'name',expectedVersion:self.version,name:'A2',persona:{trait:'updated'}};
 assert.equal((await binding.handlers.suna_self(args)).id,'a');assert.equal((await binding.handlers.suna_self(args)).duplicate,true);
 await assert.rejects(binding.handlers.suna_self({...args,name:'Different'}),{code:'IDEMPOTENCY_CONFLICT'});
 await assert.rejects(binding.handlers.suna_self({...args,requestId:'stale'}),{code:'VERSION_CONFLICT'});
 for(const extra of [{characterId:'b'},{role:'administrator'},{provider:'secret'}])await assert.rejects(binding.handlers.suna_self({...args,...extra}),{code:'LOCAL_ROLE_INVALID'});
 assert.equal(f.read('character','b').name,'b');assert.equal(f.read('character','a').role,'companion');
});
test('work memory operations preserve own-role isolation, CAS, history and idempotency',async t=>{
 const f=await fixture(t);f.put('memory','secretB',{characterId:'b',desc:'B_PRIVATE'});const p=f.bind();
 const args={mode:'add',requestId:'m1',content:'A memory'},row=await p.execute('suna_memory',args);assert.equal((await p.execute('suna_memory',args)).duplicate,true);
 await assert.rejects(p.execute('suna_memory',{mode:'update',requestId:'m2',id:row.id,expectedVersion:99,content:'bad'}),{code:'VERSION_CONFLICT'});
 await p.execute('suna_memory',{mode:'update',requestId:'m3',id:row.id,expectedVersion:1,content:'Edited'});
 await assert.rejects(p.execute('suna_memory',{mode:'remove',requestId:'m4',id:'secretB',expectedVersion:1}),{code:'MEMORY_NOT_FOUND'});
 assert.doesNotMatch(JSON.stringify(await p.execute('suna_memory',{mode:'list'})),/B_PRIVATE/);
 await p.execute('suna_memory',{mode:'remove',requestId:'m5',id:row.id,expectedVersion:2});assert.equal(f.list('local-role-memory-history').length,2);assert.equal(f.read('memory','secretB').desc,'B_PRIVATE');
});
test('avatar resolver is Host-only and cancellation after await prevents mutation',async t=>{
 const f=await fixture(t);let enter,resume;const ready=new Promise(r=>enter=r),hold=new Promise(r=>resume=r),controller=new AbortController();
 const p=f.bind('a',{signal:controller.signal,avatarResolver:async()=>{enter();await hold;return {url:'/media-local/'+'a'.repeat(64)+'.png'};}});
 const pending=p.execute('suna_self',{mode:'update',requestId:'avatar',expectedVersion:1,avatarRef:'image#0'});await ready;controller.abort();resume();await assert.rejects(pending,{code:'RUN_CANCELLED'});assert.equal(f.read('character','a').avatarUrl,undefined);
 await assert.rejects(f.bind().execute('suna_self',{mode:'update',requestId:'missing-ref',expectedVersion:1,avatarRef:'file:///secret'}),{code:'LOCAL_ROLE_AVATAR_UNAVAILABLE'});
});
test('creation and invitation ignore legacy allowlists but enforce real members, local groups, CAS and business quotas',async t=>{
 const f=await fixture(t);for(const id of ['a','b','c'])f.grant(id);const p=f.bind();
 const contacts=await p.execute('suna_contacts');assert.deepEqual(contacts.characters.map(x=>x.id),['b','c']);assert.deepEqual(contacts.groups.map(x=>x.id),['group']);
 const made=await p.execute('suna_create_group',{requestId:'g1',title:'Group',participantIds:['b']});
 await p.execute('suna_invite',{requestId:'i1',groupId:made.group.id,expectedVersion:made.group.version,participantIds:['c']});
 await assert.rejects(p.execute('suna_invite',{requestId:'i2',groupId:made.group.id,expectedVersion:made.group.version,participantIds:['c']}),{code:'VERSION_CONFLICT'});
 f.put('conversation','qq',{channel:'napcat',kind:'group',participantIds:['a','b']});await assert.rejects(p.execute('suna_invite',{requestId:'qq',groupId:'qq',participantIds:['c'],expectedVersion:1}),{code:'LOCAL_ROLE_CONTEXT_INVALID'});
 f.put('conversation','not-member',{channel:'desktop',kind:'group',participantIds:['b']});await assert.rejects(p.execute('suna_invite',{requestId:'nonmember',groupId:'not-member',participantIds:['c'],expectedVersion:1}),{code:'LOCAL_ROLE_CONTEXT_INVALID'});
 for(let i=0;i<5;i++){const child=await p.execute('suna_create_bot',{requestId:'bot'+i,name:'Child'});assert.deepEqual(f.service.getCapabilities(child.character.id).capabilities,[...LOCAL_ROLE_CAPABILITIES]);assert.equal(f.read('character',child.character.id).accounts,undefined);}
 await assert.rejects(p.execute('suna_create_bot',{requestId:'too-many',name:'Too many'}),{code:'LOCAL_ROLE_QUOTA'});
});
test('A2A uses a Host asserted virtual scope, own data and same-chain peer routing without origin membership',async t=>{
 const f=await fixture(t);f.grant('b');f.put('memory','privateA',{characterId:'a',desc:'A_SECRET'});let live=true,calls=[];
 const p=f.bind('b',{conversationId:'a2a:chain1',assertCurrent:()=>true,assertContext:()=>live,peerAvailable:true,peerEnqueue:args=>{calls.push(args);return {status:'queued',chainId:'chain1'};},sessionSource:()=> 'observed-kernel-b'});
 assert.equal((await p.execute('suna_self',{mode:'get'})).id,'b');assert.doesNotMatch(JSON.stringify(await p.execute('suna_memory',{mode:'list'})),/A_SECRET/);
 await p.execute('suna_self',{mode:'update',requestId:'a2a-profile',expectedVersion:1,persona:{trait:'B own trait'}});
 assert.equal(f.read('character','a').personality,undefined);assert.equal(f.read('character','b').personality.mutable.trait,'B own trait');
 assert.equal((await p.execute('suna_peer_message',{requestId:'continue',targetId:'c',content:'Hello C'})).chainId,'chain1');assert.equal(calls[0].actorId,'b');assert.equal(calls[0].senderSessionId,'observed-kernel-b');
 live=false;await assert.rejects(p.execute('suna_create_bot',{requestId:'late',name:'Must not exist'}),{code:'LOCAL_ROLE_CONTEXT_INVALID'});
 assert.throws(()=>f.bind('b',{conversationId:'a2a:chain1'}),{code:'LOCAL_ROLE_CONTEXT_INVALID'});
 assert.throws(()=>f.bind('b',{conversationId:'a2a:chain1',assertContext:()=>true,peerAvailable:true}),TypeError);
});
test('abort, disposal, service close and removed characters revoke tools independently of old grants',async t=>{
 const f=await fixture(t),controller=new AbortController(),p=f.bind('a',{signal:controller.signal});controller.abort();await assert.rejects(p.execute('suna_self',{mode:'get'}),{code:'RUN_CANCELLED'});
 const disposed=f.bind();disposed.dispose();await assert.rejects(disposed.execute('suna_self',{mode:'get'}),{code:'RUN_CANCELLED'});
 const binding=await createLocalRoleMcpBinding({port:f.bind()});await binding.dispose();await assert.rejects(binding.handlers.suna_create_bot({requestId:'after',name:'No'}),{code:'RUN_CANCELLED'});
 const closed=f.bind();await f.service.close();await assert.rejects(closed.execute('suna_self',{mode:'get'}),{code:'RUN_CANCELLED'});
});

test('suna_memory preserves the event channel through cross-conversation edits and records trusted A2A separately',async t=>{
 const f=await fixture(t);
 f.put('conversation','channel',{channel:'onebot',kind:'group',participantIds:['a'],title:'测试群',channelTarget:{platform:'qq',accountId:'account',targetId:'group'}});
 const group=f.bind('a',{conversationId:'channel'}),direct=f.bind('a');
 const memory=await group.execute('suna_memory',{mode:'add',requestId:'from-group',content:'群友讨论公开资料'});
 const source=f.read('memory',memory.id);
 assert.equal(source.sourceChannel.platform,'qq');assert.equal(source.sourceChannel.accountId,'account');assert.equal(source.sourceChannel.kind,'group');
 assert.equal(source.where,source.sourceChannel.label);
 await direct.execute('suna_memory',{mode:'update',requestId:'edit-from-local',id:source.id,expectedVersion:source.version,content:'更新群聊记忆'});
 const edited=f.read('memory',source.id);assert.deepEqual(edited.sourceChannel,source.sourceChannel);assert.equal(edited.where,source.where);
 const peer=f.bind('a',{conversationId:'a2a:chain',assertContext:()=>true});
 const fact=await peer.execute('suna_memory',{mode:'add',requestId:'peer-memory',content:'角色间沟通'});
 assert.deepEqual(f.read('memory',fact.id).sourceChannel,{conversationId:'a2a:chain',kind:'private',platform:'a2a',label:'角色间私聊'});
});
