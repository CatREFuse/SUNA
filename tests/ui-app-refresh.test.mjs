import test from 'node:test';
import assert from 'node:assert/strict';
import {createAppRefreshController} from '../src/ui/app-refresh.mjs';
const flush=async()=>{for(let index=0;index<16;index++)await Promise.resolve();};
function fixture(t,options={}){
  t.mock.timers.enable({apis:['setTimeout']});
  const calls=[],snapshots=[],runtimes=[],errors=[],settled=[],busy=[];
  const controller=createAppRefreshController({...options,request:(path,body,method,retried,signal)=>new Promise((resolve,reject)=>calls.push({path,body,method,retried,signal,resolve,reject})),onSnapshot:value=>snapshots.push(value),onRuntime:value=>runtimes.push(value),onError:error=>errors.push(error),onSuccess:()=>{},onSettled:()=>settled.push(true),onBusy:value=>busy.push(value)});
  t.after(()=>controller.close());
  const resolve=(start=0)=>calls.slice(start).forEach(call=>call.resolve({path:call.path,index:start}));
  return {controller,calls,snapshots,runtimes,errors,settled,busy,resolve};
}
test('hung initialization has a hard deadline even when the transport ignores AbortSignal',async t=>{
  const f=fixture(t),pending=f.controller.refresh();await flush();assert.equal(f.calls.length,3);
  assert.ok(f.calls.every(call=>call.method==='GET'&&call.body===undefined));t.mock.timers.tick(15000);await flush();assert.equal(await pending,false);assert.equal(f.errors[0].code,'APP_READ_TIMEOUT');assert.equal(f.settled.length,1);assert.deepEqual(f.busy,[true,false]);assert.ok(f.calls.every(call=>call.signal.aborted));
  f.resolve();await flush();assert.deepEqual(f.snapshots,[]);assert.deepEqual(f.runtimes,[]);
});
test('a successful snapshot is immediately available while only the runtime times out',async t=>{
  const f=fixture(t),pending=f.controller.refresh();await flush();f.calls.find(call=>call.path==='/snapshot').resolve({settings:{theme:'dark'}});f.calls.find(call=>call.path==='/bootstrap').resolve({csrfToken:'fixture'});await flush();assert.equal(f.snapshots.length,1);assert.equal(f.settled.length,0);
  t.mock.timers.tick(15000);await flush();assert.equal(await pending,false);assert.equal(f.snapshots[0].settings.theme,'dark');const retry=f.controller.refresh();await flush();assert.deepEqual(f.calls.slice(3).map(call=>call.path),['/snapshot','/runtime/status']);f.resolve(3);assert.equal(await retry,true);
});
test('refresh bursts coalesce into one tail and polls never enqueue extra work',async t=>{
  const f=fixture(t),first=f.controller.refresh();await flush();const tail=f.controller.refresh();assert.equal(f.controller.refresh(),tail);assert.equal(f.controller.refresh({queue:false}),first);await flush();assert.equal(f.calls.length,3);
  f.resolve();assert.equal(await first,true);await flush();assert.equal(f.calls.length,5);const next=f.controller.refresh();assert.notEqual(next,tail);assert.equal(f.controller.refresh(),next);
  f.resolve(3);assert.equal(await tail,true);await flush();assert.equal(f.calls.length,7);f.resolve(5);assert.equal(await next,true);assert.deepEqual(f.busy,[true,true,true,false]);assert.equal(f.settled.length,3);
});
test('failure keeps queued event refresh and a retry can recover failed bootstrap',async t=>{
  const f=fixture(t),first=f.controller.refresh();await flush();const tail=f.controller.refresh();f.calls.forEach(call=>call.reject(new Error('offline')));assert.equal(await first,false);await flush();assert.equal(f.calls.length,6);assert.equal(f.errors.length,1);
  f.resolve(3);assert.equal(await tail,true);assert.equal(f.snapshots.length,1);assert.equal(f.settled.length,2);
});
test('explicit navigation supersedes a hung wave and rejects stale A → B → A snapshots',async t=>{
  let target='a';
  const scoped=()=>'/snapshot?conversationId='+target;
  const scopedErrors=[];
  const f=fixture(t,{snapshotPath:scoped,onSnapshotError:(_error,path)=>scopedErrors.push(path)});
  const firstA=f.controller.refresh();
  await flush();
  const queued=f.controller.refresh({visibleOnly:true});
  target='b';
  const firstB=f.controller.refresh({supersede:true});
  await flush();
  target='a';
  const latestA=f.controller.refresh({supersede:true});
  await flush();
  assert.deepEqual(f.calls.filter(call=>call.path.startsWith('/snapshot')).map(call=>call.path),['/snapshot?conversationId=a','/snapshot?conversationId=b','/snapshot?conversationId=a']);
  assert.ok(f.calls.slice(0,6).every(call=>call.signal.aborted));
  f.calls[0].resolve({stale:true});
  f.calls[3].reject(new Error('stale failure'));
  assert.equal(await firstA,false);
  assert.equal(await firstB,false);
  assert.deepEqual(scopedErrors,[]);
  assert.deepEqual(f.snapshots,[]);
  f.resolve(6);
  assert.equal(await latestA,true);
  await flush();
  f.resolve(9);
  assert.equal(await queued,true);
  assert.deepEqual(f.snapshots.map(snapshot=>snapshot.index),[6,9]);
  assert.deepEqual(f.errors,[]);
});

test('only a failed snapshot reports a scoped history failure',async t=>{
  const scopedErrors=[];
  const f=fixture(t,{onSnapshotError:(_error,path)=>scopedErrors.push(path)});
  const first=f.controller.refresh();
  await flush();
  f.calls[0].resolve({settings:{}});
  f.calls[1].reject(new Error('runtime read failed'));
  f.calls[2].resolve({});
  assert.equal(await first,false);
  assert.deepEqual(scopedErrors,[]);
  const retry=f.controller.refresh();
  await flush();
  f.calls[3].reject(new Error('snapshot read failed'));
  f.calls[4].resolve({});
  assert.equal(await retry,false);
  assert.deepEqual(scopedErrors,['/snapshot']);
});

test('closing aborts active reads, settles the queued waiters, and ignores all late data',async t=>{
  const f=fixture(t),active=f.controller.refresh();await flush();const queued=f.controller.refresh();f.controller.close();assert.equal(await queued,false);assert.equal(await active,false);assert.ok(f.calls.every(call=>call.signal.aborted));f.resolve();await flush();assert.deepEqual(f.snapshots,[]);assert.deepEqual(f.runtimes,[]);assert.deepEqual(f.errors,[]);assert.deepEqual(f.settled,[]);assert.equal(await f.controller.refresh(),false);assert.equal(f.calls.length,3);
});
test('closing before initial request microtask never starts a fetch',async t=>{
  const f=fixture(t),pending=f.controller.refresh();f.controller.close();assert.equal(await pending,false);assert.equal(f.calls.length,0);
});
test('refresh retains the last valid snapshot when later reads fail',async t=>{
  const f=fixture(t),first=f.controller.refresh();await flush();f.resolve();await first;const snapshot=f.snapshots[0];const next=f.controller.refresh();await flush();f.calls.slice(3).forEach(call=>call.reject(new Error('temporary failure')));assert.equal(await next,false);assert.deepEqual(f.snapshots,[snapshot]);assert.equal(f.errors.length,1);
});

test('actual settings shell exposes retry after initial failure and never mounts settings with empty default data',async()=>{
  const [{readFile},{parse,compileTemplate},{parse:parseTemplate},ts,vm,Vue,{renderToString}]=await Promise.all([import('node:fs/promises'),import('@vue/compiler-sfc'),import('@vue/compiler-dom'),import('typescript'),import('node:vm'),import('vue'),import('@vue/server-renderer')]);
  const {descriptor}=parse(await readFile(new URL('../src/ui/ManagementApp.vue',import.meta.url),'utf8'));
  const main=parseTemplate(descriptor.template.content).children.find(node=>node.tag==='div');assert.ok(main);
  const compiled=compileTemplate({source:main.loc.source,filename:'ManagementApp.vue',id:'settings-load-regression'});assert.deepEqual(compiled.errors,[]);
  const module={exports:{}};vm.default.runInNewContext(ts.default.transpileModule(compiled.code,{compilerOptions:{module:ts.default.ModuleKind.CommonJS,target:ts.default.ScriptTarget.ES2022}}).outputText,{module,exports:module.exports,require:()=>Vue});
  async function render(overrides={}){let tree,retries=0;const ctx={section:'settings',visited:new Set(['settings']),nativeMac:false,loading:false,ready:false,diagnosticsOpen:false,refreshing:false,error:'读取超时',notice:'',state:{settings:{developerMode:false}},runtime:{},refresh:()=>retries++,report(){},toast(){},...overrides};const render=module.exports.render;
    const app=Vue.createSSRApp({setup:()=>ctx,render(...args){tree=render.call(this,...args);return tree;}});app.component('ManagementWorkspace',{render(){return Vue.h('main',this.$slots.default?.())}});app.component('SettingsView',{render:()=>Vue.h('form',{'data-settings':true})});app.component('Icon',{render:()=>Vue.h('span')});app.config.warnHandler=()=>{};const html=await renderToString(app);
    const findRetry=node=>!node||typeof node!=='object'?undefined:node.type==='button'&&node.props?.class==='button'?node:(Array.isArray(node.children)?node.children.map(findRetry).find(Boolean):typeof node.children?.default==='function'?node.children.default().map(findRetry).find(Boolean):undefined);
    const retry=findRetry(tree);return {html,retry,click(){retry?.props.onClick();return retries;}};
  }
  const failed=await render();assert.match(failed.html,/管理页面加载失败/);assert.doesNotMatch(failed.html,/data-settings/);assert.equal(failed.click(),1);
  const pending=await render({refreshing:true});assert.match(pending.html,/disabled/);assert.match(pending.html,/正在重试/);
  const initial=await render({loading:true});assert.match(initial.html,/正在加载/);assert.doesNotMatch(initial.html,/data-settings|管理页面加载失败/);
  const partial=await render({ready:true});assert.match(partial.html,/data-settings/);assert.doesNotMatch(partial.html,/管理页面加载失败/);
});

test('hidden windows drop queued automatic reads, while explicit refreshes still run',async t=>{
  const f=fixture(t);
  const page={hidden:false};
  const original=Object.getOwnPropertyDescriptor(globalThis,'document');
  Object.defineProperty(globalThis,'document',{value:page,configurable:true});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'document',original);else delete globalThis.document;});
  const active=f.controller.refresh();
  const event=f.controller.refresh({visibleOnly:true});
  await flush();page.hidden=true;f.resolve();assert.equal(await active,true);assert.equal(await event,false);
  assert.equal(f.calls.length,3);assert.equal(await f.controller.refresh({visibleOnly:true}),false);
  const explicit=f.controller.refresh();await flush();assert.equal(f.calls.length,5);
  f.resolve(3);assert.equal(await explicit,true);
  page.hidden=false;
  const poll=f.controller.refresh({queue:false,visibleOnly:true}),automatic=f.controller.refresh({visibleOnly:true});
  const required=f.controller.refresh();assert.equal(required,automatic);
  await flush();page.hidden=true;f.resolve(5);assert.equal(await poll,true);await flush();assert.equal(f.calls.length,9);
  f.resolve(7);assert.equal(await required,true);
});
