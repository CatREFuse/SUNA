import {acceptGroupDecision} from './group-decision-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check){for(let i=0;i<150;i++){if(check())return;await wait(5);}assert.fail('Fixture state timed out');}
// Isolated fake accounts and model. No real external messages are sent.
class Host extends EventEmitter{
 rows=new Map();sent=[];
 listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{enabled:{type:'boolean',default:true},disabled:{type:'boolean',default:false},autoReply:{type:'boolean',default:false}}}];}
 listConnections(){return [...this.rows.values()];}
 async createConnection({accountId}){this.rows.set(accountId,{accountId,status:'disconnected'});}
 async connect(id){this.rows.get(id).status='connected';return this.rows.get(id);}
 async disconnect(id){this.rows.get(id).status='disconnected';}
 async removeConnection(id){this.rows.delete(id);}
 async close(){this.rows.clear();}
 async execute(id,action,args){if(action==='get_login_info')return {status:'ok',retcode:0,data:{user_id:id==='a'?'1001':'1002'}};if(action==='get_friend_list'||action==='get_group_list')return {status:'ok',retcode:0,data:[]};assert.equal(action,'send_msg');this.sent.push({id,args});return {status:'ok',retcode:0,data:{message_id:`sent-${this.sent.length}`}};}
}
async function fixture(t,run,workerClient){const dataDir=await mkdtemp(path.join(tmpdir(),'reply-account-isolation-')),host=new Host(),calls=[];let router;
 const book=createBookService({dataDir:path.join(dataDir,'book'),workerClient,runtime:{run:async args=>{calls.push(args.character.id);return run?run(args):args.tools.no_reply({});}},channels:{canReply:args=>router?.canReply(args)??false,send:args=>router.send(args)}});
 router=await createChannelRouter({dataDir,book,host,changed(){},log(){}});t.after(async()=>{await router.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
 const b=book.createCharacter({name:'Fixture B'});for(const [accountId,characterId] of [['a','aiko'],['b',b.id]]){await router.create({accountId,characterId,pluginId:'suna-napcat'});await router.connect(accountId);}
 book.setSettings({toneEnabled:false,channelGroupScheduler:{enabled:true,idleMs:10,directDebounceMs:0}});
 const conversation=book.createConversation({title:'Fixture shared group',channel:'onebot',kind:'group',participantIds:['aiko',b.id],replyEnabled:true,scheduler:{enabled:true},channelTarget:{platform:'qq',accountId:'a',kind:'group',targetId:'qq:group:2001',externalTargetId:'2001'}});
 const incoming=(messageId,mentionB=false)=>router.incoming({accountId:'a',pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',self_id:1001,user_id:3001,group_id:2001,message_id:messageId,message:[{type:'text',data:{text:'Fixture incoming'}},...(mentionB?[{type:'at',data:{qq:'1002'}}]:[])]}});
 return {book,router,host,b,conversation,calls,incoming};}

test('shared group A never starts disconnected or disabled B model; available B still responds',async t=>{const {book,router,host,b,conversation,calls,incoming}=await fixture(t,undefined,acceptGroupDecision());
 await router.disconnect('b');await incoming('b-disconnected');await until(()=>calls.length===1);await wait(25);assert.deepEqual(calls,['aiko']);
 await router.connect('b');await router.saveConfig('b',{enabled:false});await incoming('b-disabled');await until(()=>calls.length===2);await wait(25);assert.deepEqual(calls,['aiko','aiko']);
 await router.saveConfig('b',{enabled:true,disabled:true});await incoming('b-disabled-flag',true);await wait(25);assert.equal(calls.includes(b.id),false);
 await router.saveConfig('b',{disabled:false});host.rows.get('b').status='waiting-webhook';book.updateConversation(conversation.id,{scheduler:{enabled:false}});await incoming('b-available-direct',true);assert.equal(calls.at(-1),b.id);
});

test('shared group rechecks B eligibility after ambient timer was scheduled',async t=>{const {router,b,calls,incoming}=await fixture(t,undefined,acceptGroupDecision());await incoming('pending');await router.disconnect('b');await until(()=>calls.length===1);await wait(25);assert.deepEqual(calls,['aiko']);assert.equal(calls.includes(b.id),false);});

test('shared group running B cannot send after its own account is disconnected',async t=>{let release;const blocked=new Promise(resolve=>release=resolve);const {book,router,host,b,conversation,incoming,calls}=await fixture(t,async({character,tools})=>{if(character.name==='Fixture B'){await blocked;return tools.send_message({text:'Fixture late reply'});}return tools.no_reply({});});book.updateConversation(conversation.id,{scheduler:{enabled:false}});const running=incoming('running-b',true);await until(()=>calls.includes(b.id));await router.disconnect('b');release();await running;assert.equal(host.sent.length,0);});

test('send refuses disabled/disconnected role account instead of borrowing connected group A',async t=>{const {router,host,b,conversation}=await fixture(t);const input={conversation,character:b,message:{text:'Fixture explicit',blocks:[{type:'text',text:'Fixture explicit'}]}};
 await router.disconnect('b');await assert.rejects(()=>router.send(input),{code:'CHANNEL_ACCOUNT_DISCONNECTED'});await router.connect('b');await router.saveConfig('b',{disabled:true});await assert.rejects(()=>router.send(input),{code:'CHANNEL_ACCOUNT_DISABLED'});assert.equal(host.sent.length,0);});


test('media await cannot deliver through an account removed or rebound during resolution',async t=>{const {book,router,host,b,conversation}=await fixture(t);await router.saveConfig('b',{transport:'webui-action',webuiUrl:'http://127.0.0.1:6100'});let release,started=false;const blocked=new Promise(resolve=>release=resolve);book.resolveMedia=async()=>{started=true;await blocked;return '/tmp/fixture-only-image.png';};
 const sending=router.send({conversation,character:b,message:{blocks:[{type:'image',relativePath:'fixture-only.png'}]}});await until(()=>started);await router.remove('b');await router.create({accountId:'b-replacement',pluginId:'suna-napcat',characterId:b.id});await router.connect('b-replacement');release();await assert.rejects(()=>sending,{code:'CHANNEL_ROUTE_UNAVAILABLE'});assert.equal(host.sent.length,0);
});

test('media await rejects replaced record even when account ID and role remain the same',async t=>{const {book,router,host,b,conversation}=await fixture(t);await router.saveConfig('b',{transport:'webui-action',webuiUrl:'http://127.0.0.1:6100'});let release,started=false;const blocked=new Promise(resolve=>release=resolve);book.resolveMedia=async()=>{started=true;await blocked;return '/tmp/fixture-only-image.png';};
 const sending=router.send({conversation,character:b,message:{blocks:[{type:'image',relativePath:'fixture-only.png'}]}});await until(()=>started);await router.update('b',{config:{autoReply:true}});await router.connect('b');assert.equal(router.canReply({conversation,character:b}),true,'replacement binding is usable for future sends');release();await assert.rejects(()=>sending,{code:'CHANNEL_ROUTE_UNAVAILABLE'});assert.equal(host.sent.length,0);
});
