import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookServer} from '../src/server.mjs';

test('production resource routes enforce CSRF and role scope and survive a server restart',async t=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),'suna-resource-integrated-'));
 const options={projectRoot:folder,dataDir:path.join(folder,'data'),port:0,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{}}};
 let app=await createBookServer(options);
 t.after(async()=>{await app.close();await rm(folder,{recursive:true,force:true})});
 let token=(await(await fetch(app.url+'/api/bootstrap')).json()).csrfToken;
 const call=async(route,body,withToken=true)=>{const response=await fetch(app.url+'/api'+route,{method:body?'POST':'GET',headers:{'content-type':'application/json',...(withToken?{'x-sandbook-csrf':token}:{})},body:body?JSON.stringify(body):undefined});return {status:response.status,data:await response.json()}};
 const other=(await call('/characters',{name:'第二个角色'})).data;
 assert.equal((await call('/characters/aiko/knowledge',{title:'拒绝',content:'未经验证'},false)).status,403);
 const content='真实落盘的集成测试文档';
 const saved=await call('/characters/aiko/knowledge',{title:'测试资料',content});assert.equal(saved.status,200);
 assert.equal((await call(`/characters/${other.id}/knowledge/${saved.data.id}`)).status,404);
 assert.equal((await call('/characters/missing/knowledge')).status,404);
 assert.equal((await call('/characters/aiko/memories?source=long&limit=0')).status,400);
 for(const kind of ['memories','dreams']){const listing=await call(`/characters/aiko/${kind}`);assert.equal(listing.status,200);assert.ok(Array.isArray(listing.data.items));}
 const gif='R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
 const emoji=await call('/characters/aiko/emojis',{name:'测试图像',data:gif,mime:'image/gif'});assert.equal(emoji.status,200);
 const image=await fetch(app.url+`/api/characters/aiko/emojis/${emoji.data.id}/image`);assert.equal(image.status,200);assert.equal(image.headers.get('content-type'),'image/gif');assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'),gif);
 assert.equal((await fetch(app.url+`/api/characters/${other.id}/emojis/${emoji.data.id}/image`)).status,404);
 await app.close();app=await createBookServer(options);token=(await(await fetch(app.url+'/api/bootstrap')).json()).csrfToken;
 assert.equal((await call(`/characters/aiko/knowledge/${saved.data.id}`)).data.content,content);
 assert.equal((await call(`/characters/${other.id}/knowledge`)).data.total,0);
});
