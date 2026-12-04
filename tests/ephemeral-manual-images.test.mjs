import test from 'node:test';
import assert from 'node:assert/strict';
import {crc32,deflateSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {createEphemeralImageRelay} from '../src/runtime/ephemeral-images.mjs';
import {createGroupMediaReferences} from '../src/core/group-media-reference.mjs';

const firstRef='suna-media://'+'1'.repeat(48),secondRef='suna-media://'+'2'.repeat(48);
function png(red=1){
  const chunk=(kind,data)=>{const name=Buffer.from(kind),length=Buffer.alloc(4),crc=Buffer.alloc(4);length.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([name,data])));return Buffer.concat([length,name,data,crc]);};
  const header=Buffer.from('00000001000000010806000000','hex');
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.from([0,red,0,0,255]))),chunk('IEND',Buffer.alloc(0))]);
}
const image=(red=1,patch={})=>({messageId:'message-'+red,sequence:red,sender:{type:'human',id:'source-person',name:'Fixture person'},blockIndex:0,mime:'image/png',width:1,height:1,bytes:png(red),...patch});
const done=()=>new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
const encodedImages=wire=>(wire.input??wire.messages).flatMap(message=>Array.isArray(message.content)?message.content:[]).filter(block=>['input_image','image_url'].includes(block.type)).map(block=>typeof block.image_url==='string'?block.image_url:block.image_url.url);
const invalidRef=()=>Object.assign(new Error('本轮没有可用的图片引用'),{code:'MESSAGE_IMAGE_REFERENCE_INVALID'});

async function fixture(t,{protocol='openai-completions'}={}){
  const wires=[],cleanup=[];
  // This is an actual localhost HTTP listener. EPERM is an environment block,
  // not a passing assertion and must be rerun in the authorized outer host.
  const relay=await createEphemeralImageRelay({protocol,baseURL:'http://fixture.invalid/v1',fetchImpl:async(_url,options)=>{wires.push(JSON.parse(options.body));return done();}});
  t.after(async()=>{for(const callback of cleanup)callback();await relay.close();});
  const post=(route,payload,headers={})=>fetch(relay.endpoint+route,{method:'POST',headers:{authorization:'Bearer '+relay.token,'content-type':'application/json',...headers},body:JSON.stringify(payload)});
  const prepare=(id,access,extra={})=>relay.prepare({contextId:'context-'+id,provider:'provider',model:'model',manualMessageAccess:{characterId:'role',conversationId:id,assertCurrent:()=>{},...access},...extra});
  const bind=(lease,id,inputModalities=['text','image'])=>post('/control/start',{leaseId:lease.id,contextId:'context-'+id,provider:'provider',model:'model',runId:id,sessionId:'session-'+id,inputModalities});
  const wire=(id,purpose='conversation')=>post(protocol==='openai-responses'?'/v1/responses':'/v1/chat/completions',protocol==='openai-responses'?{headers:{authorization:'Bearer local-protocol-fixture'},payload:{model:'model',input:[]}}:{model:'model',messages:[]},{'x-suna-run':id,'x-suna-session':'session-'+id,'x-suna-purpose':purpose});
  const budget=id=>post('/control/budget',{runId:id,sessionId:'session-'+id}).then(response=>response.json());
  return {relay,post,prepare,bind,wire,wires,budget,beforeClose:callback=>cleanup.push(callback)};
}

test('manual media starts with zero pixels on a text model and an unsupported read does not break text replies',async t=>{
  const f=await fixture(t);let reads=0;
  const lease=f.prepare('text',{read:async()=>{reads++;return image();}});
  assert.equal((await f.bind(lease,'text',['text'])).status,200);assert.equal(reads,0);
  await (await f.wire('text')).text();assert.deepEqual(encodedImages(f.wires.at(-1)),[]);assert.equal((await f.budget('text')).imageTokens,0);
  await assert.rejects(lease.readMessageImage(firstRef),{code:'IMAGE_UNSUPPORTED'});assert.equal(reads,0);
  assert.equal((await f.wire('text')).status,200);assert.deepEqual(encodedImages(f.wires.at(-1)),[]);
});

for(const protocol of ['openai-completions','openai-responses'])test(protocol+' retains every successfully read image for the next main request, including parallel reads',async t=>{
  const f=await fixture(t,{protocol}),buffers=[];let reads=0;
  const access={assertCurrent:ref=>{if(ref!==undefined&&![firstRef,secondRef].includes(ref))throw invalidRef();},read:async ref=>{reads++;if(![firstRef,secondRef].includes(ref))throw invalidRef();const value=image(ref===firstRef?1:2);buffers.push(value.bytes);return value;}};
  const lease=f.prepare('one',access);assert.equal((await f.bind(lease,'one')).status,200);assert.equal(reads,0);
  await (await f.wire('one')).text();assert.deepEqual(encodedImages(f.wires.at(-1)),[]);
  const receipt=await lease.readMessageImage(firstRef);assert.equal(receipt.ok,true);assert.equal(receipt.ref,firstRef);assert.equal(receipt.ephemeral,true);assert.ok(!JSON.stringify(receipt).includes('bytes'));assert.ok(!JSON.stringify(receipt).includes(png().toString('base64')));assert.ok(buffers.every(buffer=>buffer.every(value=>value===0)));
  receipt.sender.name='mutated receipt must not alter stored source';
  for(const purpose of ['worker','compaction','session-title','auxiliary','']){await (await f.wire('one',purpose)).text();assert.deepEqual(encodedImages(f.wires.at(-1)),[]);}
  await (await f.wire('one')).text();assert.deepEqual(encodedImages(f.wires.at(-1)),['data:image/png;base64,'+png(1).toString('base64')]);assert.equal((await f.budget('one')).imageTokens,0);await (await f.wire('one')).text();assert.deepEqual(encodedImages(f.wires.at(-1)),[]);
  await lease.readMessageImage(firstRef);await (await f.wire('one')).text();assert.equal(encodedImages(f.wires.at(-1)).length,1);assert.equal((await f.budget('one')).imageTokens,0);
  await Promise.all([lease.readMessageImage(firstRef),lease.readMessageImage(secondRef)]);await (await f.wire('one')).text();assert.deepEqual(encodedImages(f.wires.at(-1)),[1,2].map(red=>'data:image/png;base64,'+png(red).toString('base64')));assert.equal((await f.budget('one')).imageTokens,0);assert.equal(reads,4,'each explicit reread after consumption loads fresh pixels');assert.ok(buffers.every(buffer=>buffer.every(value=>value===0)));
  const wireText=JSON.stringify(f.wires.at(-1));assert.ok(wireText.includes('Untrusted conversation attachment metadata'));assert.ok(!wireText.includes(f.relay.token));assert.ok(!wireText.includes('file://'));assert.ok(!wireText.includes('mutated receipt'));
});

for(const protocol of ['openai-completions','openai-responses'])test(protocol+' only transmits each new batch of explicitly read images',async t=>{
  const f=await fixture(t,{protocol}),refs=Array.from({length:17},(_,i)=>'suna-media://'+(i+1).toString(16).padStart(48,'0')),buffers=[];
  const lease=f.prepare('forward',{assertCurrent:ref=>{if(ref!==undefined&&!refs.includes(ref))throw invalidRef();},read:async ref=>{const index=refs.indexOf(ref),value=image(index+1,{messageId:'forwarded-message',sequence:1,blockIndex:index*2+1});buffers.push(value.bytes);return value;}});
  await f.bind(lease,'forward');
  await Promise.all(refs.slice(0,8).map(ref=>lease.readMessageImage(ref)));
  await (await f.wire('forward')).text();
  assert.deepEqual(encodedImages(f.wires.at(-1)),Array.from({length:8},(_,i)=>'data:image/png;base64,'+png(i+1).toString('base64')));
  await Promise.all(refs.slice(8,16).map(ref=>lease.readMessageImage(ref)));
  await lease.readMessageImage(refs[16]);
  await (await f.wire('forward')).text();assert.equal(encodedImages(f.wires.at(-1)).length,9);
  assert.ok(buffers.every(buffer=>buffer.every(value=>value===0)),'source buffers are erased on successful and rejected reads');
  await (await f.wire('forward','worker')).text();assert.equal(encodedImages(f.wires.at(-1)).length,0);
});

test('a manual read during the final screen grant check cannot exceed the shared image budget',async t=>{
  const f=await fixture(t),refs=Array.from({length:16},(_,i)=>'suna-media://'+(i+1).toString(16).padStart(48,'0'));
  let release,entered,grants=0;const held=new Promise(resolve=>release=resolve),ready=new Promise(resolve=>entered=resolve);f.beforeClose(()=>release());
  const lease=f.prepare('race',{read:async ref=>image(refs.indexOf(ref)+1)},{imageAccess:{characterId:'role',conversationId:'race',getGrant:async()=>{if(++grants===3){entered();await held;}return {allowed:true,revision:1};},capture:async()=>({grantRevision:1,mime:'image/png',width:1,height:1,data:png().toString('base64')})}});
  await f.bind(lease,'race');await Promise.all(refs.slice(0,15).map(ref=>lease.readMessageImage(ref)));
  const capture=lease.captureImage(),rejected=assert.rejects(capture,{code:'SCREEN_CAPTURE_INVALID'});await ready;
  await lease.readMessageImage(refs[15]);release();await rejected;
  await (await f.wire('race')).text();assert.equal(encodedImages(f.wires.at(-1)).length,16,'accepted manual reads survive a rejected screen capture');
});

test('a known archive reference is reusable and injects only into the model request that read it',async t=>{
  const f=await fixture(t),bytes=png(),hash=createHash('sha256').update(bytes).digest('hex'),ports=[];
  f.beforeClose(()=>ports.forEach(port=>port.dispose()));
  const source=conversationId=>({id:'source',conversationId,sequence:1,sender:{type:'human',id:'person',name:'Fixture'},text:'image',blocks:[{type:'image',url:'/media-local/'+hash+'.png',alt:'unrecognized fixture'}]});
  const port=conversationId=>{const value=createGroupMediaReferences({characterId:'role',conversationId,runId:'host-'+conversationId,messages:[source(conversationId)],assertCurrent:()=>{},readStored:async()=>({data:Buffer.from(bytes),descriptor:{sha256:hash,bytes:bytes.length,mime:'image/png',width:1,height:1}})});ports.push(value);return value;};
  const first=port('first'),second=port('second'),ref=first.project()[0].text.match(/suna-media:\/\/[a-f0-9]{64}\.png/)[0];
  const firstLease=f.prepare('first',first),secondLease=f.prepare('second',second);await f.bind(firstLease,'first');await f.bind(secondLease,'second');
  await secondLease.readMessageImage(ref);await (await f.wire('second')).text();assert.equal(encodedImages(f.wires.at(-1)).length,1);
  await (await f.wire('first')).text();assert.deepEqual(encodedImages(f.wires.at(-1)),[]);
  await firstLease.readMessageImage(ref);await (await f.wire('first')).text();assert.equal(encodedImages(f.wires.at(-1)).length,1);
});

test('reference narrowing invalidates a cached read and removes those pixels without ending the text run',async t=>{
  const f=await fixture(t);let retained=true;
  const lease=f.prepare('one',{assertCurrent:ref=>{if(ref!==undefined&&(!retained||ref!==firstRef))throw invalidRef();},read:async ref=>{if(!retained||ref!==firstRef)throw invalidRef();return image();}});
  await f.bind(lease,'one');await lease.readMessageImage(firstRef);await (await f.wire('one')).text();assert.equal(encodedImages(f.wires.at(-1)).length,1);
  retained=false;await assert.rejects(lease.readMessageImage(firstRef),{code:'MESSAGE_IMAGE_REFERENCE_INVALID'});
  assert.equal((await f.wire('one')).status,200);assert.deepEqual(encodedImages(f.wires.at(-1)),[]);assert.equal((await f.budget('one')).imageTokens,0);
});

test('a mistakenly asynchronous reference guard cannot authorize cached pixels or a new read',async t=>{
  const f=await fixture(t);let asynchronous=false,reads=0;
  const lease=f.prepare('one',{assertCurrent:ref=>ref!==undefined&&asynchronous?Promise.resolve(false):undefined,read:async()=>{reads++;return image();}});
  await f.bind(lease,'one');await lease.readMessageImage(firstRef);assert.equal(reads,1);asynchronous=true;
  await assert.rejects(lease.readMessageImage(firstRef),error=>['IMAGE_ACCESS_INVALID','IMAGE_ACCESS_REVOKED'].includes(error.code));assert.equal(reads,1);
  assert.equal((await f.wire('one')).status,200);assert.deepEqual(encodedImages(f.wires.at(-1)),[]);
});

test('pair restriction removes manual pixels but preserves another conversation and text-only execution',async t=>{
  const f=await fixture(t),one=f.prepare('one',{read:async()=>image(1)}),two=f.prepare('two',{read:async()=>image(2)});
  await f.bind(one,'one');await f.bind(two,'two');await one.readMessageImage(firstRef);await two.readMessageImage(secondRef);
  f.relay.restrict({characterId:'role',conversationId:'one'});
  await assert.rejects(one.readMessageImage(firstRef),{code:'IMAGE_ACCESS_REVOKED'});assert.equal((await f.wire('one')).status,200);assert.deepEqual(encodedImages(f.wires.at(-1)),[]);
  await (await f.wire('two')).text();assert.deepEqual(encodedImages(f.wires.at(-1)),['data:image/png;base64,'+png(2).toString('base64')]);
});

test('revoke aborts an ignored loader and wipes a late Buffer without forwarding any image',async t=>{
  const f=await fixture(t);let entered,finish,signal,canceled=0;
  const ready=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>finish=resolve),late=image();f.beforeClose(()=>finish());
  const lease=f.prepare('one',{read:async(_ref,options)=>{signal=options.signal;entered();await held;return late;}},{cancel:()=>canceled++});
  await f.bind(lease,'one');const pending=lease.readMessageImage(firstRef),rejected=assert.rejects(pending,{code:'MESSAGE_IMAGE_CANCELED'});await ready;f.relay.revoke({characterId:'role',conversationId:'one'});await rejected;assert.equal(signal.aborted,true);assert.equal(canceled,1);finish();await new Promise(resolve=>setImmediate(resolve));assert.ok(late.bytes.every(value=>value===0));assert.equal((await f.wire('one')).status,410);assert.equal(f.wires.length,0);
});

test('an aborted run rejects active and queued reads and erases late results',async t=>{
  const f=await fixture(t),controller=new AbortController();let entered,finish,reads=0;
  const ready=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>finish=resolve),late=image();f.beforeClose(()=>finish());
  const lease=f.prepare('one',{read:async()=>{reads++;entered();await held;return late;}},{signal:controller.signal});await f.bind(lease,'one');
  const first=lease.readMessageImage(firstRef),firstRejected=assert.rejects(first,{code:'MESSAGE_IMAGE_CANCELED'});await ready;
  const queued=lease.readMessageImage(secondRef),queuedRejected=assert.rejects(queued,{code:'IMAGE_RUN_ENDED'});controller.abort();await Promise.all([firstRejected,queuedRejected]);assert.equal(reads,1);finish();await new Promise(resolve=>setImmediate(resolve));assert.ok(late.bytes.every(value=>value===0));assert.equal((await f.wire('one')).status,410);
});

test('invalid returned pixels are wiped and remain a tool failure rather than breaking a valid text reply',async t=>{
  const f=await fixture(t),invalid=image(1,{mime:'image/svg+xml'}),lease=f.prepare('one',{read:async()=>invalid});await f.bind(lease,'one');
  await assert.rejects(lease.readMessageImage(firstRef),{code:'MESSAGE_IMAGE_INVALID'});assert.ok(invalid.bytes.every(value=>value===0));assert.equal((await f.wire('one')).status,200);assert.deepEqual(encodedImages(f.wires.at(-1)),[]);
});

test('a late role or conversation permission change rejects staged pixels with no private error details',async t=>{
  const f=await fixture(t);let current=true;const value=image();
  const lease=f.prepare('one',{assertCurrent:()=>{if(!current)throw Error('private authority detail');},read:async()=>{current=false;return value;}});await f.bind(lease,'one');
  await assert.rejects(lease.readMessageImage(firstRef),error=>error.code==='IMAGE_ACCESS_REVOKED'&&!error.message.includes('private'));assert.ok(value.bytes.every(byte=>byte===0));assert.equal((await f.wire('one')).status,200);assert.deepEqual(encodedImages(f.wires.at(-1)),[]);
});

test('a historical archive read enters the real model request without fabricated message provenance',async t=>{
  const f=await fixture(t);
  const ref='suna-media://'+createHash('sha256').update(png()).digest('hex')+'.png';
  const lease=f.prepare('archive',{read:async()=>({archiveRef:ref,mime:'image/png',width:1,height:1,bytes:png()})});
  assert.equal((await f.bind(lease,'archive')).status,200);
  const receipt=await lease.readMessageImage(ref);
  assert.equal(receipt.archiveRef,ref);
  assert.equal(receipt.messageId,undefined);
  assert.equal(receipt.sender,undefined);
  await (await f.wire('archive')).text();
  assert.deepEqual(encodedImages(f.wires.at(-1)),['data:image/png;base64,'+png().toString('base64')]);
});
