import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {createBookServer} from '../src/server.mjs';
async function setup(t,{capture=false,legacyDenied=false}={}){const root=await mkdtemp(path.join(tmpdir(),'composer-http-'));await mkdir(path.join(root,'dist'));await writeFile(path.join(root,'dist/index.html'),'fixture');await writeFile(path.join(root,'package.json'),'{"version":"fixture"}');const host=new EventEmitter();Object.assign(host,{init:async()=>{},listPlugins:()=>[],listConnections:()=>[],close:async()=>{}});const runtime={health:async()=>({ok:false,status:'stopped'}),stop:async()=>{},run:async({tools})=>tools.no_reply({})};const dataDir=path.join(root,'data');if(legacyDenied){
 await mkdir(path.join(dataDir,'permissions'),{recursive:true});
 await writeFile(path.join(dataDir,'permissions/screen.json'),JSON.stringify({schemaVersion:1,version:2,records:[{characterId:'aiko',conversationId:'welcome',enabled:false,revision:2,grantedAt:'2026-11-01T00:00:00Z',revokedAt:'2026-11-02T00:00:00Z'}]}));
 }const app=await createBookServer({projectRoot:root,dataDir,port:0,runtime,channelHost:host,toolServices:capture?{captureScreen:()=>assert.fail('admission must not capture pixels')}:{}});t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});const csrf=(await(await fetch(app.url+'/api/bootstrap')).json()).csrfToken;async function request(route,body,headers={}){return fetch(app.url+'/api'+route,{method:body?'POST':'GET',headers:{'content-type':'application/json','x-sandbook-csrf':csrf,...headers},...(body?{body:JSON.stringify(body)}:{})});}return {app,request};}
test('HTTP stages bytes only, advertises DTO capabilities, downloads same-conversation attachment securely',async t=>{const {app,request}=await setup(t);const response=await request('/conversations/welcome/attachments',{requestId:'file',name:'document.txt',mime:'text/plain',data:'aGVsbG8='});assert.equal(response.status,200);const {attachment}=await response.json();assert.equal(attachment.kind,'file');assert.equal(Object.hasOwn(attachment,'path'),false);const file=await fetch(app.url+attachment.url);assert.equal(file.status,200);assert.equal(file.headers.get('x-content-type-options'),'nosniff');assert.match(file.headers.get('content-disposition'),/^attachment;/);assert.equal(await file.text(),'hello');const capability=await(await request('/conversations/welcome/composer-capabilities')).json();assert.deepEqual(capability.attachments.limits,{maxImageBytes:Number.MAX_SAFE_INTEGER,maxFileBytes:Number.MAX_SAFE_INTEGER,maxTotalBytes:Number.MAX_SAFE_INTEGER,maxAttachments:Number.MAX_SAFE_INTEGER});assert.equal(capability.senders[0].fileMode,'mixed');const snapshot=await(await request('/snapshot')).json();assert.equal(snapshot.composerAttachmentsV1,true);assert.equal(snapshot.composerScreenCaptureV1,false);const other=app.book.createConversation({participantIds:['aiko'],kind:'group'});const bad=await request(`/conversations/${other.id}/attachments/${attachment.id}/download`);assert.equal(bad.status,404);const invalid=await request('/conversations/welcome/attachments',{requestId:'path',name:'x',path:'/etc/passwd',data:'eA=='});assert.equal(invalid.status,400);});
test('HTTP private capture requires native token and missing receipt returns 404',async t=>{const {app,request}=await setup(t);const capture=await request('/composer-capture/admit',{ownerId:'1',requestId:'capture',conversationId:'welcome',characterId:'aiko'});assert.equal(capture.status,403);const unavailable=await request('/composer-capture/admit',{ownerId:'1',requestId:'capture',conversationId:'welcome',characterId:'aiko'},app.nativeHeaders);assert.equal(unavailable.status,409);assert.equal((await request('/conversations/welcome/send-requests/missing')).status,404);});
test('real attachment HTTP admission accepts a large original JPEG and preserves its download bytes',async t=>{
 const {app,request}=await setup(t),jpeg=await sharp({create:{width:20000,height:2,channels:3,background:'#334455'}}).jpeg().toBuffer(),appSegment=Buffer.alloc(65537);appSegment[0]=255;appSegment[1]=239;appSegment.writeUInt16BE(65535,2);const original=Buffer.concat([jpeg.subarray(0,2),...Array(270).fill(appSegment),jpeg.subarray(2)]);assert(original.length>16*1024*1024);
 const uploaded=await request('/conversations/welcome/attachments',{requestId:'large-original',name:'original.jpg',mime:'image/jpeg',data:original.toString('base64')});assert.equal(uploaded.status,200);const {attachment}=await uploaded.json();assert.equal(attachment.width,20000);assert.equal(attachment.size,original.length);const download=await fetch(app.url+attachment.url);assert.equal(download.status,200);assert(Buffer.from(await download.arrayBuffer()).equals(original));
});

test('binary upload streams a file above 16 MiB with idempotency and identical downloaded bytes',async t=>{
  const {app}=await setup(t);
  const csrf=(await(await fetch(app.url+'/api/bootstrap')).json()).csrfToken;
  const payload=Buffer.alloc(16*1024*1024+37,117);
  const endpoint=app.url+'/api/conversations/welcome/attachments?'+new URLSearchParams({name:'sample.dat',requestId:'stream-file',mime:'application/octet-stream'});
  const post=async body=>fetch(endpoint,{method:'POST',headers:{'content-type':'application/octet-stream','x-sandbook-csrf':csrf},body});
  const res=await post(payload);assert.equal(res.status,200);const {attachment}=await res.json();
  assert.equal(attachment.size,payload.length);
  const duplicate=await(await post(payload)).json();assert.equal(duplicate.attachment.id,attachment.id);
  assert.equal((await post(Buffer.from('different'))).status,409);
  const download=await fetch(app.url+attachment.url);
  assert.equal(download.status,200,download.ok?undefined:await download.text());assert.deepEqual(Buffer.from(await download.arrayBuffer()),payload);
});


test('snapshot capability and native admission allow a new pair, deny revocation, and never read pixels',async t=>{
  const {app,request}=await setup(t,{capture:true});
  const capabilities=async()=>await (await request('/conversations/welcome/composer-capabilities')).json();
  assert.deepEqual((await capabilities()).eligibleCaptureCharacterIds,['aiko']);
  const input={ownerId:'1',requestId:'no-pixels',conversationId:'welcome',characterId:'aiko'};
  const admitted=await request('/composer-capture/admit',input,app.nativeHeaders);
  assert.equal(admitted.status,200);
  const receipt=await admitted.json();
  const claim={...receipt,ownerId:input.ownerId,requestId:input.requestId};
  const checked=await request('/composer-capture/check',claim,app.nativeHeaders);
  assert.deepEqual(await checked.json(),{allowed:true,revision:receipt.binding.grantRevision});
  const set=value=>app.book.setPermission({expectedVersion:app.book.getPermissions().version,characterId:'aiko',tool:'screenshot',scope:'role',field:'local',value});
  set('deny');
  assert.deepEqual((await capabilities()).eligibleCaptureCharacterIds,[]);
  assert.equal((await request('/composer-capture/check',claim,app.nativeHeaders)).status,403);
  const denied=await request('/composer-capture/admit',{...input,requestId:'deny'},app.nativeHeaders);
  assert.equal((await denied.json()).code,'CAPTURE_DENIED');
  set('allow');
  const stale=await request('/composer-capture/check',claim,app.nativeHeaders);
  assert.equal((await stale.json()).code,'CAPTURE_REVOKED');
});

test('a migrated explicit legacy denial still blocks screenshot capability and native admission',async t=>{
  const {app,request}=await setup(t,{capture:true,legacyDenied:true});
  const capabilities=await (await request('/conversations/welcome/composer-capabilities')).json();
  assert.deepEqual(capabilities.eligibleCaptureCharacterIds,[]);
  const denied=await request('/composer-capture/admit',{ownerId:'1',requestId:'legacy-deny',conversationId:'welcome',characterId:'aiko'},app.nativeHeaders);
  assert.equal(denied.status,403);
  assert.equal((await denied.json()).code,'CAPTURE_DENIED');
});
