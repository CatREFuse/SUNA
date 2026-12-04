import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import fs from 'node:fs/promises';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
import {resolveChannelGroupScheduler,mergeChannelGroupScheduler} from '../src/core/group-scheduler.mjs';
const clone=value=>JSON.parse(JSON.stringify(value));
const settings=(version=4,overrides={},legacy={})=>({version,theme:'light',petEnabled:false,developerMode:false,groupScheduler:legacy,channelGroupScheduler:overrides,channelGroupSchedulerEffective:resolveChannelGroupScheduler(legacy,overrides)});
const mount=(t,state=settings(),active=false,options={})=>componentFixture(t,'components/GroupSchedulerSettings.vue',{settings:state,active,supported:true},{...options,globals:{AbortController,setTimeout,clearTimeout,...options.globals}});
function saved(previous,patch){return settings(previous.version+1,mergeChannelGroupScheduler(previous.channelGroupScheduler,patch),previous.groupScheduler)}
function retrySettings(version=4,overrides={},legacy={}){const state=settings(version,overrides,legacy);state.channelGroupSchedulerEffective.decisionRetryCount=overrides.decisionRetryCount??3;return state}
function oldSettings(version=4,overrides={}){const state=settings(version,overrides);delete state.channelGroupSchedulerEffective.decisionRetryCount;return state}

test('global settings require explicit backend capability even with a complete DTO',async t=>{
 const {ui,props,calls}=await componentFixture(t,'components/GroupSchedulerSettings.vue',{settings:settings(),active:true},{globals:{AbortController,setTimeout,clearTimeout}});
 assert.equal(ui.ready.value,false);ui.update('historyLimit','48');assert.equal(await ui.save(),false);assert.equal(calls.length,0);
 props.supported=true;await nextTick();assert.equal(ui.ready.value,true);ui.update('historyLimit','48');
 props.supported=false;await nextTick();assert.equal(ui.dirty.value,true);assert.equal(ui.value('historyLimit'),'48');assert.equal(await ui.save(),false);assert.equal(calls.length,0);
 props.supported=true;await nextTick();assert.equal(ui.ready.value,true);assert.equal(ui.value('historyLimit'),'48');
});

test('capability loss during PATCH keeps the draft and does not announce success',async t=>{
 const initial=settings(),{ui,props,calls,events}=await mount(t,initial);
 ui.update('historyLimit','48');const saving=ui.save();props.supported=false;await nextTick();
 await settle(calls[0],saved(initial,calls[0].body.channelGroupScheduler));assert.equal(await saving,false);
 assert.equal(ui.dirty.value,true);assert.equal(ui.value('historyLimit'),'48');assert.equal(ui.reloadRequired.value,true);assert.equal(events.filter(([name])=>name==='notice').length,0);
});

test('Channel form submits only changed settings with version and exact seconds/milliseconds conversion',async t=>{
 const state=settings(),{ui,calls,events}=await mount(t,state);
 ui.update('humanMessages',false);ui.update('characterMessages',false);ui.update('enabled',false);
 ui.update('idleMs','2.125');ui.update('historyLimit','32');ui.update('directDebounceMs','1.25');ui.update('followupBatches','0');ui.update('messageThreshold','25');ui.update('maxAutoTurns','0');ui.update('decisionTimeoutMs','20.5');ui.update('decisionPrompt','  自定义规则\n保留换行\t与缩进  ');
 const pending=ui.save(),call=calls.at(-1);
 assert.equal(call.url,'/settings');assert.equal(call.method,'PATCH');assert.equal(call.body.expectedVersion,4);
 assert.deepEqual(Object.keys(call.body).sort(),['channelGroupScheduler','expectedVersion']);
 assert.deepEqual(call.body.channelGroupScheduler,{enabled:false,humanMessages:false,characterMessages:false,historyLimit:32,directDebounceMs:1250,followupBatches:0,idleMs:2125,messageThreshold:25,maxAutoTurns:0,decisionTimeoutMs:20500,decisionPrompt:'  自定义规则\n保留换行\t与缩进  '});
 assert.equal(ui.busy.value,true);ui.update('idleMs','3');assert.equal(ui.value('idleMs'),'2.125');assert.equal(await ui.save(),false);
 await settle(call,saved(state,call.body.channelGroupScheduler));assert.equal(await pending,true);assert.equal(ui.dirty.value,false);assert.equal(ui.value('idleMs'),'2.125');assert.equal(events.filter(e=>e[0]==='notice').length,1);
});

test('numeric limits, integer milliseconds and prompt validation block unsafe saves',async t=>{
 const {ui,calls}=await mount(t);
 const invalid=[['idleMs','0.009'],['historyLimit','1001'],['directDebounceMs','60.001'],['followupBatches','21'],['messageThreshold','0'],['maxAutoTurns','1.5'],['decisionTimeoutMs','0.999'],['decisionTimeoutMs','121'],['idleMs','1.0001'],['idleMs',''],['idleMs','1e2'],['decisionPrompt','\t\n'],['decisionPrompt','x\u0000y'],['decisionPrompt','x'.repeat(8001)]];
 for(const [key,value] of invalid){ui.discard();ui.update(key,value);assert.equal(ui.validation.value.valid,false,`${key}=${value.slice(0,20)}`);assert.equal(await ui.save(),false)}
 ui.discard();ui.update('idleMs','180');assert.equal(ui.validation.value.valid,true,JSON.stringify(ui.validation.value));assert.equal(calls.length,0);
});

test('restoring inheritance is a local null draft and reads resulting inherited values only from save reply',async t=>{
 const initial=settings(7,{enabled:false,idleMs:2500,decisionPrompt:'覆盖提示词'},{enabled:true,idleMs:4000});
 const {ui,calls}=await mount(t,initial);assert.equal(ui.value('idleMs'),'2.5');
 ui.restore('idleMs');assert.equal(ui.value('idleMs'),null);assert.equal(ui.isInherited('idleMs'),true);assert.equal(calls.length,0);
 ui.undoRestore('idleMs');assert.equal(ui.value('idleMs'),'2.5');ui.restoreAll();
 assert.deepEqual(clone(ui.draft.value),{enabled:null,idleMs:null,decisionPrompt:null});
 const pending=ui.save(),call=calls.at(-1);assert.deepEqual(call.body.channelGroupScheduler,{enabled:null,idleMs:null,decisionPrompt:null});
 await settle(call,saved(initial,call.body.channelGroupScheduler));assert.equal(await pending,true);assert.equal(ui.value('idleMs'),'30');assert.equal(ui.value('enabled'),true);assert.notEqual(ui.value('decisionPrompt'),'覆盖提示词');
 ui.update('humanMessages',false);ui.restore('humanMessages');assert.equal(ui.dirty.value,false);assert.equal(ui.restorable.value,false);
});

test('category switches and new snapshots preserve draft and require explicit rebase before saving',async t=>{
 const initial=settings(),{ui,props,calls}=await mount(t,initial,true);
 ui.update('idleMs','3');props.active=false;await nextTick();props.settings=settings(5,{messageThreshold:25});await nextTick();props.active=true;await nextTick();
 assert.equal(ui.value('idleMs'),'3');assert.equal(ui.value('messageThreshold'),'15');assert.equal(ui.newerVersion.value,true);assert.equal(await ui.save(),false);assert.equal(calls.length,0);
 ui.keepDraft();assert.equal(ui.value('idleMs'),'3');assert.equal(ui.value('messageThreshold'),'25');assert.equal(ui.conflicted.value,false);
 const pending=ui.save(),call=calls.at(-1);assert.deepEqual(call.body,{expectedVersion:5,channelGroupScheduler:{idleMs:3000}});
 await settle(call,saved(props.settings,call.body.channelGroupScheduler));assert.equal(await pending,true);
});

test('CAS failure preserves draft through reread and needs explicit local-change confirmation',async t=>{
 const {ui,calls}=await mount(t);ui.update('decisionPrompt','本地未保存\n草稿');
 const pending=ui.save();calls.at(-1).reject(Object.assign(new Error('设置版本冲突'),{status:409}));assert.equal(await pending,false);
 assert.equal(ui.reloadRequired.value,true);assert.equal(ui.value('decisionPrompt'),'本地未保存\n草稿');
 const reading=ui.reload(),get=calls.at(-1);assert.equal(get.url,'/settings');assert.equal(get.body,undefined);
 await settle(get,settings(6,{decisionPrompt:'远端提示词',maxAutoTurns:8}));await reading;
 assert.equal(ui.value('decisionPrompt'),'本地未保存\n草稿');assert.equal(await ui.save(),false);
 ui.keepDraft();assert.equal(ui.value('maxAutoTurns'),'8');assert.equal(ui.value('decisionPrompt'),'本地未保存\n草稿');
 ui.discard();assert.equal(ui.value('decisionPrompt'),'远端提示词');assert.equal(ui.dirty.value,false);
});

test('failed reread and stale responses cannot replace a newer snapshot or discard local edits',async t=>{
 const {ui,props,calls}=await mount(t);ui.update('maxAutoTurns','7');
 const reading=ui.reload();props.settings=settings(9,{messageThreshold:28});await nextTick();await settle(calls.at(-1),settings(6));assert.equal(await reading,false);
 assert.equal(ui.latest.value.version,9);assert.equal(ui.value('maxAutoTurns'),'7');assert.match(ui.error.value,/较旧/);
 const failed=ui.reload();calls.at(-1).reject(new Error('网络不可用'));assert.equal(await failed,false);assert.equal(ui.value('maxAutoTurns'),'7');
 ui.keepDraft();assert.equal(ui.baseline.value.version,9);assert.equal(ui.value('messageThreshold'),'28');
});

test('missing effective DTO renders unavailable, retries without fake defaults, and ignores incomplete save acknowledgements',async t=>{
 const {ui,calls,events}=await mount(t,{version:1,theme:'light',developerMode:false,petEnabled:false},true);
 assert.equal(ui.ready.value,false);assert.equal(ui.value('idleMs'),undefined);assert.equal(calls.length,1);
 await settle(calls[0],{version:1});await nextTick();assert.equal(ui.ready.value,false);assert.match(ui.error.value,/尚未提供/);
 const reload=ui.reload();await settle(calls.at(-1),settings());assert.equal(await reload,true);assert.equal(ui.ready.value,true);
 ui.update('idleMs','3');const save=ui.save();await settle(calls.at(-1),settings(5));assert.equal(await save,false);assert.equal(ui.value('idleMs'),'3');assert.equal(ui.dirty.value,true);assert.equal(events.length,0);
});

test('actual settings page keeps scheduler mounted and replaces legacy global toggle',async()=>{
 const source=await fs.readFile(new URL('../src/ui/views/SettingsView.vue',import.meta.url),'utf8');
 assert.match(source,/<GroupSchedulerSettings v-show="settingsTab==='group'" :settings="state.settings"/);
 assert.match(source,/:supported="state.capabilities\?\.channelGroupSchedulerV2===true"/);
 assert.doesNotMatch(source,/settings\(\{groupScheduler:/);
 const component=await fs.readFile(new URL('../src/ui/components/GroupSchedulerSettings.vue',import.meta.url),'utf8');
 assert.match(component,/仅用于 Channel 群聊/);assert.doesNotMatch(component,/<select\b|type="number"/);
});

function hangingOptions(){
 const timers=new Map(),calls=[];let id=0;
 return {
  calls,
  expire(){const entries=[...timers.values()];timers.clear();for(const callback of entries)callback()},
  options:{
   globals:{setTimeout(callback,delay){assert.equal(delay,15000);timers.set(++id,callback);return id},clearTimeout(id){timers.delete(id)}},
   modules:{'../api':{request(url,body,method,retried,signal){const call={url,body,method,signal};calls.push(call);return new Promise((resolve,reject)=>Object.assign(call,{resolve,reject}))}}}
  }
 };
}

test('hung GET is bounded even when adapter ignores abort, releases busy and rejects late response',async t=>{
 const timed=hangingOptions(),{ui}=await mount(t,settings(),false,timed.options);ui.update('idleMs','3');
 const pending=ui.reload();assert.equal(ui.busy.value,true);timed.expire();assert.equal(await pending,false);assert.equal(ui.busy.value,false);assert.equal(timed.calls[0].signal.aborted,true);assert.equal(ui.value('idleMs'),'3');assert.match(ui.error.value,/超时/);
 timed.calls[0].resolve(settings(50,{idleMs:9000}));await nextTick();assert.equal(ui.latest.value.version,4);assert.equal(ui.value('idleMs'),'3');
 const retry=ui.reload();timed.calls[1].resolve(settings());assert.equal(await retry,true);assert.equal(ui.value('idleMs'),'3');
});

test('hung PATCH cannot retry until reread and explicit rebase even when server version is unchanged',async t=>{
 const timed=hangingOptions(),{ui}=await mount(t,settings(),false,timed.options);ui.update('idleMs','3');
 const pending=ui.save();timed.expire();assert.equal(await pending,false);assert.equal(ui.busy.value,false);assert.match(ui.error.value,/保存结果未确认/);assert.equal(ui.reloadRequired.value,true);assert.equal(ui.rebaseRequired.value,true);assert.equal(await ui.save(),false);
 const reread=ui.reload();timed.calls[1].resolve(settings());await reread;assert.equal(ui.reloadRequired.value,false);assert.equal(await ui.save(),false);
 ui.keepDraft();assert.equal(ui.conflicted.value,false);assert.equal(ui.value('idleMs'),'3');
 timed.calls[0].resolve(settings(30,{idleMs:3000}));await nextTick();assert.equal(ui.latest.value.version,4);assert.equal(ui.dirty.value,true);
});

test('unmount aborts in-flight save and late completion emits no confirmation',async t=>{
 const cleanups=[],localT={after(fn){cleanups.push(fn)}},timed=hangingOptions();
 const {ui,events}=await mount(localT,settings(),false,timed.options);t.after(()=>cleanups.forEach(fn=>fn()));
 ui.update('idleMs','3');const pending=ui.save();cleanups.splice(0).forEach(fn=>fn());assert.equal(timed.calls[0].signal.aborted,true);assert.equal(await pending,false);
 timed.calls[0].resolve(settings(5,{idleMs:3000}));await nextTick();assert.deepEqual(events,[]);assert.equal(ui.dirty.value,true);
});

test('retry count is shown only from effective server capability and saves zero as an explicit override',async t=>{
 const initial=retrySettings(),{ui,calls}=await mount(t,initial);
 assert.equal(ui.retrySupported.value,true);assert.equal(ui.value('decisionRetryCount'),'3');
 ui.update('decisionRetryCount','0');assert.equal(ui.validation.value.valid,true);
 const saving=ui.save(),call=calls.at(-1);assert.deepEqual(call.body,{channelGroupScheduler:{decisionRetryCount:0},expectedVersion:4});
 await settle(call,retrySettings(5,{decisionRetryCount:0}));assert.equal(await saving,true);assert.equal(ui.value('decisionRetryCount'),'0');assert.equal(ui.dirty.value,false);
});

test('retry count rejects fractions, coercion and out-of-range values without requests',async t=>{
 const {ui,calls}=await mount(t,retrySettings());
 for(const value of ['-1','4','1.5','NaN','1e2','']){ui.discard();ui.update('decisionRetryCount',value);assert.equal(ui.validation.value.valid,false,value);assert.equal(await ui.save(),false)}
 for(const value of ['0','1','2','3']){ui.discard();ui.update('decisionRetryCount',value);assert.equal(ui.validation.value.valid,true,value)}
 assert.equal(calls.length,0);
});

test('restoring retry inheritance keeps a null draft until the confirmed save supplies the effective value',async t=>{
 const initial=retrySettings(8,{decisionRetryCount:1}),{ui,calls}=await mount(t,initial);
 ui.restore('decisionRetryCount');assert.equal(ui.value('decisionRetryCount'),null);assert.equal(calls.length,0);
 ui.undoRestore('decisionRetryCount');assert.equal(ui.value('decisionRetryCount'),'1');ui.restore('decisionRetryCount');
 const saving=ui.save(),call=calls.at(-1);assert.deepEqual(call.body,{channelGroupScheduler:{decisionRetryCount:null},expectedVersion:8});
 await settle(call,retrySettings(9));assert.equal(await saving,true);assert.equal(ui.value('decisionRetryCount'),'3');assert.equal(ui.dirty.value,false);
});

test('an old service hides retry and cannot receive an invented retry value or null reset',async t=>{
 const initial=oldSettings(4,{decisionRetryCount:1}),{ui,calls}=await mount(t,initial);
 assert.equal(ui.ready.value,true);assert.equal(ui.retrySupported.value,false);assert.equal(ui.value('decisionRetryCount'),undefined);
 ui.update('decisionRetryCount','3');ui.restore('decisionRetryCount');ui.restoreAll();assert.equal(ui.dirty.value,false);assert.equal(ui.canRestore('decisionRetryCount'),false);
 ui.update('humanMessages',false);const saving=ui.save(),call=calls.at(-1);assert.deepEqual(call.body.channelGroupScheduler,{humanMessages:false});
 await settle(call,oldSettings(5,{humanMessages:false}));assert.equal(await saving,true);assert.equal(ui.ready.value,true);
});

test('losing retry capability preserves its draft and blocks unknown-field submission until capability returns',async t=>{
 const {ui,props,calls}=await mount(t,retrySettings(4,{decisionRetryCount:2}));ui.update('decisionRetryCount','3');
 props.settings=oldSettings(5);await nextTick();assert.equal(ui.retrySupported.value,false);assert.equal(ui.retryUnavailableDraft.value,true);assert.equal(ui.value('decisionRetryCount'),'3');assert.equal(await ui.save(),false);assert.equal(calls.length,0);
 props.settings=retrySettings(6);await nextTick();assert.equal(ui.retrySupported.value,true);assert.equal(ui.value('decisionRetryCount'),'3');assert.equal(await ui.save(),false);
 ui.keepDraft();const saving=ui.save(),call=calls.at(-1);assert.deepEqual(call.body,{channelGroupScheduler:{decisionRetryCount:3},expectedVersion:6});
 await settle(call,retrySettings(7,{decisionRetryCount:3}));assert.equal(await saving,true);
});

test('a retry save without matching server acknowledgement retains draft and reports no success',async t=>{
 const {ui,calls,events}=await mount(t,retrySettings(4,{decisionRetryCount:2}));ui.update('decisionRetryCount','3');
 const saving=ui.save();await settle(calls.at(-1),oldSettings(5));assert.equal(await saving,false);assert.equal(ui.value('decisionRetryCount'),'3');assert.equal(ui.dirty.value,true);assert.equal(events.filter(([name])=>name==='notice').length,0);
});

test('retry row remains in participation settings with integer input and server-gated visibility',async()=>{
 const source=await fs.readFile(new URL('../src/ui/components/GroupSchedulerSettings.vue',import.meta.url),'utf8');
 assert.match(source,/<div v-if="retrySupported" class="settings-card-row numeric-row">\s*<label for="scheduler-decisionRetryCount">失败重试次数<\/label>/);
 assert.match(source,/<input id="scheduler-decisionRetryCount"[^>]+inputmode="numeric"/);
 assert.match(source,/<label for="scheduler-decisionTimeoutMs">单次判断超时<\/label>/);
 assert.match(source,/aria-label="单次判断超时恢复继承"/);
 assert.doesNotMatch(source,/<select\b|type="number"/);
});
