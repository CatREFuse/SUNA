// Independent offline security review. All identities/storage below are synthetic.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import dgram from 'node:dgram';
import {syncBuiltinESMExports} from 'node:module';

// This test file is self-contained and portable with the candidate. Install
// process-local DNS/socket tripwires before loading the actual subject modules.
let networkAttempts=0;
const denyNetwork=()=>{networkAttempts++;throw Error('OFFLINE_TEST_FORBIDS_NETWORK');};
const replace=(object,name)=>{
 const descriptor=Object.getOwnPropertyDescriptor(object,name);
 assert.equal(typeof descriptor?.value,'function','offline guard API missing');
 Object.defineProperty(object,name,{...descriptor,value:denyNetwork});
};
for(const api of [dns,dnsPromises, dns.Resolver.prototype,dnsPromises.Resolver.prototype]){
 for(let current=api;current&&current!==Object.prototype;current=Object.getPrototypeOf(current)){
  for(const name of Object.getOwnPropertyNames(current)){
   const descriptor=Object.getOwnPropertyDescriptor(current,name);
   if((name.startsWith('lookup')||name.startsWith('resolve')||name==='reverse')&&typeof descriptor?.value==='function')replace(current,name);
  }
 }
}
for(const name of ['connect','createConnection'])replace(net,name);
replace(net.Socket.prototype,'connect');replace(net.Server.prototype,'listen');replace(tls,'connect');
for(const api of [http,https])for(const name of ['request','get'])replace(api,name);
replace(http2,'connect');replace(dgram,'createSocket');
for(const name of ['bind','connect','send','addMembership','addSourceSpecificMembership'])replace(dgram.Socket.prototype,name);
globalThis.fetch=denyNetwork;syncBuiltinESMExports();
const getOfflineNetworkAttempts=()=>networkAttempts;
const {createLocalRoleService}=await import('../src/core/local-role-service.mjs');
const {LOCAL_ROLE_TOOLS,LOCAL_ROLE_DISCOVERY_TOOL}=await import('../src/core/local-role-schema.mjs');
const {createBookService}=await import('../src/core/book-service.mjs');
const {estimatePreparedInput}=await import('../plugins/suna-dsh/final-context-budget.mjs');

const sourceFiles=['src/core/local-role-schema.mjs','src/core/local-role-service.mjs','src/skills/role-social/SKILL.md'];
const sourceHashes=async()=>Object.fromEntries(await Promise.all(sourceFiles.map(async name=>[name,createHash('sha256').update(await readFile(new URL('../'+name,import.meta.url))).digest('hex')])));
const sourceBefore=await sourceHashes(),unhandled=[];
const onUnhandled=e=>unhandled.push(e);process.on('unhandledRejection',onUnhandled);
after(async()=>{assert.deepEqual(await sourceHashes(),sourceBefore,'candidate product bytes must remain unchanged');assert.equal(getOfflineNetworkAttempts(),0);assert.equal(unhandled.length,0);process.off('unhandledRejection',onUnhandled);console.log('INDEPENDENT_DISCOVERY_SOURCE '+JSON.stringify({hashes:sourceBefore,networkAttempts:0,unhandledRejections:0,scope:'synthetic service discovery; no runtime or network calls'}));});

function fixture(t){
 const rows=new Map(),events={writes:0,domain:0,enqueue:0,revoke:0,reads:[]};
 const key=(k,id)=>k+':'+id;
 const read=(k,id)=>{events.reads.push([k,id]);return structuredClone(rows.get(key(k,id))??null);};
 const put=(k,id,v)=>{const saved={...structuredClone(v),id,version:(rows.get(key(k,id))?.version??0)+1};rows.set(key(k,id),saved);events.writes++;return structuredClone(saved);};
 for(const id of ['actor','secret-peer-one','secret-peer-two'])put('character',id,{name:id==='actor'?'Synthetic actor':'PRIVATE_PEER_NAME',persona:'PRIVATE_PERSONA',role:'companion'});
 put('conversation','direct',{channel:'desktop',kind:'direct',participantIds:['actor']});
 put('conversation','group',{channel:'desktop',kind:'group',title:'PRIVATE_GROUP_TITLE',participantIds:['actor','secret-peer-one']});
 put('conversation','external',{channel:'napcat',kind:'group',participantIds:['actor']});
 put('conversation','other',{channel:'desktop',kind:'direct',participantIds:['secret-peer-one']});
 put('memory','secret-memory',{characterId:'secret-peer-one',desc:'PRIVATE_MEMORY'});
 const domain=(...args)=>{events.domain++;throw Error('unexpected domain mutation '+args.length);};
 const service=createLocalRoleService({read,list:k=>[...rows].filter(([id])=>id.startsWith(k+':')).map(([,v])=>structuredClone(v)),put,remove:domain,transaction:fn=>fn(),createCharacter:domain,updateCharacter:domain,createConversation:domain,addParticipants:domain,peers:{enqueue:()=>{events.enqueue++;throw Error('unexpected peer enqueue');},revokeRole:()=>{events.revoke++;},close:async()=>{}}});
 const trigger={id:'trusted-human',sender:{id:'local-owner',type:'human',source:'desktop'}};
 const bind=(extra={})=>service.bind({characterId:'actor',conversationId:'direct',runId:'synthetic-run',trigger,authorizedHuman:true,assertCurrent:()=>true,...extra});
 const grant=(caps=[],patch={})=>put('local-role-grant','actor',{characterId:'actor',capabilities:caps,contactIds:[],acceptFromIds:[],groupIds:[],limits:{createdBots:0,dailyMessages:0},...patch});
 t.after(()=>service.close());events.writes=0;events.reads=[];
 return {rows,events,read,put,service,trigger,bind,grant};
}
const discover=port=>port.execute('suna_role_capabilities',{});
const noSecrets=value=>assert.doesNotMatch(JSON.stringify(value),/secret-peer|PRIVATE_|secret-memory|contactIds|acceptFromIds|groupIds|provider|credential/);


test('intrinsic discovery is read-only, independent of old grant rows, and reveals no other-role data',async t=>{
 const f=fixture(t),port=f.bind();const out=await discover(port);
 assert.equal(out.scope,'local-role');assert.equal(out.intrinsic,true);assert.equal(out.capabilities.length,9);assert.equal(out.grantVersion,undefined);assert.equal(out.permissions,undefined);
 assert.deepEqual(out.communication,{state:'runtime_unavailable',runtimeReady:false,recipientAcceptanceRequired:false});
 assert(out.boundTools.includes('suna_self'));assert(out.boundTools.includes('suna_create_group'));assert(!out.boundTools.includes('suna_peer_message'));noSecrets(out);
 assert.equal(f.events.writes,0);assert.equal(f.events.domain,0);assert.equal(f.events.enqueue,0);assert.equal(f.read('local-role-grant','actor'),null);
 f.grant([]);f.events.reads=[];f.events.writes=0;assert.deepEqual(await discover(port),out);assert(f.events.reads.every(([kind])=>kind!=='local-role-grant'));assert.equal(f.events.writes,0);
 out.capabilities.length=0;out.boundTools.push('forged');assert.equal((await discover(port)).capabilities.length,9);assert(!(await discover(port)).boundTools.includes('forged'));
});
test('strict empty discovery schema cannot select identities, targets or authorities',async t=>{
 const f=fixture(t),port=f.bind();
 for(const args of [null,[],{caller:'actor'},{owner:'local-owner'},{role:'administrator'},{characterId:'secret-peer-one'},{targetId:'secret-peer-one'},{capabilities:['peer.send']},{permission:true},{grant:{'peer.send':true}},{requestId:'mutate'}])await assert.rejects(discoverArgs(port,args),{code:'LOCAL_ROLE_INVALID'});
 assert.equal(f.events.writes,0);assert.equal(f.events.enqueue,0);
});
const discoverArgs=(port,args)=>port.execute('suna_role_capabilities',args);
test('owner, character, automatic, internal and Channel triggers do not remove role abilities',async t=>{
 const f=fixture(t);
 for(const extra of [{authorizedHuman:false},{conversationId:'group'},{trigger:{...f.trigger,kind:'ttm',source:{internal:true}}},{trigger:{...f.trigger,sender:{type:'character',id:'secret-peer-one'}}},{conversationId:'external',trigger:{...f.trigger,sender:{type:'human',source:'qq',id:'stranger'}}}])assert.equal((await discover(f.bind(extra))).capabilities.length,9);
 assert.throws(()=>f.bind({conversationId:'other'}),{code:'LOCAL_ROLE_CONTEXT_INVALID'});assert.equal(f.bind({trigger:{id:''}}),null);
});
test('runtime availability is real and never disguised as missing permission or contact configuration',async t=>{
 const f=fixture(t);f.grant([]);const out=await discover(f.bind({peerAvailable:true}));
 assert.deepEqual(out.communication,{state:'ready',runtimeReady:true,recipientAcceptanceRequired:false});assert(out.boundTools.includes('suna_peer_message'));noSecrets(out);assert.equal(f.events.enqueue,0);
});
test('late grant changes do not revoke intrinsic discovery, but stale role membership does',async t=>{
 const f=fixture(t),port=f.bind();f.grant([]);assert.equal((await discover(port)).intrinsic,true);
 f.put('conversation','direct',{channel:'desktop',kind:'direct',participantIds:[]});await assert.rejects(discover(port),{code:'LOCAL_ROLE_CONTEXT_INVALID'});
});
test('abort, current-run retirement, dispose and service shutdown revoke discovery',async t=>{
 const f=fixture(t),controller=new AbortController(),port=f.bind({signal:controller.signal});controller.abort();await assert.rejects(discover(port),{code:'RUN_CANCELLED'});
 assert.throws(()=>f.bind({assertCurrent:()=>false}),{code:'RUN_CANCELLED'});
 const disposed=f.bind();disposed.dispose();await assert.rejects(discover(disposed),{code:'RUN_CANCELLED'});
 const closed=f.bind();await f.service.close();await assert.rejects(discover(closed),{code:'RUN_CANCELLED'});
});
test('A2A discovery shares Host lifecycle without resolving origin private conversation data',async t=>{
 const f=fixture(t);let current=true;f.events.reads=[];
 const port=f.bind({conversationId:'a2a:synthetic-chain',assertContext:()=>current,peerAvailable:true,peerEnqueue:()=>{throw Error('No sends expected');}});
 const out=await discover(port);assert.equal(out.scope,'local-a2a');assert.equal(out.intrinsic,true);assert.equal(out.capabilities.length,9);noSecrets(out);
 assert(f.events.reads.every(([kind])=>kind!=='conversation'&&kind!=='memory'&&kind!=='local-role-grant'));
 current=false;await assert.rejects(discover(port),{code:'LOCAL_ROLE_CONTEXT_INVALID'});assert.equal(f.events.enqueue,0);
});
