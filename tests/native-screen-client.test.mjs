import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {deflateSync} from 'node:zlib';
import {crc32} from '../src/channels/archive.mjs';
import {createNativeScreenClient,MAX_NATIVE_SCREEN_BYTES,MAX_NATIVE_SCREEN_IMAGES,MAX_NATIVE_SCREEN_TOTAL_BYTES} from '../src/runtime/native-screen-client.mjs';
import {createScreenCaptureHost} from '../desktop/screen-capture.mjs';

// This suite uses injected private IPC and NativeImage fixtures. No Electron, desktop or model IO.
function chunk(type,data){const name=Buffer.from(type),length=Buffer.alloc(4),crc=Buffer.alloc(4);length.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([name,data])));return Buffer.concat([length,name,data,crc])}
function png(width=16,height=9){
  const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;
  const pixels=Buffer.alloc((width+1)*height,91);for(let y=0;y<height;y++)pixels[y*(width+1)]=0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}
function paddedPng(byteLength){const base=png();return Buffer.concat([base.subarray(0,-12),chunk('paDD',Buffer.alloc(byteLength-base.length-12)),base.subarray(-12)])}
const binding=(runId='run-1',extra={})=>({permissionGranted:true,runId,characterId:'aiko',conversationId:'conversation-a',triggerId:`trigger-${runId}`,provider:'provider',model:'image-model',grantRevision:4,...extra});
const image=(extra={})=>({mime:'image/png',data:png().toString('base64'),width:16,height:9,capturedAt:'2026-10-30T00:00:00.000Z',displayId:'42',grantRevision:4,source:{fullDisplay:true,displayWidth:1600,displayHeight:900,scaleFactor:1,thumbnailWidth:16,thumbnailHeight:9,downscaled:true},...extra});
const collection=(images=[image()],extra={})=>({images,grantRevision:4,capturedAt:'2026-10-30T00:00:00.000Z',...extra});
const match=(code,reason)=>error=>{assert.equal(error.code,code);if(reason)assert.equal(error.reason,reason);assert.doesNotMatch(error.message,/secret|base64|private-path/);return true};
function fixture(t,options={}){
  const transport=new EventEmitter();transport.connected=true;transport.sent=[];transport.send=(message,callback)=>{transport.sent.push(JSON.parse(JSON.stringify(message)));callback?.(null)};
  const client=createNativeScreenClient({transport,...options});t.after(()=>client.close());
  const requests=()=>transport.sent.filter(message=>message.type==='screen-capture');
  const reply=(request,result=image(),extra={})=>transport.emit('message',{type:'screen-capture-result',id:request.id,binding:request.binding,ok:true,result,...extra});
  return {client,transport,requests,reply};
}

test('legacy single-image replies normalize to one atomic collection with whitelisted metadata',async t=>{
  const {client,requests,reply}=fixture(t),input=binding();input.untrustedExtra='private-path';
  const result=client.captureScreen(input),request=requests()[0];
  assert.deepEqual(Object.keys(request).sort(),['binding','id','type']);assert.deepEqual(request.binding,binding());assert.equal(Object.hasOwn(request.binding,'untrustedExtra'),false);
  input.characterId='mutated';
  reply(request,image({extra:'private-path',source:{...image().source,debug:'secret'}}));
  const value=await result;assert.deepEqual(Object.keys(value).sort(),['capturedAt','grantRevision','images']);assert.equal(value.images.length,1);assert.equal(value.images[0].data,png().toString('base64'));assert.equal(value.grantRevision,4);assert.equal(value.capturedAt,value.images[0].capturedAt);assert.equal(Object.hasOwn(value.images[0],'extra'),false);assert.equal(Object.hasOwn(value.images[0].source,'debug'),false);
  assert.equal(JSON.stringify(request).includes(value.images[0].data),false);
});

test('one IPC reply preserves all display ordering and strips collection and image extras',async t=>{
  const {client,requests,reply}=fixture(t),pending=client.captureScreen(binding());
  const images=['42','7','15'].map(displayId=>image({displayId,extra:'private-path',source:{...image().source,debug:'secret'}}));
  reply(requests()[0],collection(images,{debug:'secret',data:'private-path'}));
  const value=await pending;assert.deepEqual(value.images.map(item=>item.displayId),['42','7','15']);assert.deepEqual(Object.keys(value).sort(),['capturedAt','grantRevision','images']);
  assert.equal(value.images.every(item=>!Object.hasOwn(item,'extra')&&!Object.hasOwn(item.source,'debug')),true);assert.equal(requests().length,1);assert.equal(JSON.stringify(requests()).includes(images[0].data),false);
});

test('accepts exactly sixteen displays and rejects empty, malformed or oversized collections',async t=>{
  assert.equal(MAX_NATIVE_SCREEN_IMAGES,16);assert.equal(MAX_NATIVE_SCREEN_TOTAL_BYTES,24*1024*1024);
  const {client,requests,reply}=fixture(t),pending=client.captureScreen(binding('sixteen'));
  reply(requests()[0],collection(Array.from({length:MAX_NATIVE_SCREEN_IMAGES},(_,n)=>image({displayId:String(n)}))));assert.equal((await pending).images.length,16);
  for(const [index,images] of [[],null,{},Array.from({length:17},(_,n)=>image({displayId:String(n)}))].entries()){
    const pending=client.captureScreen(binding(`count-${index}`));reply(requests().at(-1),collection(images));await assert.rejects(pending,match('capture.unavailable',index===3?'image.too_large':'image.invalid'));
  }
});

test('raw PNG byte limits apply independently to each image and the complete collection',async t=>{
  const data=paddedPng(MAX_NATIVE_SCREEN_BYTES).toString('base64'),images=['primary','second','third'].map(displayId=>image({displayId,data}));
  assert.equal(Buffer.from(data,'base64').length*images.length,MAX_NATIVE_SCREEN_TOTAL_BYTES);
  const {client,requests,reply}=fixture(t),exact=client.captureScreen(binding('exact-total'));reply(requests()[0],collection(images));assert.equal((await exact).images.length,3);
  const total=client.captureScreen(binding('over-total'));reply(requests().at(-1),collection([...images,image({displayId:'fourth'})]));await assert.rejects(total,match('capture.unavailable','image.too_large'));
  const individual=client.captureScreen(binding('over-individual'));reply(requests().at(-1),collection([image({data:paddedPng(MAX_NATIVE_SCREEN_BYTES+1).toString('base64')})]));await assert.rejects(individual,match('capture.unavailable','image.too_large'));
});

test('every display must have a unique ID, a valid batch timestamp, and the exact grant revision',async t=>{
  const invalid=[
    [collection([image(),image({displayId:'42'})]),'capture.unavailable','image.invalid'],
    [collection([image({displayId:''})]),'capture.unavailable','image.invalid'],
    [collection([image({displayId:'x'.repeat(513)})]),'capture.unavailable','image.invalid'],
    [collection([image()],{capturedAt:'2026-02-31T00:00:00.000Z'}),'capture.unavailable','image.invalid'],
    [collection([image()],{capturedAt:'2026-10-30'}),'capture.unavailable','image.invalid'],
    [collection([image(),image({displayId:'second',capturedAt:'2026-10-30T00:00:01.000Z'})]),'capture.unavailable','image.invalid'],
    [collection([image({capturedAt:'2026-10-30T24:00:00.000Z'})],{capturedAt:'2026-10-30T24:00:00.000Z'}),'capture.unavailable','image.invalid'],
    [collection([image({capturedAt:undefined})]),'capture.unavailable','image.invalid'],
    [collection([image()],{grantRevision:undefined}),'permission.denied','grant.changed'],
    [collection([image()],{grantRevision:5}),'permission.denied','grant.changed'],
    [collection([image(),image({displayId:'second',grantRevision:5})]),'permission.denied','grant.changed'],
    [collection([image(),image({displayId:'second',grantRevision:undefined})]),'permission.denied','grant.changed'],
  ];
  for(const [index,[value,code,reason]] of invalid.entries()){
    const {client,requests,reply}=fixture(t),pending=client.captureScreen(binding(`metadata-${index}`));reply(requests()[0],value);await assert.rejects(pending,match(code,reason));
  }
});

test('one malformed display rejects the whole collection, cancels sibling work, and tombstones the run',async t=>{
  const {client,transport,requests,reply}=fixture(t),first=client.captureScreen(binding()),second=client.captureScreen(binding());
  reply(requests()[0],collection([image(),image({displayId:'second',data:Buffer.from('not PNG').toString('base64')})]));
  await assert.rejects(first,match('capture.unavailable','image.encoding_invalid'));await assert.rejects(second,match('capture.unavailable','image.encoding_invalid'));
  reply(requests()[1],collection([image(),image({displayId:'second'})]));await assert.rejects(client.captureScreen(binding()),match('capture.unavailable','image.encoding_invalid'));
  assert.equal(transport.sent.filter(item=>item.type==='screen-capture-cancel').length,2);assert.equal(requests().length,2);
});

test('missing permission claims, incomplete contexts and missing grant revisions never reach native IPC',async t=>{
  const {client,requests}=fixture(t);
  await assert.rejects(client.captureScreen(null),match('permission.denied','permission.required'));
  for(const value of [false,undefined,'true',1])await assert.rejects(client.captureScreen(binding(`owner-${value}`,{permissionGranted:value})),match('permission.denied','permission.required'));
  for(const field of ['runId','characterId','conversationId','triggerId','provider','model'])await assert.rejects(client.captureScreen(binding(`field-${field}`,{[field]:''})),match('capture.unavailable','context.invalid'));
  for(const value of [undefined,null,'4',-1,1.1])await assert.rejects(client.captureScreen(binding(`revision-${value}`,{grantRevision:value})),match('permission.denied','grant.invalid'));
  assert.equal(requests().length,0);
});

test('a changed subject or revision cancels the original request and permanently closes that run',async t=>{
  for(const field of ['characterId','conversationId','triggerId','provider','model','grantRevision']){
    const {client,requests,reply}=fixture(t),original=binding(`changed-${field}`),first=client.captureScreen(original),request=requests()[0];
    await assert.rejects(client.captureScreen({...original,[field]:field==='grantRevision'?5:'different'}),match('permission.denied','context.changed'));
    await assert.rejects(first,match('permission.denied','context.changed'));reply(request);
    await assert.rejects(client.captureScreen(original),match('permission.denied','context.changed'));assert.equal(requests().length,1);
  }
});

test('only a matching reply id and exact echoed binding may resolve a request',async t=>{
  const {client,transport,requests,reply}=fixture(t),result=client.captureScreen(binding()),request=requests()[0];
  transport.emit('message',{type:'other-result',id:request.id});transport.emit('message',{type:'screen-capture-result',id:'unknown',ok:true,result:image()});
  reply(request,image(),{binding:{...request.binding,conversationId:'other'}});
  await assert.rejects(result,match('permission.denied','context.changed'));
  await assert.rejects(client.captureScreen(binding()),match('permission.denied','context.changed'));
});

test('native denial errors keep known codes and reasons but never arbitrary native error text',async t=>{
  const {client,requests,reply}=fixture(t),result=client.captureScreen(binding());
  reply(requests()[0],null,{ok:false,error:{code:'permission.denied',reason:'grant.revoked',message:'secret private-path base64'}});
  await assert.rejects(result,match('permission.denied','grant.revoked'));
  const second=client.captureScreen(binding('unknown-error'));
  reply(requests()[1],null,{ok:false,error:{code:'secret',reason:'secret',message:'private-path'}});
  await assert.rejects(second,match('capture.unavailable','host.failed'));
});

test('a reply from a different grant revision is rejected without returning pixels',async t=>{
  const {client,requests,reply}=fixture(t),result=client.captureScreen(binding());reply(requests()[0],image({grantRevision:5}));
  await assert.rejects(result,match('permission.denied','grant.changed'));
});

test('pre-abort and abort during IPC cancel the complete run and ignore late image replies',async t=>{
  const {client,transport,requests,reply}=fixture(t),before=new AbortController();before.abort('secret');
  await assert.rejects(client.captureScreen({...binding('before'),signal:before.signal}),match('run.cancelled','caller.cancelled'));assert.equal(requests().length,0);
  const controller=new AbortController(),first=client.captureScreen({...binding(),signal:controller.signal}),second=client.captureScreen(binding());controller.abort('private-path');
  await assert.rejects(first,match('run.cancelled','caller.cancelled'));await assert.rejects(second,match('run.cancelled','caller.cancelled'));
  assert.equal(transport.sent.filter(value=>value.type==='screen-capture-cancel').length,2);for(const request of requests())reply(request,collection([image(),image({displayId:'second'})]));
  await assert.rejects(client.captureScreen(binding()),match('run.cancelled'));assert.equal(requests().length,2);
});

test('timeout tombstones the run and emits cancellation before dropping a late result',async t=>{
  const {client,transport,requests,reply}=fixture(t,{timeoutMs:10}),result=client.captureScreen(binding());
  await assert.rejects(result,match('run.cancelled','capture.timeout'));assert.ok(transport.sent.some(value=>value.type==='screen-capture-cancel'));reply(requests()[0]);
  await assert.rejects(client.captureScreen(binding()),match('run.cancelled','capture.timeout'));
});

test('releaseRun tombstones unseen and in-flight runs while its fire-and-forget message contains no image',async t=>{
  const {client,transport,requests,reply}=fixture(t);client.releaseRun('unseen');
  await assert.rejects(client.captureScreen(binding('unseen')),match('run.cancelled','run.released'));
  const result=client.captureScreen(binding());client.releaseRun('run-1');await assert.rejects(result,match('run.cancelled','run.released'));reply(requests()[0]);
  await assert.rejects(client.captureScreen(binding()),match('run.cancelled'));assert.equal(requests().length,1);
  assert.deepEqual(transport.sent.find(value=>value.type==='screen-capture-release-run'),{type:'screen-capture-release-run',runId:'unseen'});
});

test('revoke aborts every pending matching pair, preserves other pairs, and does not grant new runs',async t=>{
  const {client,transport,requests,reply}=fixture(t),a=client.captureScreen(binding('a')),b=client.captureScreen(binding('b')),other=client.captureScreen(binding('other',{conversationId:'conversation-b'}));
  client.revoke({characterId:'aiko',conversationId:'conversation-a'});
  await assert.rejects(a,match('permission.denied','grant.revoked'));await assert.rejects(b,match('permission.denied','grant.revoked'));
  reply(requests()[2]);assert.equal((await other).grantRevision,4);
  const fresh=client.captureScreen(binding('new-run'));reply(requests()[3],null,{ok:false,error:{code:'permission.denied',reason:'grant.missing'}});await assert.rejects(fresh,match('permission.denied','grant.missing'));
  assert.deepEqual(transport.sent.find(value=>value.type==='screen-capture-revoke'),{type:'screen-capture-revoke',characterId:'aiko',conversationId:'conversation-a'});
});

test('close and disconnect reject pending work, remove listeners and prevent reconnect reuse',async t=>{
  for(const kind of ['close','disconnect']){
    const {client,transport,requests,reply}=fixture(t),result=client.captureScreen(binding());
    if(kind==='close'){client.close();client.close()}else{transport.connected=false;transport.emit('disconnect')}
    await assert.rejects(result,match(kind==='close'?'tool.disabled':'capture.unavailable'));
    assert.equal(transport.listenerCount('message'),0);assert.equal(transport.listenerCount('disconnect'),0);
    reply(requests()[0]);transport.connected=true;await assert.rejects(client.captureScreen(binding('after')),match('tool.disabled','client.closed'));assert.equal(requests().length,1);
  }
});

test('IPC send callback errors and thrown errors do not expose transport details',async t=>{
  for(const mode of ['callback','throw']){
    const {client,transport}=fixture(t);transport.send=(_message,callback)=>{if(mode==='callback')callback(new Error('secret private-path'));else throw new Error('secret private-path')};
    await assert.rejects(client.captureScreen(binding()),match('capture.unavailable'));
  }
});

test('a transport send failure also cancels previously pending runs and permanently disconnects the client',async t=>{
  const {client,transport}=fixture(t),first=client.captureScreen(binding('first'));
  transport.send=()=>{throw new Error('secret')};
  const second=client.captureScreen(binding('second'));
  await assert.rejects(second,match('capture.unavailable','transport.failed'));
  await assert.rejects(first,match('capture.unavailable','transport.disconnected'));
  transport.connected=true;await assert.rejects(client.captureScreen(binding('after')),match('tool.disabled'));
});

test('an invalid AbortSignal fails before IPC and cannot be repaired by reusing that run id',async t=>{
  const {client,requests}=fixture(t);
  await assert.rejects(client.captureScreen({...binding(),signal:{aborted:false}}),match('capture.unavailable','context.invalid_signal'));
  await assert.rejects(client.captureScreen(binding()),match('capture.unavailable','context.invalid_signal'));
  assert.equal(requests().length,0);
});

test('pending and run registries are bounded without reopening released ids',async t=>{
  const {client,requests,reply}=fixture(t,{maxPending:1,maxTrackedRuns:3}),first=client.captureScreen(binding());
  await assert.rejects(client.captureScreen(binding('busy')),match('capture.unavailable','client.busy'));
  reply(requests()[0]);await first;client.releaseRun('released');client.releaseRun('untracked-at-capacity');
  await assert.rejects(client.captureScreen(binding('released')),match('run.cancelled'));
  await assert.rejects(client.captureScreen(binding('untracked-at-capacity')),match('capture.unavailable','client.capacity'));
  assert.equal(requests().length,1);
});

test('malformed, cropped, oversized or non-PNG replies never return image data',async t=>{
  const variants=[{mime:'image/jpeg'},{data:'secret private-path'},{data:Buffer.from('not a png').toString('base64')},{data:png().subarray(0,33).toString('base64')},{data:Buffer.concat([png(),Buffer.from('secret')]).toString('base64')},{width:4097},{width:17},{height:0},{capturedAt:'private-path'},{displayId:'-1'},{source:{...image().source,fullDisplay:false}},{source:{...image().source,displayHeight:1200}},{source:{...image().source,downscaled:false}},{data:Buffer.alloc(MAX_NATIVE_SCREEN_BYTES+1).toString('base64')}];
  for(let index=0;index<variants.length;index++){
    const {client,requests,reply}=fixture(t),result=client.captureScreen(binding(`invalid-${index}`));reply(requests()[0],image(variants[index]));await assert.rejects(result,match('capture.unavailable'));
  }
});

test('real host and child client agree on the exact revision, complete source metadata and private IPC shape',async t=>{
  const {client,transport}=fixture(t),captureCalls=[],display={id:42,bounds:{x:0,y:0,width:1600,height:900},scaleFactor:1};
  const host=createScreenCaptureHost({authorize:async({binding:subject})=>({allowed:subject.characterId==='aiko',revision:4}),systemPreferences:{getMediaAccessStatus:()=> 'granted'},screen:{getPrimaryDisplay:()=>display,getAllDisplays:()=>[display]},desktopCapturer:{getSources:async options=>{captureCalls.push(options);return [{id:'screen:42:0',display_id:'42',thumbnail:{isEmpty:()=>false,getSize:()=>({width:16,height:9}),toPNG:()=>png()}}]}}});t.after(()=>host.close());
  transport.send=(message,callback)=>{transport.sent.push(message);callback?.(null);if(message.type==='screen-capture')host.capture(message.binding).then(result=>transport.emit('message',{type:'screen-capture-result',id:message.id,binding:message.binding,ok:true,result}),error=>transport.emit('message',{type:'screen-capture-result',id:message.id,binding:message.binding,ok:false,error:{code:error.code,reason:error.reason}}));else if(message.type==='screen-capture-release-run')host.releaseRun(message.runId)};
  const captured=await client.captureScreen(binding());assert.equal(captured.grantRevision,4);assert.equal(captured.images.length,1);assert.equal(captured.images[0].source.fullDisplay,true);assert.equal(captureCalls.length,1);client.releaseRun('run-1');await assert.rejects(client.captureScreen(binding()),match('run.cancelled'));
});
