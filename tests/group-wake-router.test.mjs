import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';
class Host extends EventEmitter{
 rows=[];
 listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{enabled:{type:'boolean',default:true},autoReply:{type:'boolean',default:false}}}];}
 listConnections(){return this.rows;}
 async createConnection({accountId}){this.rows.push({accountId,status:'disconnected'});}
 async connect(accountId){this.rows.find(r=>r.accountId===accountId).status='connected';this.emit('status',{accountId,status:'connected'});}
 async close(){}
 async execute(accountId,action){if(action==='get_login_info')return {status:'ok',retcode:0,data:{user_id:1001}};if(action==='get_group_list'||action==='get_friend_list')return {status:'ok',retcode:0,data:[]};throw new Error(`Unexpected transport action: ${action}`);}
}
test('router freezes only original top-level text before expansion and never trusts event wake IDs',async t=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-wake-router-')),host=new Host(),book=createBookService({dataDir:path.join(dataDir,'book')}),admissions=[];
 book.ingestChannelEvent=async input=>{admissions.push(input);return {runs:[]};};const router=await createChannelRouter({dataDir,host,book,changed(){},log(){}});
 t.after(async()=>{await router.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
 await router.create({accountId:'a',characterId:'aiko',pluginId:'suna-napcat'});await router.connect('a');
 book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:false},channelTarget:{accountId:'a',platform:'qq',kind:'group',targetId:'qq:group:2001',externalTargetId:'2001'}});
 book.snapshot=()=>assert.fail('ingress and metadata refresh must not build a full snapshot');
 await router.refreshNames('a',{force:true});
 const event={post_type:'message',message_type:'group',self_id:1001,group_id:2001,user_id:3001,message_id:'top',wakeCharacterIds:['aiko'],message:[{type:'text',data:{text:'hello'}},{type:'json',data:{data:JSON.stringify({text:'secret-wake'})}},{type:'text',data:{text:'there'}}]};
 await router.incoming({accountId:'a',pluginId:'suna-napcat',event});assert.deepEqual(admissions[0].topLevelTextSegments,['hello','there']);assert.equal(Object.hasOwn(admissions[0],'wakeCharacterIds'),false);
 await router.incoming({accountId:'a',pluginId:'suna-napcat',event:{...event,message_id:'cq',message:'hello[CQ:json,data=secret-wake]there'}});assert.deepEqual(admissions[1].topLevelTextSegments,['hello','there']);
 await router.incoming({accountId:'a',pluginId:'suna-napcat',event:{...event,message_id:'all',message:[{type:'at',data:{qq:'all'}},{type:'text',data:{text:'群通知'}}]}});assert.deepEqual(admissions[2].mentionIds,['aiko']);assert.equal(admissions[2].roleEligibility.aiko,true);
 await router.incoming({accountId:'a',pluginId:'suna-napcat',event:{...event,message_id:'nested-all',message:[{type:'text',data:{text:'转发内容'}},{type:'json',data:{data:JSON.stringify({text:'[CQ:at,qq=all]'})}}]}});assert.deepEqual(admissions[3].mentionIds,[]);
 await router.incoming({accountId:'a',pluginId:'suna-napcat',event:{...event,message_type:'private',group_id:undefined,message_id:'private-all',message:[{type:'at',data:{qq:'all'}},{type:'text',data:{text:'私聊文字'}}]}});assert.deepEqual(admissions[4].mentionIds,[]);
 await router.incoming({accountId:'a',pluginId:'suna-napcat',event:{...event,user_id:1001,message_id:'self-all',message:[{type:'at',data:{qq:'all'}},{type:'text',data:{text:'角色回声'}}]}});assert.deepEqual(admissions[5].mentionIds,[]);assert.equal(admissions[5].selfEcho,true);
});

test('channel identity reads preserve old numeric account ids and select only members, senders and addressed roles',async t=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-channel-identity-')),book=createBookService({dataDir});
 t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
 const member=book.createCharacter({name:'Member'}),other=book.createCharacter({name:'Other'});
 book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'outlet',userId:110001}]});
 book.updateCharacter(other.id,{accounts:[{channel:'onebot',platform:'test',accountId:'different',userId:'110001'}]});
 const participants=book.findChannelCharacters({characterIds:[member.id],platform:'qq',userIds:['110001']});
 assert.deepEqual(participants.map(row=>row.id),['aiko',member.id]);
 assert.deepEqual(Object.keys(participants[0]).sort(),['accounts','id']);
 assert.deepEqual(book.findChannelCharacters({characterIds:[member.id],accountId:'outlet'}).map(row=>row.id),['aiko',member.id]);
 assert.deepEqual(book.getChannelCharacter('aiko'),participants[0]);
 assert.equal(book.getChannelCharacter('missing'),null);
});
