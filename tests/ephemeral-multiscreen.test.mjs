import test from 'node:test';
import assert from 'node:assert/strict';
import {createEphemeralImageRelay} from '../src/runtime/ephemeral-images.mjs';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=','base64');
const first=png.toString('base64'),second=Buffer.concat([png,Buffer.from('synthetic-second-display')]).toString('base64');
const image=(displayId,data=first)=>({mime:'image/png',data,width:1,height:1,displayId,grantRevision:1,capturedAt:'2026-10-31T00:00:00Z',source:{fullDisplay:true,displayWidth:1,displayHeight:1,thumbnailWidth:1,thumbnailHeight:1,scaleFactor:1,downscaled:false,privatePath:'/must-not-escape'}});
const batch=()=>({images:[image('10'),image('20',second)],grantRevision:1,capturedAt:'2026-10-31T00:00:00Z'});
async function fixture(t,{protocol='openai-responses',capture=batch,fetchImpl}={}){
 const wires=[],relay=await createEphemeralImageRelay({protocol,baseURL:'https://fixture.invalid/v1',fetchImpl:fetchImpl??(async(_url,options)=>{wires.push(JSON.parse(options.body));return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});})});t.after(()=>relay.close());
 const post=(route,body,extra={})=>fetch(relay.endpoint+route,{method:'POST',headers:{authorization:'Bearer '+relay.token,'content-type':'application/json',...extra},body:JSON.stringify(body)});
 const lease=relay.prepare({contextId:'ctx',provider:'provider',model:'model',imageAccess:{characterId:'role',conversationId:'conv',getGrant:()=>({allowed:true,revision:1}),capture}});
 assert.equal((await post('/control/start',{leaseId:lease.id,runId:'run',sessionId:'session',contextId:'ctx',provider:'provider',model:'model',inputModalities:['text','image']})).status,200);
 const wire=(purpose='conversation')=>post(protocol==='openai-responses'?'/v1/responses':'/v1/chat/completions',protocol==='openai-responses'?{headers:{authorization:'Bearer fixture'},payload:{model:'model',input:[]}}:{model:'model',messages:[]},{'x-suna-run':'run','x-suna-session':'session','x-suna-purpose':purpose});
 return {relay,lease,wire,wires};
}
for(const protocol of ['openai-responses','openai-completions'])test(`${protocol} injects every display in order and exposes only capture metadata`,async t=>{
 const f=await fixture(t,{protocol}),receipt=await f.lease.captureImage();assert.equal(receipt.imageCount,2);assert.deepEqual(receipt.images.map(x=>[x.displayId,x.order]),[['10',1],['20',2]]);assert(!JSON.stringify(receipt).includes(first));assert(!JSON.stringify(receipt).includes(second));assert(!JSON.stringify(receipt).includes('privatePath'));
 await (await f.wire()).text();const content=(f.wires[0].input??f.wires[0].messages)[0].content;assert.equal(content.length,4);assert.match(content[0].text,/Display 1 of 2.*10/);assert.match(content[2].text,/Display 2 of 2.*20/);assert.deepEqual([content[1],content[3]].map(x=>typeof x.image_url==='string'?x.image_url:x.image_url.url),[first,second].map(x=>'data:image/png;base64,'+x));
 await (await f.wire('compaction')).text();assert.equal((f.wires[1].input??f.wires[1].messages).length,0);
 f.relay.restrict({characterId:'role',conversationId:'conv'});await (await f.wire()).text();assert.equal((f.wires[2].input??f.wires[2].messages).length,0);await assert.rejects(f.lease.captureImage(),{code:'tool.disabled'});
});
test('multi-display validation is atomic and a failed replacement cannot retain old or partial pixels',async t=>{
 let value=batch();const f=await fixture(t,{capture:()=>value});await f.lease.captureImage();
 for(const invalid of [[],[image('same'),image('same')],[image('10'),{...image('20'),width:2}],[image('10'),{...image('20'),grantRevision:2}],Array.from({length:17},(_,i)=>image(String(i)))]){
  value={images:invalid,grantRevision:1};await assert.rejects(f.lease.captureImage(),{code:'SCREEN_CAPTURE_INVALID'});await (await f.wire()).text();assert.equal(f.wires.at(-1).input.length,0);
 }
});
test('per-display and aggregate byte limits reject the complete capture',async t=>{
 const sized=length=>{const buffer=Buffer.alloc(length);png.copy(buffer);return buffer.toString('base64');};
 for(const images of [[image('too-large',sized(8*1024*1024+1))],Array.from({length:4},(_,i)=>image(String(i),sized(6*1024*1024+1)))]){
  const f=await fixture(t,{capture:()=>({images,grantRevision:1})});await assert.rejects(f.lease.captureImage(),{code:'SCREEN_CAPTURE_INVALID'});await (await f.wire()).text();assert.equal(f.wires[0].input.length,0);
 }
});
test('echo protection covers a nonfirst display across fragmented native response deltas',async t=>{
 const f=await fixture(t,{fetchImpl:async()=>new Response([second.slice(0,40),second.slice(40)].map(delta=>'data: '+JSON.stringify({type:'response.output_text.delta',delta})+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}})});await f.lease.captureImage();const response=await f.wire(),text=await response.text();assert.match(text,/PROVIDER_IMAGE_ECHO/);assert(!text.includes(second.slice(0,40)));assert(!text.includes(second.slice(40)));
});
test('revoking a multi-display run rejects subsequent wire requests and capture',async t=>{
 const f=await fixture(t);await f.lease.captureImage();f.relay.revoke({characterId:'role',conversationId:'conv'});assert.equal((await f.wire()).status,410);assert.equal(f.wires.length,0);await assert.rejects(f.lease.captureImage(),{code:'IMAGE_RUN_UNAVAILABLE'});
});
