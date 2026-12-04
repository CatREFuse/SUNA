import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
const catalog={status:'connected',revision:'runtime',options:['auto','read-only','danger-full-access'].map(value=>({value}))};
async function fixture(t,run){const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'permission-owner-boundary-'));const book=createBookService({dataDir,runtime:{getRuntimePermissionCatalog:async()=>catalog,run},toolServices:{webfetch:async()=>({text:'client result'})}});book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false}});t.after(async()=>{await book.close();await fs.rm(dataDir,{recursive:true,force:true});});return{book,dataDir};}
const set=(book,tool,value)=>book.setPermission({expectedVersion:book.getPermissions().version,characterId:'aiko',tool,scope:'role',field:'local',value});
test('Runtime full access cannot authorize a denied Client tool and no Client native lease is offered',async t=>{
 let called=0;const{book}=await fixture(t,async request=>{called++;assert.equal(request.runtimePermissionPreset,undefined);assert.equal(request.runtimeNative.confirmed,true);assert.equal(request.nativeAccess,undefined);assert.equal(request.runtimeNative.authorize,undefined);await assert.rejects(request.tools.recall_memory({query:'denied'}),{code:'permission.denied'});await request.tools.no_reply({});return{status:'completed'};});
 set(book,'recall_memory','deny');await book.sendMessage({conversationId:'welcome',text:'boundary fixture'});assert.equal(called,1);assert(!book.getPermissions().tools.some(x=>x.id.startsWith('native:')||x.id==='bash'));assert.throws(()=>set(book,'native:read','allow'),{code:'PERMISSION_INVALID'});
});
test('Client policy withdrawal suppresses Client results without revoking the live Runtime authority',async t=>{
 let entered,release,request;const ready=new Promise(r=>entered=r),held=new Promise(r=>release=r);const{book}=await fixture(t,async r=>{request=r;entered();await held;assert.equal(r.runtimeNative.signal.aborted,false);await assert.rejects(r.tools.recall_memory({query:'denied'}),{code:'permission.denied'});await r.tools.no_reply({});return{status:'completed'};});const pending=book.sendMessage({conversationId:'welcome',text:'hold native authority'});await ready;set(book,'recall_memory','deny');assert.equal(request.runtimeNative.signal.aborted,false);release();await pending;
});
test('legacy native deny stays archived and DSH owns native execution policy',async t=>{
 const seen=[];const{book,dataDir}=await fixture(t,async request=>{seen.push(request);await request.tools.no_reply({});return{status:'completed'};});
 const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));const record={characterId:'aiko',tool:'native:bash',scope:'role',policy:{local:'deny'}};const payload={id:'global',version:1,records:[record],legacyScreenDenials:[]};db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('tool-permissions','global',1,JSON.stringify(payload));db.close();
 assert.equal(book.getPermissions().records.length,0);await book.sendMessage({conversationId:'welcome',text:'before confirmation'});assert.equal(seen[0].runtimeNative.confirmed,true);

 const verify=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});assert.deepEqual(JSON.parse(verify.prepare("SELECT payload FROM entities WHERE kind='tool-permissions' AND id='global'").get().payload).records,[record]);verify.close();
});

test('legacy Client alias grants remain Client-effective and are not rewritten by native runs',async t=>{
 for(const tool of ['webfetch','websearch','cron']){
  const {book,dataDir}=await fixture(t,async request=>{assert.equal(request.runtimeNative.confirmed,true);await request.tools.no_reply({});return{status:'completed'};});
  const record={characterId:'aiko',tool,scope:'role',policy:{local:'deny'}},db=new DatabaseSync(path.join(dataDir,'book.sqlite'));db.prepare('INSERT OR REPLACE INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('tool-permissions','global',1,JSON.stringify({id:'global',version:1,records:[record],legacyScreenDenials:[]}));db.close();
  assert.deepEqual(book.getPermissions().records,[record]);await book.sendMessage({conversationId:'welcome',text:'legacy alias'});
  assert.deepEqual(book.getPermissions().records,[record]);
 }
});
test('new Client alias edits remain independent of Runtime across a Book reopen',async t=>{
 const {book,dataDir}=await fixture(t,async request=>{assert.equal(request.runtimeNative.confirmed,true);await request.tools.no_reply({});return{status:'completed'};});
 set(book,'webfetch','deny');const record=book.getPermissions().records.find(row=>row.tool==='webfetch');assert.equal(record.permissionBoundaryVersion,2);await book.sendMessage({conversationId:'welcome',text:'new Client record'});await book.close();
 const reopened=createBookService({dataDir,runtime:{getRuntimePermissionCatalog:async()=>catalog}});try{assert.deepEqual(reopened.getPermissions().records,[record]);}finally{await reopened.close();}
});
