import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {mkdtemp,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {createEphemeralImageRelay} from '../src/runtime/ephemeral-images.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {createMessageImageAccess} from '../src/core/message-image-access.mjs';
import {createGroupMediaReferences} from '../src/core/group-media-reference.mjs';
import {createComposerAttachments} from '../src/core/composer-attachments.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
const urls=wire=>(wire.input??wire.messages).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(b=>['input_image','image_url'].includes(b.type)).map(b=>typeof b.image_url==='string'?b.image_url:b.image_url.url);

for(const protocol of ['openai-completions','openai-responses'])for(const manual of [false,true])test(`${protocol} ${manual?'manual group read':'automatic desktop/channel private'} sends the actual reduced pixels on the next wire`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-image-wire-'));t.after(()=>rm(root,{recursive:true,force:true}));const wires=[],raw=await sharp({create:{width:5464,height:8192,channels:3,background:'#aabbcc'}}).jpeg().toBuffer(),rawHash=hash(raw);
 const media=createWorkbenchMedia({workspace:path.join(root,'work'),mediaDir:path.join(root,'media')}),saved=await media.persistBytes(raw),message={id:'m',conversationId:'c',sequence:1,sender:{type:'human',id:'u',name:'user'},blocks:[{type:'image',url:saved.url}]};
 const access=manual?createGroupMediaReferences({characterId:'role',conversationId:'c',runId:'r',messages:[message],readStored:media.readStored,assertCurrent:()=>{}}):createMessageImageAccess({characterId:'role',conversationId:'c',messages:[message],readStored:media.readStored});t.after(()=>access.dispose?.());
 const relay=await createEphemeralImageRelay({protocol,baseURL:'http://synthetic.invalid/v1',fetchImpl:async(_url,options)=>{wires.push(JSON.parse(options.body));return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});}});t.after(()=>relay.close());
 const lease=relay.prepare({contextId:'ctx',provider:'provider',model:'model',...(manual?{manualMessageAccess:access}:{messageImageAccess:access}),inputLimits:{text:{maxInputTokens:100000},images:{supported:true,count:16,bytes:100000,totalBytes:200000,side:512}}});if(!manual)await lease.loadMessageImages();
 const post=(route,body,headers={})=>fetch(relay.endpoint+route,{method:'POST',headers:{authorization:'Bearer '+relay.token,'content-type':'application/json',...headers},body:JSON.stringify(body)});
 assert.equal((await post('/control/start',{leaseId:lease.id,contextId:'ctx',provider:'provider',model:'model',runId:'r',sessionId:'s',inputModalities:['text','image']})).status,200);
 const send=purpose=>post(protocol==='openai-responses'?'/v1/responses':'/v1/chat/completions',protocol==='openai-responses'?{headers:{authorization:'Bearer synthetic-fixture'},payload:{model:'model',input:[]}}:{model:'model',messages:[]},{'x-suna-run':'r','x-suna-session':'s','x-suna-purpose':purpose});
 if(manual){await (await send('conversation')).text();assert.deepEqual(urls(wires.at(-1)),[]);const ref=access.project()[0].text.match(/suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)/)[0];const receipt=await lease.readMessageImage(ref);assert(receipt.ok);assert(receipt.width<=512&&receipt.height<=512);}
 await (await send('conversation')).text();const encoded=urls(wires.at(-1));assert.equal(encoded.length,1);const bytes=Buffer.from(encoded[0].split(',')[1],'base64'),metadata=await sharp(bytes).metadata();assert(Math.max(metadata.width,metadata.height)<=512);assert(bytes.length<=100000);assert.notEqual(hash(bytes),rawHash);assert.equal(hash(raw),rawHash);assert(!JSON.stringify(wires.at(-1)).includes(raw.toString('base64')));
 await (await send('title')).text();assert.deepEqual(urls(wires.at(-1)),[]);relay.revoke({characterId:'role',conversationId:'c'});assert.equal((await send('conversation')).status,410);
});

test('upload stores a valid JPEG larger than the old 8/16 MiB gates, reloads it, and only model access compresses it',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-image-upload-bytes-'));t.after(()=>rm(root,{recursive:true,force:true}));const jpeg=await sharp({create:{width:64,height:32,channels:3,background:'#334455'}}).jpeg().toBuffer(),app=Buffer.alloc(65537);app[0]=255;app[1]=239;app.writeUInt16BE(65535,2);const original=Buffer.concat([jpeg.subarray(0,2),...Array(270).fill(app),jpeg.subarray(2)]);assert(original.length>16*1024*1024);const options={root:path.join(root,'uploads'),mediaDir:path.join(root,'media'),getConversation:id=>({id,active:true})};let store=await createComposerAttachments(options);const {attachment}=await store.stage({conversationId:'c',requestId:'large-bytes',name:'original.jpg',mime:'image/jpeg',data:original.toString('base64')});assert.equal(attachment.size,original.length);await store.close();store=await createComposerAttachments(options);t.after(()=>store.close());const download=await store.download({conversationId:'c',attachmentId:attachment.id});assert(download.bytes.equals(original));download.bytes.fill(0);
 const media=createWorkbenchMedia({workspace:path.join(root,'workspace'),mediaDir:options.mediaDir});const access=createMessageImageAccess({characterId:'role',conversationId:'c',messages:[{id:'m',conversationId:'c',sequence:1,sender:{type:'human',id:'u'},blocks:[{type:'image',url:attachment.url}]}],readStored:media.readStored});const result=await access.load();assert(result.images[0].bytes.length<8*1024*1024);assert.equal(result.images[0].width,64);result.images[0].bytes.fill(0);
});
