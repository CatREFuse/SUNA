import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createPersonProfileStore} from '../src/core/person-profile-store.mjs';
import {createPersonProfileTool,ADD_USER_PROFILE_PARAMETERS} from '../src/core/person-profile-tool.mjs';
function fixture(t){const db=new DatabaseSync(':memory:');t.after(()=>db.close());const store=createPersonProfileStore({db,requireCharacter:id=>{assert.equal(id,'observer')}}),subject={kind:'human',platform:'qq',id:'123',name:'老师'};const tool=(patch={})=>createPersonProfileTool({store,characterId:'observer',subject,sourceDecisionKey:'turn1',source:{kind:'tool',messageId:'m1',conversationId:'c1'},assertCurrent:()=>{},...patch});return {db,store,subject,tool};}
test('tool schema exposes no subject or observer selectors; attempts to supply them cannot write',async t=>{
 const {store,tool}=fixture(t);assert.equal(ADD_USER_PROFILE_PARAMETERS.additionalProperties,false);assert.deepEqual(Object.keys(ADD_USER_PROFILE_PARAMETERS.properties),['action','profile','addressNames']);
 for(const field of ['userId','characterId','subject','platform','source','sourceDecisionKey'])await assert.rejects(tool().execute({action:'record',profile:'不应保存',[field]:'other'}),{code:'PROFILE_TOOL_INVALID'});
 await assert.rejects(tool().execute(Object.create({action:'record'})),{code:'PROFILE_TOOL_INVALID'});assert.equal(store.list({characterId:'observer'}).total,0);
});
test('current-speaker binding is copied and cannot be redirected by later host object reuse',async t=>{
 const {store,subject,tool}=fixture(t);const port=tool();subject.id='other';await port.execute({action:'record',profile:'喜欢简洁回答',addressNames:['老师','Sensei']});const item=store.list({characterId:'observer'}).items[0];assert.equal(item.subject.id,'123');assert.equal(item.source.messageId,'m1');
});
test('record and skip are optional one-turn decisions, with no extra Worker calls',async t=>{
 const {store,tool}=fixture(t);const skipped=tool();assert.equal(skipped.decisionResolved(),false);assert.equal((await skipped.execute({action:'skip'})).recorded,false);assert.equal(skipped.decisionResolved(),true);assert.equal((await skipped.execute({action:'record',profile:'重复决定'})).code,'PROFILE_DECISION_DUPLICATE');assert.equal(store.list({characterId:'observer'}).total,0);
 const port=tool({sourceDecisionKey:'turn2'});const saved=await port.execute({action:'record',profile:'喜欢茶'});assert.equal(saved.ok,true);assert.equal(saved.recorded,true);assert.equal(port.current().profile,'喜欢茶');assert.equal((await port.execute({action:'skip'})).code,'PROFILE_DECISION_DUPLICATE');
});
test('a failed record releases the decision and null fields preserve existing content',async t=>{
 const {store,tool}=fixture(t);const port=tool();await assert.rejects(port.execute({action:'record',profile:3}),{code:'PROFILE_INVALID'});assert.equal(port.decisionResolved(),false);assert.equal((await port.execute({action:'record',profile:'长期目标',addressNames:['老师']})).ok,true);
 const update=tool({sourceDecisionKey:'turn2'});await update.execute({action:'record',profile:null,addressNames:['前辈']});const item=store.list({characterId:'observer'}).items[0];assert.equal(item.profile,'长期目标');assert.deepEqual(item.addressNames,['前辈']);
});
test('conflict freezes the observed version so parallel stale calls cannot adopt a newer baseline',async t=>{
 const {store,subject,tool}=fixture(t);await tool().execute({action:'record',profile:'原认知'});const stale=tool({sourceDecisionKey:'turn3'});store.update({characterId:'observer',subject,expectedVersion:1,profile:'其他会话已更正',source:{kind:'tool',messageId:'m2'}});
 const parallel=await Promise.all([stale.execute({action:'record',profile:'旧请求正文'}),stale.execute({action:'record',profile:'尚未看到冲突的另一条旧正文'})]);
 for(const failure of parallel){assert.equal(failure.ok,false);assert.equal(failure.code,'PROFILE_VERSION_CONFLICT');assert.equal(failure.currentProfile,undefined);}
 assert.equal(stale.decisionResolved(),false);assert.equal(stale.current().profile,'原认知');assert.equal(store.get({characterId:'observer',subject}).profile,'其他会话已更正');
 const retry=await stale.execute({action:'record',profile:'本轮不能自动升版本'});assert.equal(retry.code,'PROFILE_VERSION_CONFLICT');assert.equal(store.hasDecision({characterId:'observer',subject,sourceDecisionKey:'turn3'}),false);
 const merged=await tool({sourceDecisionKey:'turn4'}).execute({action:'record',profile:'新轮观察后保留更正并增加偏好'});assert.equal(merged.version,3);
 assert.equal((await stale.execute({action:'skip'})).ok,true);
});
test('persistent decision keys prevent duplicate writes across reconstructed turn ports',async t=>{
 const {store,tool}=fixture(t);await tool().execute({action:'record',profile:'第一次已保存'});const retried=await tool().execute({action:'record',profile:'重放不应覆盖'});assert.equal(retried.duplicate,true);assert.equal(store.list({characterId:'observer'}).items[0].profile,'第一次已保存');
});
test('aborted or malformed calls cannot update the aggregate',async t=>{
 const {store,tool}=fixture(t);const controller=new AbortController(),port=tool({signal:controller.signal});controller.abort();await assert.rejects(port.execute({action:'record',profile:'取消'}),{code:'RUN_CANCELLED'});assert.throws(()=>port.current(),{code:'RUN_CANCELLED'});assert.throws(()=>tool({signal:controller.signal}),{code:'RUN_CANCELLED'});
 for(const input of [null,[],{}, {action:'other'}])await assert.rejects(tool().execute(input),{code:'PROFILE_TOOL_INVALID'});assert.equal(store.list({characterId:'observer'}).total,0);
});
test('Host lifetime guard and a durable decision key are required before any initial read',t=>{
 const {store,tool}=fixture(t);let reads=0;const spy={...store,get(){reads++;return null;}};
 for(const patch of [{assertCurrent:undefined},{sourceDecisionKey:undefined},{sourceDecisionKey:''},{sourceDecisionKey:' key '},{sourceDecisionKey:'key\n'},{source:undefined},{source:{kind:'manual'}}])assert.throws(()=>tool({store:spy,...patch}),TypeError);
 assert.throws(()=>tool({store:spy,assertCurrent:()=>false}),{code:'RUN_CANCELLED'});assert.equal(reads,0);
});
test('retired runs without an aborted signal cannot read or write or consume a decision',async t=>{
 const {store,subject,tool}=fixture(t);let active=true;const port=tool({assertCurrent:()=>{if(!active)throw Object.assign(new Error('stale run'),{code:'RUN_CANCELLED'})}});active=false;
 assert.throws(()=>port.current(),{code:'RUN_CANCELLED'});await assert.rejects(port.execute({action:'record',profile:'过期'}),{code:'RUN_CANCELLED'});await assert.rejects(port.execute({action:'skip'}),{code:'RUN_CANCELLED'});
 assert.equal(store.get({characterId:'observer',subject}),null);assert.equal(store.hasDecision({characterId:'observer',subject,sourceDecisionKey:'turn1'}),false);
});
test('lifetime is checked immediately before deciding and guard failures remain retryable',async t=>{
 const {store,subject,tool}=fixture(t);let calls=0;const port=tool({assertCurrent:()=>{if(++calls===3)throw Object.assign(new Error('revoked'),{code:'RUN_CANCELLED'})}});
 await assert.rejects(port.execute({action:'record',profile:'不可写'}),{code:'RUN_CANCELLED'});assert.equal(port.decisionResolved(),false);assert.equal(store.hasDecision({characterId:'observer',subject,sourceDecisionKey:'turn1'}),false);
 assert.equal((await port.execute({action:'record',profile:'重新检查有效后成功'})).ok,true);
});
test('all successful decision types block both actions after port reconstruction without blank profiles',async t=>{
 const {store,tool}=fixture(t);
 for(const [i,first] of [{action:'skip'},{action:'record'},{action:'record',profile:'有内容'}].entries())for(const action of ['record','skip']){
   const subject={kind:'human',platform:'qq',id:`subject-${i}-${action}`},options={subject,sourceDecisionKey:`key-${i}-${action}`};
   assert.equal((await tool(options).execute(first)).ok,true);
   const replay=tool(options),result=await replay.execute({action,profile:'重放不能写'});assert.equal(result.code,'PROFILE_DECISION_DUPLICATE');assert.equal(result.ok,false);assert.equal(replay.decisionResolved(),true);
   assert.equal(store.get({characterId:'observer',subject})?.profile??null,i===2?'有内容':null);
 }
 assert.equal(store.list({characterId:'observer'}).total,2);
});
test('invalid skip payloads do not consume the decision, and current returns a detached snapshot',async t=>{
 const {tool}=fixture(t);const port=tool();
 for(const input of [{action:'skip',profile:42},{action:'skip',profile:'\0'},{action:'skip',addressNames:'x'},{action:'skip',addressNames:[null]}])await assert.rejects(port.execute(input),{code:'PROFILE_INVALID'});
 assert.equal(port.decisionResolved(),false);await port.execute({action:'record',profile:'原文',addressNames:['称呼']});const copied=port.current();copied.profile='修改快照';copied.addressNames.push('额外');assert.equal(port.current().profile,'原文');assert.deepEqual(port.current().addressNames,['称呼']);
});
