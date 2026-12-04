import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick,watch} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
const a={id:'interaction_a',kind:'request_credentials',status:'pending',version:1,characterId:'role_a',conversationId:'conversation_a',title:'服务凭证',fields:[{key:'token',label:'令牌',type:'password',required:true}],credentialVersion:0};
const b={...a,id:'interaction_b',characterId:'role_b',conversationId:'conversation_b'};
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject}};
const conflict=code=>Object.assign(Error('原表单已更新'),{code});
async function setup(t,{phase='refresh',code='VERSION_CONFLICT'}={}){
 const listeners=new Map(),document={hidden:false,addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:(name,fn)=>{if(listeners.get(name)===fn)listeners.delete(name)}},late=deferred(),native=deferred(),calls=[],cleanups=[];let apiCount=0,nativeStarted=false;
 const api={request:async(url,body,method,retried,signal)=>{calls.push({url,body,signal});apiCount++;if(phase==='initial'&&apiCount===1)return late.promise;if(url.includes('interaction_b'))return b;if(apiCount===1)return a;return late.promise}};
 const fixture=await componentFixture({after:fn=>cleanups.push(fn)},'components/InteractionCard.vue',{interaction:a,active:true},{globals:{AbortController,document},modules:{'../api':api},window:{sandbook:{submitCredentials:async()=>{if(phase==='native'){nativeStarted=true;return native.promise;}throw conflict(code)}}}});
 let unmounted=false;const unmount=()=>{if(!unmounted){unmounted=true;for(const fn of cleanups)fn()}};t.after(unmount);
 fixture.ui.values.value={token:'fixture-a'};const action=fixture.ui.action();
 for(let i=0;i<30;i++){await Promise.resolve();if(phase==='initial'&&calls.length===1||phase==='native'&&nativeStarted||phase==='refresh'&&calls.length===2)break}
 if(phase==='native')assert.equal(nativeStarted,true);
 if(phase==='refresh'){assert.equal(calls.length,2);assert.equal(calls[0].url,calls[1].url);assert(calls[1].url.includes('/conversation_a/'));assert.equal(calls[0].signal,calls[1].signal);assert(calls[1].signal)}
 return {...fixture,late,native,calls,action,document,listeners,unmount};
}
for(const phase of ['initial','native','refresh'])for(const mode of ['switch','inactive','hidden','unmount'])for(const outcome of ['resolve','reject'])test(`${phase} delayed ${outcome} cannot mutate card after ${mode}`,async t=>{
 const f=await setup(t,{phase});
 if(mode==='switch'){f.props.interaction=b;await nextTick();f.ui.values.value={token:'fixture-b-new'};f.ui.error.value='B current error';}
 if(mode==='inactive'){f.props.active=false;await nextTick();}
 if(mode==='hidden'){f.document.hidden=true;f.listeners.get('visibilitychange')();await nextTick();}
 if(mode==='unmount')f.unmount();
 assert.equal(f.calls[0].signal.aborted,true);
 const before={id:f.ui.current.value.id,status:f.ui.current.value.status,values:{...f.ui.values.value},error:f.ui.error.value,busy:f.ui.busy.value},late=phase==='native'?f.native:f.late;
 if(outcome==='resolve')late.resolve(phase==='native'?{interaction:{...a,status:'saved',version:2,savedKeys:['token']}}:{...a,status:'saved',version:2,savedKeys:['token']});else late.reject(conflict('VERSION_CONFLICT'));
 await f.action;await nextTick();assert.deepEqual({id:f.ui.current.value.id,status:f.ui.current.value.status,values:{...f.ui.values.value},error:f.ui.error.value,busy:f.ui.busy.value},before);
});
for(const mode of ['switch','inactive','hidden','unmount'])for(const outcome of ['resolve','reject'])test(`closed-conflict recovery delayed ${outcome} remains retired after ${mode}`,async t=>{
 const f=await setup(t,{phase:'refresh',code:'INTERACTION_CLOSED'});if(mode==='switch'){f.props.interaction=b;await nextTick();f.ui.values.value={token:'fixture-b-new'};f.ui.error.value='B error'}else if(mode==='inactive'){f.props.active=false;await nextTick()}else if(mode==='hidden'){f.document.hidden=true;f.listeners.get('visibilitychange')()}else f.unmount();
 const before={id:f.ui.current.value.id,status:f.ui.current.value.status,values:{...f.ui.values.value},error:f.ui.error.value};outcome==='resolve'?f.late.resolve({...a,status:'saved',version:2}):f.late.reject(Error('late recovery failed'));await f.action;assert.deepEqual({id:f.ui.current.value.id,status:f.ui.current.value.status,values:{...f.ui.values.value},error:f.ui.error.value},before);
});
test('recovery captures original URL and ignores scope changes before the Vue watcher flush',async t=>{const f=await setup(t),history=[];const stop=watch(f.ui.current,value=>history.push(value.id+':'+value.status),{flush:'sync'});t.after(stop);f.late.resolve({...a,status:'saved',version:2});f.props.interaction=b;await f.action;await nextTick();assert(!history.includes('interaction_a:saved'));assert.equal(f.ui.current.value.id,b.id);assert(f.calls.every(call=>call.url.includes('/conversation_a/')));});
test('same id in another conversation or role is a new scope and cannot inherit recovery',async t=>{const f=await setup(t);f.props.interaction={...b,id:a.id};await nextTick();f.ui.values.value={token:'fixture-b'};f.late.resolve({...a,status:'saved',version:2});await f.action;assert.equal(f.ui.current.value.conversationId,b.conversationId);assert.equal(f.ui.values.value.token,'fixture-b');});
for(const outcome of ['pending','closed','reject'])test(`visible original card recovery ${outcome} preserves intended draft/error behavior`,async t=>{const f=await setup(t);if(outcome==='reject')f.late.reject(Error('read failed'));else f.late.resolve({...a,version:2,status:outcome==='closed'?'saved':'pending',savedKeys:outcome==='closed'?['token']:undefined});await f.action;assert.equal(f.ui.busy.value,false);if(outcome==='closed'){assert.equal(f.ui.current.value.status,'saved');assert.equal(f.ui.error.value,'');assert.deepEqual(Object.keys(f.ui.values.value),[])}else{assert.equal(f.ui.values.value.token,'fixture-a');assert.equal(f.ui.error.value,'原表单已更新')}});
