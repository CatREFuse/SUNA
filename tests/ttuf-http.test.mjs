import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookServer} from '../src/server.mjs';
import {createZip,sha256} from '../src/channels/archive.mjs';
test('HTTP plugin import/config/start/stop executes a real child and queue through Core',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-ttuf-http-')),runs=[];
 await fs.mkdir(path.join(directory,'dist'));await fs.writeFile(path.join(directory,'dist/index.html'),'test');
 const app=await createBookServer({projectRoot:directory,dataDir:path.join(directory,'data'),port:0,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{},run:async request=>{runs.push(request);await request.tools.no_reply({});return {}}}});
 t.after(async()=>{await app.close();await fs.rm(directory,{recursive:true,force:true})});
 const bootstrap=await (await fetch(app.url+'/api/bootstrap')).json();
 async function request(route,body,method=body===undefined?'GET':'POST'){const response=await fetch(app.url+'/api'+route,{method,headers:{'content-type':'application/json','x-sandbook-csrf':bootstrap.csrfToken},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,body:await response.json()};}
 const source=Buffer.from(`export async function activate({config,sendTTM}){await sendTTM({characterId:'aiko',conversationId:'welcome',content:config.content,deliveryId:'test-http-once',mode:'queue'})}`);
 const manifest={id:'suna-ttuf-http',name:'HTTP test',version:'1.0.0',kind:'ttuf',apiVersion:1,runtime:'node',entry:'index.mjs',capabilities:['runtime.ttm'],configSchema:{content:{type:'textarea',label:'内容',required:true},secret:{type:'secret',label:'密钥'}},files:{'index.mjs':sha256(source)}};
 const archive=createZip(new Map([['manifest.json',Buffer.from(JSON.stringify(manifest))],['index.mjs',source]]));
 assert.equal((await request('/plugins/import',{name:'test.zip',data:archive.toString('base64')})).status,200);assert.equal(runs.length,0);
 assert.equal((await request('/plugins/suna-ttuf-http/config',{config:{content:'fixture TTUF',secret:'private-value'}},'PATCH')).status,200);
 assert.equal((await request('/plugins/suna-ttuf-http/start',{})).body.status,'running');
 for(let i=0;i<100&&runs.length===0;i++)await new Promise(resolve=>setTimeout(resolve,10));assert.equal(runs.length,1);assert.equal(runs[0].authority.isOwner,false);
 const listing=await request('/plugins');assert.equal(listing.body.plugins[0].kind,'ttuf');assert.doesNotMatch(JSON.stringify(listing),/private-value/);
 assert.equal((await request('/plugins/suna-ttuf-http/config',{config:{content:'blocked'}},'PATCH')).status,400);
 assert.equal((await request('/plugins/suna-ttuf-http/stop',{})).body.status,'stopped');assert.equal((await request('/developer/logs')).status,403);
 const untrusted=await fetch(app.url+'/api/plugins/suna-ttuf-http/start',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});assert.equal(untrusted.status,403);
});
