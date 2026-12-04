import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBookService } from '../src/core/book-service.mjs';
import { createBookServer } from '../src/server.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'suna-manual-moment-http-'));
  const runtime = {health:async()=>({status:'stopped'}),stop:async()=>{},
    run:async()=>assert.fail('Manual publication must not run a model')};
  const workerClient = {request:async()=>assert.fail('Manual publication must not start a worker')};
  const bookDir = path.join(root,'book');
  let app, csrfToken;
  t.after(async()=>{await app?.close();await rm(root,{recursive:true,force:true});});
  const seed = createBookService({dataDir:bookDir,runtime,workerClient});
  seed.setSettings({timeZone:'Asia/Shanghai',developerMode:false,background:{enabled:false}});
  const other = seed.createCharacter({name:'另一角色'});
  await seed.close();
  async function start() {
    app = await createBookServer({projectRoot:root,dataDir:root,port:0,runtime,workerClient});
    ({csrfToken}=await fetch(app.url+'/api/bootstrap').then(res=>res.json()));
  }
  await start();
  async function call(route,{method='GET',payload,raw,csrf=true,origin,contentType='application/json'}={}) {
    const res = await fetch(app.url+'/api'+route,{method,headers:{
      'content-type':contentType,...(csrf?{'x-sandbook-csrf':csrfToken}:{}),...(origin?{origin}:{}),
    },body:raw??(payload===undefined?undefined:JSON.stringify(payload))});
    return {status:res.status,body:await res.json(),allow:res.headers.get('allow')};
  }
  function observe() {
    const events=[];
    const unsubscribe=app.book.subscribe(event=>{
      if(event.type==='moments.changed')events.push({...event,feed:app.book.listCharacterMoments(event.characterId).items});
    });
    return {events,unsubscribe};
  }
  function readStore() {
    const db=new DatabaseSync(path.join(bookDir,'book.sqlite'),{readOnly:true});
    try {
      const nonPost=db.prepare("SELECT kind,id,version FROM entities WHERE kind IN ('moment-occurrence','cron','cron-history','worker-task','channel-delivery') ORDER BY kind,id").all();
      const runs=db.prepare('SELECT COUNT(*) AS count FROM runs').get().count;
      const messages=db.prepare('SELECT COUNT(*) AS count FROM messages').get().count;
      const posts=db.prepare("SELECT payload FROM entities WHERE kind='moment-post' ORDER BY id").all().map(row=>JSON.parse(row.payload));
      return {nonPost,runs,messages,posts};
    } finally {db.close();}
  }
  return {other,call,observe,readStore,origin:()=>app.url,restart:async()=>{await app.close();app=undefined;await start();}};
}

const feed = '/characters/aiko/moments';
const submit = (payload,options={})=>({method:'POST',payload,...options});
const mode = developerMode=>({method:'PATCH',payload:{developerMode}});
function error(result,status,code){
  assert.equal(result.status,status,JSON.stringify(result.body));
  assert.equal(result.body.code,code);
}

test('manual moments HTTP requires developer mode and same-origin CSRF, and validates the role, JSON and field sizes',async t=>{
  const f=await fixture(t);
  const payload={text:'一条动态',requestId:'request-1'};
  error(await f.call(feed,submit(payload)),403,'DEVELOPER_MODE_REQUIRED');
  assert.deepEqual((await f.call(feed)).body,{items:[],nextCursor:null});
  assert.equal((await f.call('/settings',mode(true))).status,200);
  error(await f.call(feed,submit(payload,{csrf:false,origin:f.origin()})),403,'CSRF_REQUIRED');
  error(await f.call(feed,submit(payload,{origin:'https://example.invalid'})),403,'ORIGIN_REJECTED');
  error(await f.call('/characters/no-such-role/moments',submit(payload)),404,'CHARACTER_NOT_FOUND');
  error(await f.call(feed,submit(payload,{contentType:'text/plain'})),415,'JSON_REQUIRED');
  error(await f.call(feed,submit(undefined,{raw:'['})),400,'JSON_INVALID');
  error(await f.call(feed,submit(undefined,{raw:'[]'})),400,'JSON_INVALID');
  error(await f.call(feed,submit(payload,{raw:' '.repeat(32769)})),413,'BODY_TOO_LARGE');
  const wrongMethod=await f.call(feed,{method:'DELETE'});
  error(wrongMethod,405,'METHOD_NOT_ALLOWED');
  assert.equal(wrongMethod.allow,'GET, POST');
  for(const invalid of [
    {text:'',requestId:'request-1'},{text:' \n ',requestId:'request-1'},
    {text:'字'.repeat(4001),requestId:'request-1'},{text:3,requestId:'request-1'},
    {...payload,location:'字'.repeat(121)},{...payload,location:null},
    {...payload,images:[]},{...payload,characterId:'aiko'},{...payload,scheduledAt:'2026-11-11'},
    {text:'有效文字'},{...payload,requestId:' invalid'},{...payload,requestId:'ok\n'},
    {...payload,requestId:'x'.repeat(129)},
  ])error(await f.call(feed,submit(invalid)),400,'INVALID_ARGUMENT');
  assert.equal(f.readStore().posts.length,0);
  const boundary={text:'字'.repeat(4000),location:'字'.repeat(120),requestId:'a'.repeat(128)};
  const valid=await f.call(feed,submit(boundary,{origin:f.origin()}));
  assert.equal(valid.status,200);
  assert.equal(valid.body.text,boundary.text);
  assert.equal(valid.body.location,boundary.location);
});

test('manual moments commit before notification, replay concurrently and across restart, and keep schedules and chat independent',async t=>{
  const f=await fixture(t);
  assert.equal((await f.call('/settings',mode(true))).status,200);
  const before=f.readStore();
  const schedule='/characters/aiko/schedule';
  const scheduleBefore=(await f.call(schedule)).body;
  const {events,unsubscribe}=f.observe();
  const payload={text:'  手动发动态\n第二行 ',location:' 书店 ',requestId:'repeat-across-restart'};
  const result=await Promise.all(Array.from({length:4},()=>f.call(feed,submit(payload))));
  const saved=result[0].body;
  assert.match(saved.id,/^moment_[a-f0-9]{64}$/);
  assert.equal(new Date(saved.createdAt).toISOString(),saved.createdAt);
  assert.deepEqual(saved,{id:saved.id,characterId:'aiko',text:'手动发动态\n第二行',location:'书店',images:[],
    createdAt:saved.createdAt,scheduledAt:null});
  for(const response of result)assert.deepEqual(response,{status:200,body:saved,allow:null});
  assert.deepEqual(events,[{type:'moments.changed',characterId:'aiko',feed:[saved]}]);
  error(await f.call(feed,submit({...payload,text:'修改后重用'})),409,'IDEMPOTENCY_CONFLICT');
  error(await f.call(feed,submit({...payload,location:'新地点'})),409,'IDEMPOTENCY_CONFLICT');
  assert.equal(events.length,1);

  const otherFeed='/characters/'+f.other.id+'/moments';
  const other=await f.call(otherFeed,submit({text:'另一角色',requestId:payload.requestId}));
  assert.equal(other.status,200);
  assert.equal(other.body.characterId,f.other.id);
  assert.notEqual(other.body.id,saved.id);
  assert.equal(other.body.location,null);
  assert.deepEqual((await f.call(otherFeed)).body,{items:[other.body],nextCursor:null});
  assert.deepEqual((await f.call(feed)).body,{items:[saved],nextCursor:null});
  const second=await f.call(feed,submit({text:'第二条',requestId:'next',location:' '}));
  assert.equal(second.status,200);
  assert.equal(second.body.location,null);
  const page=(await f.call(feed+'?limit=1')).body;
  assert.ok(page.nextCursor);
  const older=(await f.call(feed+'?limit=1&before='+page.nextCursor)).body;
  assert.equal(older.nextCursor,null);
  assert.deepEqual(new Set([page.items[0].id,older.items[0].id]),new Set([saved.id,second.body.id]));
  assert.equal(events.length,3);
  assert.deepEqual((await f.call(schedule)).body,scheduleBefore);
  const {posts,...sideEffects}=f.readStore();
  const {posts:oldPosts,...initialEffects}=before;
  assert.equal(oldPosts.length,0);
  assert.equal(posts.length,3);
  assert.ok(posts.every(post=>post.version===1));
  assert.deepEqual(sideEffects,initialEffects);

  unsubscribe();
  await f.restart();
  const restarted=f.observe();
  assert.deepEqual((await f.call(feed,submit({text:saved.text,location:saved.location,requestId:payload.requestId}))).body,saved);
  assert.equal(restarted.events.length,0);
  assert.deepEqual(f.readStore().posts,posts);
  assert.equal((await f.call('/settings',mode(false))).status,200);
  error(await f.call(feed,submit(payload)),403,'DEVELOPER_MODE_REQUIRED');
  error(await f.call(feed,submit({text:'关闭后尝试',requestId:'new-while-off'})),403,'DEVELOPER_MODE_REQUIRED');
  assert.equal((await f.call(feed)).body.items.length,2);
  assert.deepEqual(f.readStore().posts,posts);
  assert.equal(restarted.events.length,0);
  restarted.unsubscribe();
});
