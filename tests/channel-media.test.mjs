import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,symlink,mkdir} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import path from 'node:path';
import os from 'node:os';
import {createChannelMedia,channelSegments,validateQQMediaURL,publicIPv4,fetchQQMedia,resolveQQMediaDNS,videoInfo,byteRange} from '../src/server/channel-media.mjs';
import {crc32} from '../src/channels/archive.mjs';
import {deflateSync} from 'node:zlib';
function pngImage(){const chunk=(name,data)=>{const kind=Buffer.from(name),length=Buffer.alloc(4),crc=Buffer.alloc(4);length.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([kind,data])));return Buffer.concat([length,kind,data,crc]);};const ihdr=Buffer.from('00000001000000010806000000','hex');return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(Buffer.from([0,200,80,40,255]))),chunk('IEND',Buffer.alloc(0))]);}
const png=pngImage();
const box=(type,body)=>{const b=Buffer.alloc(body.length+8);b.writeUInt32BE(b.length);b.write(type,4);body.copy(b,8);return b;};
const video=Buffer.concat([box('ftyp',Buffer.from('isom\0\0\0\0')),box('moov',Buffer.from('test')),box('mdat',Buffer.from('data'))]);
async function fixture(t,download){const root=await mkdtemp(path.join(os.tmpdir(),'suna-media-'));t.after(()=>rm(root,{recursive:true,force:true}));return {root,media:createChannelMedia({dataDir:root,download})};}
function transport(responses,seen=[]){return (url,options,callback)=>{seen.push({url:String(url),options});const req=new EventEmitter();req.end=()=>queueMicrotask(()=>{const value=responses.shift();if(value instanceof Error){req.emit('error',value);return;}const res=Readable.from(value.chunks??[value.data??png]);res.statusCode=value.status??200;res.headers=value.headers??{'content-type':'image/png'};callback(res);});return req;};}
const lookup=async()=>[{address:'1.2.3.4',family:4}];
test('fake-IP-only DNS fallback preserves public-address and original TLS-host checks',async()=>{
 const seen=[],resolved=[];
 const result=await fetchQQMedia('https://gchat.qpic.cn/image?signature=private',{lookup:async()=>[{address:'198.18.0.92',family:4},{address:'198.19.255.254',family:4}],resolvePublic:async(host,{signal})=>{resolved.push(host);assert.equal(signal.aborted,false);return [{address:'1.2.3.4',family:4}];},request:transport([{data:png}],seen)});
 assert.deepEqual(result.data,png);assert.deepEqual(resolved,['gchat.qpic.cn']);assert.equal(new URL(seen[0].url).hostname,'gchat.qpic.cn');
 seen[0].options.lookup('gchat.qpic.cn',{},(error,address)=>{assert.equal(error,null);assert.equal(address,'1.2.3.4');});
 for(const addresses of [['127.0.0.1'],['198.18.0.92','127.0.0.1'],['198.18.0.92','1.2.3.4'],['198.20.0.1','10.1.2.3']]){
  let fallback=false;await assert.rejects(fetchQQMedia('https://gchat.qpic.cn/a',{lookup:async()=>addresses.map(address=>({address,family:4})),resolvePublic:async()=>{fallback=true;return [];},request:()=>assert.fail('must not connect')}));assert.equal(fallback,false);
 }
 await assert.rejects(fetchQQMedia('https://gchat.qpic.cn/a',{lookup:async()=>[{address:'198.18.0.92',family:4}],resolvePublic:async()=>[{address:'127.0.0.1',family:4}],request:()=>assert.fail('must not connect')}));
});
test('fixed DoH uses authenticated bootstrap, bounded responses and validated public answer chain',async()=>{
 const answer={Status:0,Answer:[{name:'gchat.qpic.cn.',type:5,data:'qq-cdn.example.'},{name:'qq-cdn.example.',type:1,data:'1.2.3.4'}]},seen=[];
 const request=transport([{data:Buffer.from(JSON.stringify(answer))}],seen);
 assert.deepEqual(await resolveQQMediaDNS('gchat.qpic.cn',{request}),[{address:'1.2.3.4',family:4}]);
 const url=new URL(seen[0].url);assert.equal(url.hostname,'dns.alidns.com');assert.deepEqual([...url.searchParams],[['name','gchat.qpic.cn'],['type','A']]);assert.equal(seen[0].options.agent,false);
 seen[0].options.lookup('dns.alidns.com',{},(error,address)=>{assert.equal(error,null);assert.equal(address,'223.5.5.5');});
 for(const value of [{Status:2,Answer:answer.Answer},{Status:0,Answer:[{name:'evil.example',type:1,data:'1.2.3.4'}]},{Status:0,Answer:[{name:'gchat.qpic.cn.',type:1,data:'127.0.0.1'}]}])await assert.rejects(resolveQQMediaDNS('gchat.qpic.cn',{request:transport([{data:Buffer.from(JSON.stringify(value))}])}));
 for(const response of [{status:302,headers:{location:'https://example.com'}},{data:Buffer.alloc(8193)},{headers:{'content-encoding':'gzip'},data:Buffer.from('{}')},{data:Buffer.from('bad JSON')}])await assert.rejects(resolveQQMediaDNS('gchat.qpic.cn',{request:transport([response])}));
 await assert.rejects(resolveQQMediaDNS('evil.example',{request:()=>assert.fail('must not query')}));
});
test('expired or missing media can refresh once through plugin and is revalidated before download',async t=>{
 const calls=[],refresh=[];const {media}=await fixture(t,async url=>{calls.push(url);if(url.endsWith('/expired'))throw Error('expired');return {data:png,mime:'image/png'};});
 const converted=await media.convert({message:[{type:'image',data:{url:'https://gchat.qpic.cn/expired',file:'id'}},{type:'image',data:{file:'missing-url'}}]},{resolveMedia:async(segment,{signal})=>{refresh.push(segment.data.file);assert.equal(signal.aborted,false);return 'https://gchat.qpic.cn/fresh';}});
 assert.deepEqual(converted.blocks.map(b=>b.type),['image','image']);assert.deepEqual(refresh,['id','missing-url']);assert.equal(calls.length,3);assert.equal(JSON.stringify(converted).includes('gchat.qpic.cn'),false);
 for(const refreshed of ['file:///tmp/private','http://127.0.0.1/a','https://evil.example/a','https://gchat.qpic.cn/expired',Buffer.from('not a URL')]){
  let count=0;const before=calls.length;const result=await media.convert({raw_message:'[CQ:image,url=https://gchat.qpic.cn/expired]'},{resolveMedia:async()=>{count++;return refreshed;}});assert.equal(result.blocks[0].type,'unavailable');assert.equal(count,1);assert.equal(calls.length,before+1);
 }
});
test('outer media deadline prevents download and interrupts a pending refresh without a late retry',async t=>{
 let calls=0,refreshes=0;const {media}=await fixture(t,async()=>{calls++;throw Error('expired');});
 const cancelled=new AbortController();cancelled.abort();
 const event={raw_message:'[CQ:image,url=https://gchat.qpic.cn/expired]'};
 assert.equal((await media.convert(event,{signal:cancelled.signal,resolveMedia:async()=>{refreshes++;}})).blocks[0].type,'unavailable');assert.equal(calls,0);assert.equal(refreshes,0);
 const controller=new AbortController();let started,release;const waiting=new Promise(resolve=>started=resolve);
 const pending=media.convert(event,{signal:controller.signal,resolveMedia:(_segment,{signal})=>{refreshes++;assert.equal(signal.aborted,false);started();return new Promise(resolve=>release=resolve);}});
 await waiting;controller.abort();assert.equal((await pending).blocks[0].type,'unavailable');release('https://gchat.qpic.cn/fresh');await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);assert.equal(refreshes,1);
});
test('CQ parsing preserves mixed order and decodes once, without reinterpreting escaped CQ',()=>{
 const out=channelSegments({raw_message:'a&amp;b&#91;x&#93;[CQ:image,url=https://gchat.qpic.cn/a?x=1&#44;2&amp;k=3]z[CQ:at,qq=123]'});
 assert.deepEqual(out.map(s=>s.type),['text','image','text','at']);assert.equal(out[0].data.text,'a&b[x]');assert.equal(out[1].data.url,'https://gchat.qpic.cn/a?x=1,2&k=3');
 assert.equal(channelSegments({raw_message:'&#91;CQ:image,url=x&#93;'})[0].type,'text');
 assert.deepEqual(channelSegments({message:[{type:'text',data:{text:'actual'}}],raw_message:'ignored'}),[{type:'text',data:{text:'actual'}}]);
});
test('media URL authority only permits exact QQ HTTPS hosts and public v4 DNS',()=>{
 for(const value of ['http://gchat.qpic.cn/a','https://gchat.qpic.cn.evil.test/a','https://gchat.qpic.cn@127.0.0.1/a','file:///tmp/a','https://gchat.qpic.cn:444/a','https://gchat.qpic.cn/a#b'])assert.throws(()=>validateQQMediaURL(value));
 for(const ip of ['127.0.0.1','0.0.0.0','10.1.2.3','169.254.169.254','172.16.1.1','192.168.1.1','100.64.0.1','224.0.0.1','::1','::ffff:127.0.0.1','198.18.0.1','203.0.113.1','0177.0.0.1','1.2.3.04'])assert.equal(publicIPv4(ip),false,ip);
 assert.equal(publicIPv4('1.2.3.4'),true);
});
test('fetch pins validated address, preserves TLS hostname and revalidates redirects',async()=>{
 const seen=[];const result=await fetchQQMedia('https://gchat.qpic.cn/start',{lookup,request:transport([{status:302,headers:{location:'https://c2cpicdw.qpic.cn/end'}},{data:png}],seen)});
 assert.equal(result.mime,'image/png');assert.deepEqual(result.data,png);assert.equal(seen.length,2);assert.equal(seen[0].options.agent,false);
 seen[0].options.lookup('ignored',{},(error,address,family)=>{assert.equal(error,null);assert.equal(address,'1.2.3.4');assert.equal(family,4);});
 seen[0].options.lookup('ignored',{all:true},(error,records)=>assert.deepEqual(records,[{address:'1.2.3.4',family:4}]));
 await assert.rejects(fetchQQMedia('https://gchat.qpic.cn/start',{lookup,request:transport([{status:302,headers:{location:'http://127.0.0.1/'}}])}));
 let called=false;await assert.rejects(fetchQQMedia('https://gchat.qpic.cn/start',{lookup:async()=>[{address:'127.0.0.1',family:4}],request:()=>{called=true;}}));assert.equal(called,false);
});
test('fetch rejects oversized, compressed, failed and redirect loop responses',async()=>{
 for(const response of [{status:403},{headers:{'content-length':'99'},data:png},{headers:{'content-encoding':'gzip'},data:png},{chunks:[Buffer.alloc(5),Buffer.alloc(5)]}])await assert.rejects(fetchQQMedia('https://gchat.qpic.cn/a',{lookup,request:transport([response]),maxBytes:8}));
 await assert.rejects(fetchQQMedia('https://gchat.qpic.cn/a',{lookup,request:transport(Array.from({length:4},()=>({status:302,headers:{location:'/a'}})))}));
 const controller=new AbortController();controller.abort();await assert.rejects(fetchQQMedia('https://gchat.qpic.cn/a',{lookup,signal:controller.signal}));
});
test('mixed media is archived without exposing remote signatures; unsupported paths are not read',async t=>{
 const {media,root}=await fixture(t,async url=>url.includes('video')?{data:video,mime:'video/mp4'}:{data:png,mime:'image/png'});
 const result=await media.convert({raw_message:'前[CQ:image,url=https://gchat.qpic.cn/a?token=secret]中[CQ:video,url=https://multimedia.nt.qq.com/video?secret=x]后[CQ:image,file=file:///private/secret]'});
 assert.deepEqual(result.blocks.map(b=>b.type),['text','image','text','video','text','unavailable']);
 assert.equal(result.text,'前[图片]中[视频]后图片无法加载');assert.equal(JSON.stringify(result).includes('secret'),false);
 assert.match(result.blocks[1].url,/^\/media-local\/[a-f0-9]{64}\.png$/);
 const filename=await media.resolveVideo(result.blocks[3].relativePath);assert.deepEqual(await readFile(filename),video);
 assert.deepEqual(await readFile(path.join(root,'book','attachments',result.blocks[1].relativePath)),png);
});
test('unavailable media retains order, only functional fallback, and no file or arbitrary network access',async t=>{
 let count=0;const {media}=await fixture(t,async()=>{count++;throw Error('https://signed-secret/');});
 const result=await media.convert({message:[{type:'image',data:{file:'/tmp/private'}},{type:'text',data:{text:'hello'}},{type:'video',data:{url:'https://evil.example/a'}},{type:'image',data:{url:'https://gchat.qpic.cn/a'}}]});
 assert.equal(count,1);assert.deepEqual(result.blocks.map(b=>b.type),['unavailable','text','unavailable','unavailable']);assert.equal(JSON.stringify(result).includes('signed-secret'),false);
});
test('video validates bounded complete containers and declared MIME, archive rejects symlinks and corruption',async t=>{
 assert.equal(videoInfo(video).extension,'mp4');assert.throws(()=>videoInfo(Buffer.from('ftyp <html>')));assert.throws(()=>videoInfo(video.subarray(0,-2)));
 const {media,root}=await fixture(t,async()=>({data:video,mime:'image/png'}));assert.equal((await media.convert({raw_message:'[CQ:video,url=https://gchat.qpic.cn/video]'})).blocks[0].type,'unavailable');
 const {media:valid}=await fixture(t,async()=>({data:video,mime:'video/mp4'}));const result=await valid.convert({raw_message:'[CQ:video,url=https://gchat.qpic.cn/video]'});const file=await valid.resolveVideo(result.blocks[0].relativePath);await writeFile(file,Buffer.from('corrupt'));await assert.rejects(valid.resolveVideo(result.blocks[0].relativePath));
 await assert.rejects(media.resolveVideo('../escape.mp4'));await mkdir(path.join(root,'book','attachments'),{recursive:true});await symlink('/tmp',path.join(root,'book','attachments','a'.repeat(64)+'.mp4'));await assert.rejects(media.resolveVideo('a'.repeat(64)+'.mp4'));
});
test('range validates explicit, suffix and open ends; rejects invalid and multi ranges',()=>{
 assert.equal(byteRange(undefined,100),null);assert.deepEqual(byteRange('bytes=0-9',100),{start:0,end:9});assert.deepEqual(byteRange('bytes=90-',100),{start:90,end:99});assert.deepEqual(byteRange('bytes=-20',100),{start:80,end:99});assert.deepEqual(byteRange('bytes=90-200',100),{start:90,end:99});
 for(const value of ['bytes=100-','bytes=-0','bytes=2-1','bytes=0-1,3-4','bytes=-','garbage','bytes=99999999999999999-'])assert.equal(byteRange(value,100),false,value);
});

test('HTTP video supports range and HEAD; rejects traversal, cross-site and missing CSRF for legacy conversion',async t=>{
 const {createBookServer}=await import('../src/server.mjs');
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-media-http-'));
 class Host extends EventEmitter { async init(){} listPlugins(){return [];} listConnections(){return [];} async close(){} }
 const dataDir=path.join(root,'data'),media=createChannelMedia({dataDir,download:async()=>({data:video,mime:'video/mp4'})});
 const result=await media.convert({raw_message:'[CQ:video,url=https://gchat.qpic.cn/video]'});
 const app=await createBookServer({projectRoot:root,dataDir,port:0,channelHost:new Host(),runtime:{async health(){return {status:'stopped'};},async stop(){}}});
 t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
 const target=app.url+result.blocks[0].url;
 let response=await fetch(target,{headers:{range:'bytes=4-11'}});assert.equal(response.status,206);assert.equal(response.headers.get('content-range'),`bytes 4-11/${video.length}`);assert.equal(response.headers.get('content-type'),'video/mp4');assert.deepEqual(Buffer.from(await response.arrayBuffer()),video.subarray(4,12));
 response=await fetch(target,{method:'HEAD'});assert.equal(response.status,200);assert.equal(response.headers.get('content-length'),String(video.length));assert.equal((await response.arrayBuffer()).byteLength,0);
 response=await fetch(target,{headers:{range:'bytes=99999-'}});assert.equal(response.status,416);assert.equal(response.headers.get('content-range'),`bytes */${video.length}`);
 response=await fetch(target,{headers:{'sec-fetch-site':'cross-site'}});assert.equal(response.status,403);
 response=await fetch(app.url+'/media-local/not-a-hash.mp4');assert.ok(response.status>=400);
 response=await fetch(app.url+'/api/conversations/missing/media',{method:'POST',headers:{'content-type':'application/json'},body:'{"messageIds":["x"]}'});assert.equal(response.status,403);
 const {csrfToken}=await (await fetch(app.url+'/api/bootstrap')).json();
 response=await fetch(app.url+'/api/conversations/missing/media',{method:'POST',headers:{'content-type':'application/json','x-sandbook-csrf':csrfToken},body:'{"messageIds":["x"]}'});assert.equal(response.status,404);
});

test('router keeps image/video blocks and surrounding text in incoming book messages',async t=>{
 const {createBookService}=await import('../src/core/book-service.mjs');const {createChannelRouter}=await import('../src/server/channel-router.mjs');
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-media-router-'));
 class Host extends EventEmitter {listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{}}];} listConnections(){return [];} async createConnection(){} async close(){} }
 const book=createBookService({dataDir:path.join(root,'book')}),media=createChannelMedia({dataDir:root,download:async url=>url.includes('video')?{data:video,mime:'video/mp4'}:{data:png,mime:'image/png'}});
 const router=await createChannelRouter({dataDir:root,book,host:new Host(),media,changed(){},log(){}});
 t.after(async()=>{await router.close();await book.close();await rm(root,{recursive:true,force:true});});
 await router.create({accountId:'fixture',pluginId:'suna-napcat'});
 await router.incoming({accountId:'fixture',pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',group_id:123,user_id:456,self_id:789,message_id:'media1',raw_message:'前[CQ:image,url=https://gchat.qpic.cn/image]中[CQ:video,url=https://gchat.qpic.cn/video]后'}});
 const message=book.snapshot().messages.find(m=>m.externalId==='media1');assert.ok(message);assert.equal(message.text,'前[图片]中[视频]后');assert.deepEqual(message.blocks.map(b=>b.type),['text','image','text','video','text']);assert.equal(JSON.stringify(message).includes('gchat.qpic.cn'),false);
});

test('incoming queue orders media admission but never waits for model or self-echo receipt; close still awaits completion',async t=>{
 const {createBookService}=await import('../src/core/book-service.mjs');const {createChannelRouter}=await import('../src/server/channel-router.mjs');
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-media-order-'));
 const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
 const mediaStarted=deferred(),releaseMedia=deferred(),firstAdmitted=deferred(),secondAdmitted=deferred(),releaseModel=deferred(),echoAdmitted=deferred(),releaseReceipt=deferred(),fourthAdmitted=deferred();
 class Host extends EventEmitter {listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{}}];} listConnections(){return [];} async createConnection(){} async close(){} }
 const actual=createBookService({dataDir:path.join(root,'book')}),order=[];
 const book=new Proxy(actual,{get(target,key){if(key==='ingestChannelEvent')return input=>{
   order.push(input.messageId);
   if(input.messageId==='reject')return Promise.reject(new Error('fixture immediate rejection'));
   if(input.messageId==='first'){const result=target.ingestChannelEvent({...input,dispatch:false});firstAdmitted.resolve();return result.then(async value=>{await releaseModel.promise;return value;});}
   if(input.messageId==='echo'){assert.equal(input.selfEcho,true);echoAdmitted.resolve();return releaseReceipt.promise.then(()=>target.ingestChannelEvent({...input,dispatch:false}));}
   const result=target.ingestChannelEvent({...input,dispatch:false});(input.messageId==='second'?secondAdmitted:fourthAdmitted).resolve();return result;
 };return target[key];}});
 const media={async convert(event){if(event.message_id==='first'){mediaStarted.resolve();await releaseMedia.promise;}return {text:event.raw_message,blocks:[{type:'text',text:event.raw_message}]};}};
 const router=await createChannelRouter({dataDir:root,book,host:new Host(),media,changed(){},log(){}});
 t.after(async()=>{releaseMedia.resolve();releaseModel.resolve();releaseReceipt.resolve();await router.close();await actual.close();await rm(root,{recursive:true,force:true});});
 await router.create({accountId:'fixture',pluginId:'suna-napcat'});
 const input=(id,echo=false)=>({accountId:'fixture',pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',group_id:123,user_id:echo?789:456,self_id:789,message_id:id,raw_message:id}});
 const first=router.incoming(input('first'));await mediaStarted.promise;const second=router.incoming(input('second'));
 await new Promise(r=>setImmediate(r));assert.deepEqual(order,[],'later message cannot pass an earlier media download');
 releaseMedia.resolve();await firstAdmitted.promise;
 await Promise.race([secondAdmitted.promise,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('second admission blocked by model')),1000);timer.unref();})]);
 await second;assert.deepEqual(order,['first','second']);assert.deepEqual(actual.snapshot().messages.filter(m=>m.externalId).map(m=>m.externalId),['first','second']);
 const echo=router.incoming(input('echo',true));await echoAdmitted.promise;const fourth=router.incoming(input('fourth'));
 await Promise.race([fourthAdmitted.promise,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('fourth admission blocked by receipt')),1000);timer.unref();})]);await fourth;
 await assert.rejects(router.incoming(input('reject')),/fixture immediate rejection/);
 let closed=false;const closing=router.close().then(()=>{closed=true;});await new Promise(r=>setImmediate(r));assert.equal(closed,false,'close tracks pending model and receipt completions');
 releaseModel.resolve();await first;await new Promise(r=>setImmediate(r));assert.equal(closed,false,'receipt wait remains tracked after model finishes');
 releaseReceipt.resolve();await echo;await closing;assert.equal(closed,true);
});

test('QQ video reception preserves a streamed MP4 above the old 64 MiB ceiling',async t=>{
  const {createHash}=await import('node:crypto');
  const {stat}=await import('node:fs/promises');
  const payloadBytes=65*1024*1024, mdat=Buffer.alloc(8);
  mdat.writeUInt32BE(payloadBytes+8);mdat.write('mdat',4);
  const prefix=Buffer.concat([box('ftyp',Buffer.from('isom0000')),box('moov',Buffer.from('meta')),mdat]);
  const digest=createHash('sha256'),chunk=Buffer.alloc(1024*1024,0x71);
  function* body(){digest.update(prefix);yield prefix;for(let i=0;i<65;i++){digest.update(chunk);yield chunk;}}
  const {media}=await fixture(t,(url,options)=>fetchQQMedia(url,{...options,lookup,request:transport([{headers:{'content-type':'video/mp4','content-length':String(payloadBytes+prefix.length)},chunks:body()}])}));
  const result=await media.convert({message:[{type:'video',data:{url:'https://gchat.qpic.cn/video'}}]});
  assert.equal(result.blocks[0].type,'video');
  const relative=digest.digest('hex')+'.mp4';
  assert.equal(result.blocks[0].url,'/media-local/'+relative);
  assert.equal((await stat(await media.resolveVideo(relative))).size,payloadBytes+prefix.length);
});
