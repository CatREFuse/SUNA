import test from 'node:test';import assert from 'node:assert/strict';
import {LEGACY_AUTO_RESTORE_ERROR,LEGACY_AUTO_RECORD,describeLegacyAutoRestore,maintainLegacyAuto,legacyAutoRevision,preservedLegacyAutoPolicy} from '../plugins/suna-dsh/legacy-auto-maintenance.mjs';
const binding={contextId:'ctx_group',sessionId:'suna-'+'a'.repeat(32),characterId:'role',conversationId:'group',channel:'onebot',kind:'group'};
function fixture(sandbox='danger-full-access',approval='ask'){
 const header={id:binding.sessionId,cwd:'/tmp/isolated',version:4};const events=[{seq:0,time:1,type:'permission/preset',data:{preset:'auto'}},{seq:1,time:1,type:'sandbox/mode',data:{mode:sandbox}},{seq:2,time:1,type:'approval/policy',data:{policy:approval}},{seq:3,time:1,type:'plugin:qa/history',ignorable:true,data:{unchanged:'PRIVATE_FIXTURE_SENTINEL'}}];let appends=0,closed=0;
 const persistence={async open(){return {header,inheritedEventCount:0,read:async()=>({events:[...events]}),append:async batch=>{appends++;events.push(...batch)},flush:async()=>{},close:async()=>{closed++}}}};
 const call=(action,expectedRevision,patch={})=>maintainLegacyAuto({persistence,binding,validateCurrent:async()=>{},verifyNative:async()=>{},action,expectedRevision,...patch});return {events,header,persistence,call,appends:()=>appends,closed:()=>closed};
}
test('only the exact official restore error is classified; no automatic side effects',()=>{
 const e=Error(LEGACY_AUTO_RESTORE_ERROR);assert.equal(describeLegacyAutoRestore(e).code,'LEGACY_AUTO_RESTORE_REQUIRED');for(const text of ['unrelated',LEGACY_AUTO_RESTORE_ERROR+' extra']){const other=Error(text);assert.equal(describeLegacyAutoRestore(other),other);}
});
test('explicit migration only appends guard-first conservative policy facts, preserving header and history',async()=>{
 const f=fixture(),before=structuredClone(f.events);const preview=await f.call('inspect');assert.equal(f.appends(),0);const result=await f.call('migrate',preview.revision);assert.equal(result.status,'migrated');assert.deepEqual(f.events.slice(0,before.length),before);assert.equal(f.events[before.length].type,LEGACY_AUTO_RECORD);assert.deepEqual(result.permission,{preset:'workspace-write',sandbox:'workspace-write',approval:'ask'});assert(!JSON.stringify(result).includes('PRIVATE_FIXTURE_SENTINEL'));assert.equal(f.closed(),4);
});
test('stale revisions, unknown approval and stricter read-only states cannot be widened',async()=>{
 const stale=fixture();await assert.rejects(stale.call('migrate','b'.repeat(64)),{code:'LEGACY_AUTO_REVISION_CONFLICT'});assert.equal(stale.appends(),0);
 for(const [mode,approval] of [['read-only','ask'],['danger-full-access','never'],['unknown','ask']]){const f=fixture(mode,approval);await assert.rejects(f.call('inspect'),{code:'LEGACY_AUTO_POLICY_UNPROVEN'});assert.equal(f.appends(),0);}
});
test('retries are idempotent and preserve later conversation events',async()=>{
 const f=fixture(),{revision}=await f.call('inspect');await f.call('migrate',revision);f.events.push({type:'plugin:qa/later',seq:f.events.length,time:2,ignorable:true,data:{keep:true}});const n=f.events.length;assert.equal((await f.call('migrate',revision)).status,'already-migrated');assert.equal(f.events.length,n);assert.equal(f.appends(),1);
});
test('binding drift after writer acquisition is rejected before append',async()=>{
 const f=fixture(),{revision}=await f.call('inspect');let calls=0;await assert.rejects(f.call('migrate',revision,{validateCurrent:async()=>{if(++calls===2)throw Object.assign(Error('changed'),{code:'CHANGED'})}}),{code:'CHANGED'});assert.equal(f.appends(),0);assert.equal(f.closed(),4);
});
test('busy official ownership does not mutate, wait, or retry',async()=>{
 const f=fixture();f.persistence.open=async()=>{throw Object.assign(Error('busy'),{name:'SessionAlreadyOwnedError'})};await assert.rejects(f.call('migrate','a'.repeat(64)),{code:'LEGACY_AUTO_SESSION_BUSY'});assert.equal(f.appends(),0);
});
test('partial official append is recoverable without restoring Auto or discarding newer events',async()=>{
 const f=fixture(),{revision}=await f.call('inspect');let first=true;const original=f.persistence.open;
 f.persistence.open=async(...args)=>{const h=await original(...args);if(first&&args[1]==='write'){first=false;h.append=async batch=>{f.events.push(batch[0]);throw Error('simulated uncertain write')};}return h};
 await assert.rejects(f.call('migrate',revision),{code:'LEGACY_AUTO_COMMIT_UNCERTAIN'});assert.equal((await f.call('inspect')).status,'incomplete');assert.equal((await f.call('migrate',revision)).status,'migrated');assert.equal(f.events.filter(e=>e.type===LEGACY_AUTO_RECORD).length,1);
});
test('an interrupted intent plus unrelated events is an explicit conflict',async()=>{
 const f=fixture(),{revision}=await f.call('inspect');await f.call('migrate',revision);f.events.splice(-2);f.events.push({type:'plugin:qa/later',seq:f.events.length,time:2,ignorable:true,data:{keep:true}});await assert.rejects(f.call('migrate',revision),{code:'LEGACY_AUTO_RECOVERY_CONFLICT'});
});
test('migrated policy suppresses broader automatic lease and mismatched effective policy is rejected',async()=>{
 const f=fixture(),{revision}=await f.call('inspect');await f.call('migrate',revision);const session={id:binding.sessionId,snapshotEvents:()=>f.events};assert(preservedLegacyAutoPolicy(session,binding.contextId,{sandbox:'workspace-write',approval:'ask'}));assert.throws(()=>preservedLegacyAutoPolicy(session,binding.contextId,{sandbox:'danger-full-access',approval:'never'}),{code:'LEGACY_AUTO_RECOVERY_CONFLICT'});assert.throws(()=>preservedLegacyAutoPolicy(session,'ctx_other',{sandbox:'workspace-write',approval:'ask'}),{code:'LEGACY_AUTO_RECOVERY_CONFLICT'});
});
test('normal, private and live Auto without maintenance record retain their existing rules',()=>{
 for(const preset of ['auto','workspace-write','read-only'])assert.equal(preservedLegacyAutoPolicy({id:'normal',snapshotEvents:()=>[{type:'permission/preset',data:{preset}}]},'any',{sandbox:'danger-full-access',approval:'never'}),false);
});
test('native-format refusal and stale revision happen before any official write open',async()=>{
 const f=fixture(),opens=[],old=f.persistence.open;f.persistence.open=async(...args)=>{opens.push(args[1]);return old(...args)};
 await assert.rejects(f.call('migrate','f'.repeat(64)),{code:'LEGACY_AUTO_REVISION_CONFLICT'});assert.deepEqual(opens,['read']);opens.length=0;
 await assert.rejects(f.call('migrate','f'.repeat(64),{verifyNative:async()=>{throw Object.assign(Error('unsupported native format'),{code:'LEGACY_AUTO_FORMAT_UNVERIFIED'})}}),{code:'LEGACY_AUTO_FORMAT_UNVERIFIED'});assert.deepEqual(opens,['read']);assert.equal(f.appends(),0);
});
test('a supported further tightening remains protected, and inherited foreign guards do not bind a new session',async()=>{
 const f=fixture(),{revision}=await f.call('inspect');await f.call('migrate',revision);const session={id:binding.sessionId,snapshotEvents:()=>f.events};assert.deepEqual(preservedLegacyAutoPolicy(session,binding.contextId,{sandbox:'read-only',approval:'ask'}),{sandbox:'read-only',approval:'ask'});assert.equal(preservedLegacyAutoPolicy({...session,id:'a-new-fork'},'ctx_new',{sandbox:'workspace-write',approval:'ask'}),false);
});
