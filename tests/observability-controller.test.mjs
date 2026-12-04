import test from 'node:test';
import assert from 'node:assert/strict';
import {createObservabilityController} from '../src/ui/observability-controller.mjs';
const tick = async () => { for (let i=0;i<8;i++) await Promise.resolve(); };
function fixture() {
  let context={enabled:true,conversationId:'a',category:'runtime-loop'};
  const calls=[],states=[];
  const controller=createObservabilityController({readContext:()=>context,onChange:state=>states.push(state),request:(...args)=>new Promise((resolve,reject)=>calls.push({args,resolve,reject}))});
  return {controller,calls,states,set context(value){context=value},get context(){return context},get state(){return states.at(-1)}};
}
const page = (items=[],extra={}) => ({items,summary:{fromServer:true},hasMore:false,nextBeforeSequence:null,...extra});
test('latest round replaces old records and cursor while fixed history survives a newer round',async()=>{
 const f=fixture();f.context={...f.context,category:'all',roundSelection:'latest'};
 const first=f.controller.setContext();await tick();assert.match(f.calls[0].args[0],/roundScope=latest/);assert.doesNotMatch(f.calls[0].args[0],/category=/);
 f.calls[0].resolve(page([{id:'r1-new',sequence:4}],{rounds:[],selectedRoundId:'r1',hasMore:true,nextBeforeSequence:4}));await first;
 const older=f.controller.more();await tick();assert.match(f.calls[1].args[0],/roundScope=round&roundId=r1&beforeSequence=4/);
 f.calls[1].resolve(page([{id:'r1-old',sequence:2}],{rounds:[],selectedRoundId:'r1'}));await older;
 const refresh=f.controller.refresh();await tick();f.calls[2].resolve(page([{id:'r2',sequence:8}],{rounds:[],selectedRoundId:'r2',hasMore:true,nextBeforeSequence:8}));await refresh;
 assert.deepEqual(f.state.page.items.map(row=>row.id),['r2']);assert.equal(f.state.page.nextBeforeSequence,8);
 f.context={...f.context,roundSelection:'round:r1/encoded'};const historical=f.controller.setContext();assert.equal(f.state.page,null);await tick();assert.match(f.calls[3].args[0],/roundScope=round&roundId=r1%2Fencoded/);f.calls[3].resolve(page([],{rounds:[],selectedRoundId:'r1/encoded'}));await historical;
 f.controller.onEvent({type:'conversation-observability.changed',conversationId:'a'});await tick();assert.match(f.calls[4].args[0],/roundId=r1%2Fencoded/);f.calls[4].resolve(page([],{rounds:[],selectedRoundId:'r1/encoded'}));await tick();
});
test('switching round aborts a delayed page and unassigned selection has a distinct query',async()=>{
 const f=fixture();f.context={...f.context,roundSelection:'latest'};const first=f.controller.setContext();await tick();
 f.context={...f.context,roundSelection:'unassigned'};const next=f.controller.setContext();await tick();assert.equal(f.calls[0].args[4].aborted,true);assert.match(f.calls[1].args[0],/roundScope=unassigned/);
 f.calls[0].resolve(page([{id:'old-round',sequence:4}],{rounds:[],selectedRoundId:'r1'}));await first;assert.equal(f.state.page,null);
 f.calls[1].resolve(page([{id:'unassigned',sequence:5}],{rounds:[],selectedRoundId:null}));await next;assert.equal(f.state.page.items[0].id,'unassigned');
});
test('context fetch uses encoded scope, category default and abort signal; duplicate refresh coalesces',async()=>{
 const f=fixture();f.context={enabled:true,conversationId:'a/b'};
 const done=f.controller.setContext();await tick();
 assert.equal(f.calls.length,1);assert.match(f.calls[0].args[0],/^\/developer\/conversations\/a%2Fb\/observability\?limit=50&category=runtime-loop$/);
 assert.equal(f.calls[0].args[2],'GET');assert.ok(f.calls[0].args[4] instanceof AbortSignal);
 void f.controller.refresh();assert.equal(f.calls.length,1);
 const response=page([{id:'one',sequence:1}]);f.calls[0].resolve(response);await done;
 assert.equal(f.state.page,response);assert.equal(f.state.loading,false);
});
test('switch aborts and clears immediately; late response cannot refill old records',async()=>{
 const f=fixture();const old=f.controller.setContext();await tick();
 f.context={...f.context,conversationId:'b'};const next=f.controller.setContext();
 assert.equal(f.calls[0].args[4].aborted,true);assert.equal(f.state.page,null);await tick();
 f.calls[0].resolve(page([{id:'old',sequence:1}]));await old;assert.equal(f.state.page,null);
 f.calls[1].resolve(page([{id:'new',sequence:2}]));await next;assert.equal(f.state.page.items[0].id,'new');
});
test('dev off on late reply clears without waiting for host watch and blocks SSE',async()=>{
 const f=fixture();const done=f.controller.setContext();await tick();f.context={...f.context,enabled:false};
 f.calls[0].resolve(page([{id:'old',sequence:1}]));await done;
 assert.equal(f.state.page,null);assert.equal(f.state.loading,false);f.controller.onEvent({type:'conversation-observability.changed',conversationId:'a'});await tick();assert.equal(f.calls.length,1);
});
test('filter change clears category-specific items and aborts old request',async()=>{
 const f=fixture();const first=f.controller.setContext();await tick();f.calls[0].resolve(page([{id:'old',sequence:3}]));await first;
 f.context={...f.context,category:'client-worker'};const next=f.controller.setContext();assert.equal(f.state.page,null);await tick();assert.match(f.calls[1].args[0],/category=client-worker/);f.calls[1].resolve(page());await next;
});
test('pagination uses cursor, deduplicates both id and sequence, retains server summary',async()=>{
 const f=fixture();const first=f.controller.setContext();await tick();f.calls[0].resolve(page([{id:'b',sequence:3},{id:'a',sequence:2}],{hasMore:true,nextBeforeSequence:2}));await first;
 const next=f.controller.more();await tick();assert.match(f.calls[1].args[0],/beforeSequence=2/);
 const summary={fresh:true};f.calls[1].resolve(page([{id:'a',sequence:2},{id:'alias',sequence:3},{id:'z',sequence:1}],{summary}));await next;
 assert.deepEqual(f.state.page.items.map(item=>item.id),['b','a','z']);assert.equal(f.state.page.summary,summary);
 await f.controller.more();assert.equal(f.calls.length,2);
});
test('SSE ignores unrelated records and coalesces while loading into one trailing refresh',async()=>{
 const f=fixture();const first=f.controller.setContext();await tick();
 f.controller.onEvent({type:'other',conversationId:'a'});f.controller.onEvent({type:'conversation-observability.changed',conversationId:'b'});
 for(let i=0;i<4;i++)f.controller.onEvent({type:'conversation-observability.changed',conversationId:'a'});
 assert.equal(f.calls.length,1);f.calls[0].resolve(page());await first;await tick();assert.equal(f.calls.length,2);
 f.calls[1].resolve(page());await tick();assert.equal(f.calls.length,2);
});
test('refresh failure keeps confirmed page; access denial clears data and blocks subsequent polling',async()=>{
 const f=fixture();const first=f.controller.setContext();await tick();const confirmed=page([{id:'a',sequence:1}]);f.calls[0].resolve(confirmed);await first;
 const fail=f.controller.refresh();await tick();f.calls[1].reject(new Error('private diagnostic'));await fail;assert.equal(f.state.page,confirmed);assert.equal(f.state.error,'读取日志失败，请重试');
 const denied=f.controller.refresh();await tick();f.calls[2].reject(Object.assign(new Error('denied'),{status:403}));await denied;
 assert.equal(f.state.page,null);await f.controller.refresh();assert.equal(f.calls.length,3);assert.match(f.state.error,/开发者模式/);
});
test('close aborts, clears and prevents requests and stale callbacks permanently',async()=>{
 const f=fixture();const done=f.controller.setContext();await tick();f.controller.close();assert.equal(f.calls[0].args[4].aborted,true);assert.equal(f.state.page,null);const count=f.states.length;
 f.calls[0].resolve(page([{id:'old',sequence:1}]));await done;await f.controller.setContext();await f.controller.refresh();f.controller.onEvent({type:'conversation-observability.changed',conversationId:'a'});await tick();
 assert.equal(f.calls.length,1);assert.equal(f.states.length,count);
});
test('SSE refresh updates rows and summary while preserving opened pages and their oldest cursor',async()=>{
 const f=fixture();const first=f.controller.setContext();await tick();f.calls[0].resolve(page([{id:'new',sequence:4,status:'running'}],{hasMore:true,nextBeforeSequence:4}));await first;
 const older=f.controller.more();await tick();f.calls[1].resolve(page([{id:'old',sequence:2}],{hasMore:true,nextBeforeSequence:2}));await older;
 f.controller.onEvent({type:'conversation-observability.changed',conversationId:'a'});await tick();const summary={revision:2};f.calls[2].resolve(page([{id:'newer',sequence:5},{id:'new',sequence:4,status:'completed'}],{summary,hasMore:true,nextBeforeSequence:4}));await tick();
 assert.deepEqual(f.state.page.items.map(x=>x.id),['newer','new','old']);assert.equal(f.state.page.items[1].status,'completed');assert.equal(f.state.page.summary,summary);assert.equal(f.state.page.nextBeforeSequence,2);assert.equal(f.state.page.hasMore,true);
 const last=f.controller.more();await tick();assert.match(f.calls[3].args[0],/beforeSequence=2/);f.calls[3].resolve(page([{id:'oldest',sequence:1}]));await last;
 const refresh=f.controller.refresh();await tick();f.calls[4].resolve(page([{id:'newest',sequence:6}],{hasMore:true,nextBeforeSequence:6}));await refresh;
 assert.deepEqual(f.state.page.items.map(x=>x.id),['newest','newer','new','old','oldest']);assert.equal(f.state.page.hasMore,false);assert.equal(f.state.page.nextBeforeSequence,null);await f.controller.more();assert.equal(f.calls.length,5);
});
test('SSE during a delayed older page queues one refresh and retains that page after the refresh',async()=>{
 const f=fixture();const first=f.controller.setContext();await tick();f.calls[0].resolve(page([{id:'new',sequence:4}],{hasMore:true,nextBeforeSequence:4}));await first;
 const older=f.controller.more();await tick();for(let i=0;i<3;i++)f.controller.onEvent({type:'conversation-observability.changed',conversationId:'a'});assert.equal(f.calls.length,2);
 f.calls[1].resolve(page([{id:'old',sequence:2}],{hasMore:true,nextBeforeSequence:2}));await older;await tick();assert.equal(f.calls.length,3);
 f.calls[2].resolve(page([{id:'newer',sequence:5},{id:'new',sequence:4,status:'updated'}],{hasMore:true,nextBeforeSequence:4}));await tick();assert.deepEqual(f.state.page.items.map(x=>x.id),['newer','new','old']);assert.equal(f.state.page.nextBeforeSequence,2);assert.equal(f.calls.length,3);
});
test('switching context discards a delayed pagination response and its queued SSE refresh',async()=>{
 const f=fixture();const first=f.controller.setContext();await tick();f.calls[0].resolve(page([{id:'a-new',sequence:4}],{hasMore:true,nextBeforeSequence:4}));await first;
 const older=f.controller.more();await tick();f.controller.onEvent({type:'conversation-observability.changed',conversationId:'a'});f.context={...f.context,conversationId:'b'};const next=f.controller.setContext();await tick();assert.equal(f.state.page,null);assert.equal(f.calls[1].args[4].aborted,true);
 f.calls[1].resolve(page([{id:'a-old',sequence:2}]));await older;assert.equal(f.state.page,null);f.calls[2].resolve(page([{id:'b-only',sequence:9}]));await next;assert.deepEqual(f.state.page.items.map(x=>x.id),['b-only']);assert.equal(f.calls.length,3);
});

 test('old services cannot silently show mixed rounds when round filtering is requested',async()=>{const f=fixture();f.context={...f.context,roundSelection:'latest'};const first=f.controller.setContext();await tick();f.calls[0].resolve(page([{id:'mixed-history',sequence:1}]));await first;assert.equal(f.state.page,null);assert.equal(f.state.error,'当前服务不支持按轮次查看日志');await f.controller.refresh();assert.equal(f.calls.length,1);});
