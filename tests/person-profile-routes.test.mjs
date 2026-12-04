import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createPersonProfileStore} from '../src/core/person-profile-store.mjs';
import {createPersonProfileRoutes} from '../src/server/person-profile-routes.mjs';
function fixture(t){const db=new DatabaseSync(':memory:');t.after(()=>db.close());const profiles=createPersonProfileStore({db,requireCharacter:id=>{if(!['a','b'].includes(id))throw Object.assign(new Error('角色不存在'),{code:'CHARACTER_NOT_FOUND'})}});const item=profiles.update({characterId:'a',subject:{kind:'human',platform:'qq',id:'1',name:'联系人'},profile:'喜欢摄影',addressNames:['老师'],expectedVersion:0}).item;const replies=[],headers={};const handle=createPersonProfileRoutes({profiles,writeJson:(_,status,body)=>replies.push({status,body})});const call=(pathname,method='GET')=>{const url=new URL(pathname,'http://127.0.0.1');return handle({method},{setHeader:(key,value)=>{headers[key]=value}},url,url.pathname)};return {profiles,item,replies,headers,call};}
test('profile list supports the actual scoped DTO, search, kind and paging',async t=>{
 const {call,replies,item}=fixture(t);assert.equal(await call('/characters/a/profiles?query=%E6%91%84%E5%BD%B1&kind=human&offset=0&limit=10'),true);assert.equal(replies[0].status,200);assert.equal(replies[0].body.total,1);assert.deepEqual(replies[0].body.items[0],item);assert.equal(replies[0].body.limit,10);
});
test('detail is observer scoped and absent subjects/observers return 404',async t=>{
 const {call,item,replies}=fixture(t);await call('/characters/a/profiles/'+item.id);assert.equal(replies[0].body.id,item.id);
 for(const path of ['/characters/b/profiles/'+item.id,'/characters/missing/profiles','/characters/a/profiles/missing'])await assert.rejects(call(path),{status:404});
});
test('bad encoding, duplicate filters, malformed paging and unsupported kind fail before JSON reply',async t=>{
 const {call,replies}=fixture(t);
 for(const path of ['/characters/%ZZ/profiles','/characters/a/profiles?limit=0','/characters/a/profiles?limit=101','/characters/a/profiles?offset=-1','/characters/a/profiles?offset=1000001','/characters/a/profiles?limit=01','/characters/a/profiles?query=','/characters/a/profiles?query=%00','/characters/a/profiles?kind=all','/characters/a/profiles?kind=human&kind=character','/characters/a/profiles?query=a&query=b','/characters/a/profiles?limit=1&limit=2'])await assert.rejects(call(path),{status:400});
 assert.equal(replies.length,0);
});
test('view endpoints cannot mutate profiles and unrelated routes fall through',async t=>{
 const {call,headers,profiles}=fixture(t);for(const method of ['POST','PUT','PATCH','DELETE']){await assert.rejects(call('/characters/a/profiles',method),{status:405});assert.equal(headers.allow,'GET');}
 assert.equal(await call('/characters/a/memories'),false);assert.equal(profiles.list({characterId:'a'}).total,1);
});
test('closing service refuses profile access before calling the store',async()=>{
 let accessed=false;const handle=createPersonProfileRoutes({profiles:{list(){accessed=true},detail(){accessed=true}},writeJson(){},isClosing:()=>true});await assert.rejects(handle({method:'GET'},{},new URL('http://127.0.0.1/characters/a/profiles'),'/characters/a/profiles'),{status:503});assert.equal(accessed,false);
});
test('malformed query encodings fail rather than being silently repaired',async t=>{
 const {call,replies}=fixture(t);for(const query of ['%E0%A4%A','%ZZ','%FF'])for(const tail of ['', '/not-found'])await assert.rejects(call('/characters/a/profiles'+tail+'?query='+query),{status:400});assert.equal(replies.length,0);
});
test('async failures propagate unchanged and shutdown during a read prevents a success response',async()=>{
 const failure=Object.assign(new Error('read failed'),{code:'STORE_UNAVAILABLE'});let replies=0;
 const rejecting=createPersonProfileRoutes({profiles:{list:async()=>{throw failure},detail:async()=>{throw failure}},writeJson(){replies++;}});
 for(const path of ['/characters/a/profiles','/characters/a/profiles/id'])await assert.rejects(rejecting({method:'GET'},{},new URL(path,'http://127.0.0.1'),path),error=>error===failure);
 let close=false,finish;const pending=new Promise(resolve=>{finish=resolve}),handler=createPersonProfileRoutes({profiles:{list:()=>pending,detail:()=>pending},writeJson(){replies++;},isClosing:()=>close});
 const reading=handler({method:'GET'},{},new URL('http://127.0.0.1/characters/a/profiles'),'/characters/a/profiles');close=true;finish({items:[],total:0});await assert.rejects(reading,{status:503});assert.equal(replies,0);
});
