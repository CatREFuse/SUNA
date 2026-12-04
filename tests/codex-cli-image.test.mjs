import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {stageCodexNativeImage,stageCodexInputImages} from '../src/client/codex-cli-image-artifacts.mjs';
import {createCodexCliImageServer,finishCodexImageResponse} from '../src/client/codex-cli-image-server.mjs';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD5Ip3+AAAADElEQVQIHWP4z8AAAAMBAQBb2/lEAAAAAElFTkSuQmCC','base64');
async function fixture(t){const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'suna-cli-image-test-'))),jobDirectory=path.join(root,'job'),nativeRoot=path.join(root,'native');await fs.mkdir(jobDirectory);await fs.mkdir(nativeRoot);await fs.mkdir(path.join(nativeRoot,'thread-a'));t.after(()=>fs.rm(root,{recursive:true,force:true}));return {root,jobDirectory,nativeRoot,threadId:'thread-a',signal:new AbortController().signal,assertCurrent:()=>true};}
test('only native completed image bytes produce a validated own-job image',async t=>{
 const f=await fixture(t),item={type:'imageGeneration',status:'completed',id:'image-a',result:png.toString('base64')};const output=await stageCodexNativeImage({...f,item});assert(output.bytes.equals(png));assert.equal(output.descriptor.mime,'image/png');assert.deepEqual(output.native,{threadId:'thread-a',itemId:'image-a'});
 for(const invalid of [{...item,type:'agentMessage'},{...item,status:'failed'},{...item,id:'../../outside'},{...item,result:'PRIVATE_NOT_BASE64'}])await assert.rejects(stageCodexNativeImage({...f,item:invalid}));
});
test('same-thread native file copied, other thread, symlink and hardlink rejected',async t=>{
 const f=await fixture(t),file=path.join(f.nativeRoot,f.threadId,'image.png');await fs.writeFile(file,png);const item={type:'imageGeneration',status:'completed',id:'image-a',savedPath:file};assert((await stageCodexNativeImage({...f,item})).bytes.equals(png));
 await assert.rejects(stageCodexNativeImage({...f,threadId:'thread-b',item}));const link=path.join(f.nativeRoot,f.threadId,'link.png');await fs.symlink(file,link);await assert.rejects(stageCodexNativeImage({...f,item:{...item,savedPath:link}}));const hard=path.join(f.nativeRoot,f.threadId,'hard.png');await fs.link(file,hard);await assert.rejects(stageCodexNativeImage({...f,item:{...item,savedPath:hard}}));
});
test('invalid image magic, missing byte output, cancellation and stale lease fail closed',async t=>{
 const f=await fixture(t),item={type:'imageGeneration',status:'completed',id:'image-a',result:Buffer.from('PRIVATE_NOT_IMAGE').toString('base64')};await assert.rejects(stageCodexNativeImage({...f,item}));await assert.rejects(stageCodexNativeImage({...f,item:{...item,result:'',fileId:'unresolved'}}),{code:'IMAGE_CLI_OUTPUT_MISSING'});const controller=new AbortController();controller.abort();await assert.rejects(stageCodexNativeImage({...f,signal:controller.signal,item}));await assert.rejects(stageCodexNativeImage({...f,assertCurrent:()=>false,item}),{code:'IMAGE_CANCELLED'});
});
test('private server has no CORS, requires exact host and secret, and exposes no exec route',async t=>{
 let calls=0;const server=await createCodexCliImageServer({runner:{generate:async()=>{calls++;return {bytes:Buffer.from(png)}}}});t.after(()=>server.close());assert.equal(new URL(server.url).hostname,'127.0.0.1');const headers={'authorization':server.authorization,'content-type':'application/json'};
 for(const extra of [{authorization:'Bearer wrong'},{origin:'https://untrusted.invalid'}]){const response=await fetch(server.url+'/generate',{method:'POST',headers:{...headers,...extra},body:JSON.stringify({prompt:'fixture'})});assert.equal(response.status,403);assert.equal(response.headers.has('access-control-allow-origin'),false);}
 assert.equal((await fetch(server.url+'/execute',{method:'POST',headers,body:'{}'})).status,404);assert.equal(await new Promise((resolve,reject)=>{const req=http.request(server.url+'/generate',{method:'POST',headers:{...headers,host:'untrusted.invalid'}},res=>{res.resume();resolve(res.statusCode)});req.on('error',reject);req.end(JSON.stringify({prompt:'fixture'}));}),403);assert.equal(calls,0);const response=await fetch(server.url+'/generate',{method:'POST',headers,body:JSON.stringify({prompt:'fixture'})});assert.equal(response.status,200);assert(Buffer.from(await response.arrayBuffer()).equals(png));assert.equal(calls,1);
});
test('private server rejects caller cwd/command/model/executable/env/paths',async t=>{
 let calls=0;const server=await createCodexCliImageServer({runner:{generate:async()=>{calls++;return {bytes:Buffer.from(png)}}}});t.after(()=>server.close());for(const field of ['cwd','command','model','executable','env','outputPath']){const response=await fetch(server.url+'/generate',{method:'POST',headers:{authorization:server.authorization,'content-type':'application/json'},body:JSON.stringify({prompt:'fixture',[field]:'PRIVATE'})});assert.equal(response.status,400);assert(!JSON.stringify(await response.json()).includes('PRIVATE'));}assert.equal(calls,0);
});
test('private server permits one job, closing aborts its owned runner',async t=>{
 let started;const entered=new Promise(resolve=>started=resolve);const server=await createCodexCliImageServer({runner:{generate:async(_input,{signal})=>{started();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))}}});const options={method:'POST',headers:{authorization:server.authorization,'content-type':'application/json'},body:JSON.stringify({prompt:'fixture'})};const pending=fetch(server.url+'/generate',options).catch(()=>null);await entered;assert.equal((await fetch(server.url+'/generate',options)).status,409);await server.close();await pending;
});

test('response close without finish or error always settles and removes listeners',async()=>{
 const res=new EventEmitter();res.end=()=>{};const result=finishCodexImageResponse(res,png);res.emit('close');await assert.rejects(result,{code:'IMAGE_CANCELLED'});assert.equal(res.listenerCount('finish'),0);assert.equal(res.listenerCount('error'),0);assert.equal(res.listenerCount('close'),0);
});
test('disconnect while flushing releases job slot and erases only completed response bytes',async t=>{
 let calls=0,large;const server=await createCodexCliImageServer({runner:{generate:async()=>{calls++;if(calls===1){large=Buffer.alloc(16*1024*1024,7);return {bytes:large}}return {bytes:Buffer.from(png)}}}});t.after(()=>server.close());const headers={authorization:server.authorization,'content-type':'application/json'};
 await new Promise((resolve,reject)=>{const request=http.request(server.url+'/generate',{method:'POST',headers},response=>{response.once('data',()=>{response.destroy();resolve()});response.on('error',()=>resolve())});request.on('error',reject);request.end(JSON.stringify({prompt:'fixture'}));});
 let idle=false;for(let i=0;i<50;i++){const health=await(await fetch(server.url+'/health',{headers:{authorization:server.authorization}})).json();if(!health.busy){idle=true;break;}await new Promise(resolve=>setTimeout(resolve,10));}assert(idle);assert(large.every(byte=>byte===0));const response=await fetch(server.url+'/generate',{method:'POST',headers,body:JSON.stringify({prompt:'fixture'})});assert.equal(response.status,200);assert(Buffer.from(await response.arrayBuffer()).equals(png));assert.equal(calls,2);
});

test('explicit native failure overrides completed status and any remaining image bytes',async t=>{
 const f=await fixture(t);for(const status of ['completed','failed'])await assert.rejects(stageCodexNativeImage({...f,item:{type:'imageGeneration',status,id:'image-a',failure:{type:'usageLimitExceeded',limitId:'private-limit',resetsAt:null},result:png.toString('base64')}}),{code:'IMAGE_CLI_USAGE_LIMIT'});
});
test('file identity takes precedence over migration inline result and cannot silently fall back',async t=>{
 const f=await fixture(t),file=path.join(f.nativeRoot,f.threadId,'image.png');await fs.writeFile(file,png);const item={type:'imageGeneration',status:'completed',id:'image-a',fileId:'native-file',result:'INVALID_INLINE',savedPath:file};assert((await stageCodexNativeImage({...f,item})).bytes.equals(png));for(const result of ['',png.toString('base64')])await assert.rejects(stageCodexNativeImage({...f,item:{...item,savedPath:null,result}}),{code:'IMAGE_CLI_OUTPUT_MISSING'});
});

test('native parent swap before open is rejected before external bytes are read',async t=>{
 const f=await fixture(t),bound=path.join(f.nativeRoot,f.threadId),source=path.join(bound,'image.png'),outside=path.join(f.root,'outside');await fs.mkdir(outside);await fs.writeFile(source,png);await fs.writeFile(path.join(outside,'image.png'),png);const realOpen=fs.open;let swapped=false,externalReads=0;
 fs.open=async(...args)=>{if(args[0]===source&&!swapped){swapped=true;await fs.rename(bound,bound+'-old');await fs.symlink(outside,bound);}const handle=await realOpen(...args);if(args[0]===source){const read=handle.read.bind(handle);handle.read=async(...readArgs)=>{externalReads++;return read(...readArgs)};}return handle;};
 try{await assert.rejects(stageCodexNativeImage({...f,item:{type:'imageGeneration',status:'completed',id:'image-a',savedPath:source}}),{code:'IMAGE_CLI_OUTPUT_CHANGED'});assert.equal(externalReads,0);}finally{fs.open=realOpen;}
});
test('cancellation after file read wipes the received bytes before failing',async t=>{
 const f=await fixture(t),source=path.join(f.nativeRoot,f.threadId,'image.png');await fs.writeFile(source,png);const realOpen=fs.open;let received,current=true;
 fs.open=async(...args)=>{const handle=await realOpen(...args);if(args[0]===source){const read=handle.read.bind(handle);handle.read=async(...readArgs)=>{const result=await read(...readArgs);if(readArgs[0].length>1){received=readArgs[0];current=false;}return result;};}return handle;};
 try{await assert.rejects(stageCodexNativeImage({...f,assertCurrent:()=>current,item:{type:'imageGeneration',status:'completed',id:'image-a',savedPath:source}}),{code:'IMAGE_CANCELLED'});assert(received);assert(received.every(byte=>byte===0));}finally{fs.open=realOpen;}
});

test('close is shared and closes HTTP even when runner cleanup fails',async()=>{
 let closes=0;const cleanupError=Error('fixture cleanup failed');const server=await createCodexCliImageServer({runner:{generate:async()=>({bytes:Buffer.from(png)}),close:async()=>{closes++;await new Promise(resolve=>setTimeout(resolve,5));throw cleanupError;}}});const first=server.close(),second=server.close();assert.equal(first,second);await assert.rejects(first,error=>error===cleanupError);assert.equal(closes,1);await assert.rejects(fetch(server.url+'/health',{headers:{authorization:server.authorization}}));
});

test('frozen reference images require exact native path and original-byte hash coverage',async t=>{
 const f=await fixture(t);const expectedInputs=await stageCodexInputImages({...f,referenceImages:[{bytes:png,descriptor:{mime:'image/png',width:1,height:1}}]});assert.equal(expectedInputs.length,1);const input=await fs.readFile(expectedInputs[0].path);assert(input.equals(png));assert.equal((await fs.stat(expectedInputs[0].path)).mode&0o222,0);
 const item={type:'imageGeneration',status:'completed',id:'image-a',result:png.toString('base64'),inputImages:expectedInputs};assert((await stageCodexNativeImage({...f,expectedInputs,item})).bytes.equals(png));
 for(const inputImages of [[],[{...expectedInputs[0],sha256:'0'.repeat(64)}],[{...expectedInputs[0],path:expectedInputs[0].path+'-wrong'}]])await assert.rejects(stageCodexNativeImage({...f,expectedInputs,item:{...item,inputImages}}),{code:'IMAGE_CLI_REFERENCE_MISMATCH'});
 await assert.rejects(stageCodexNativeImage({...f,item}),{code:'IMAGE_CLI_REFERENCE_MISMATCH'});
});
test('frozen references reject wrong metadata and subsequent content replacement',async t=>{
 const f=await fixture(t);await assert.rejects(stageCodexInputImages({...f,referenceImages:[{bytes:png,descriptor:{mime:'image/png',width:2,height:1}}]}),{code:'IMAGE_REFERENCE_INVALID'});
 const expectedInputs=await stageCodexInputImages({...f,referenceImages:[{bytes:png,descriptor:{mime:'image/png',width:1,height:1}}]});await fs.chmod(expectedInputs[0].path,0o600);await fs.writeFile(expectedInputs[0].path,Buffer.from('changed public fixture'));await assert.rejects(stageCodexNativeImage({...f,expectedInputs,item:{type:'imageGeneration',status:'completed',id:'image-a',result:png.toString('base64'),inputImages:expectedInputs}}),{code:'IMAGE_CLI_REFERENCE_MISMATCH'});
});

test('HTTP reference images reach native input buffers and are erased after completion',async t=>{
 let seen,cleanup=0;const server=await createCodexCliImageServer({runner:{generate:async(input)=>{seen=input;assert.equal(input.referenceImages.length,1);assert(input.referenceImages[0].bytes.equals(png));assert.deepEqual(Object.fromEntries(['mime','width','height'].map(k=>[k,input.referenceImages[0].descriptor[k]])),{mime:'image/png',width:1,height:1});assert.equal('references' in input,false);return {bytes:Buffer.from(png),cleanup:async()=>{cleanup++}};}}});t.after(()=>server.close());const response=await fetch(server.url+'/generate',{method:'POST',headers:{authorization:server.authorization,'content-type':'application/json'},body:JSON.stringify({prompt:'fixture',references:[{data:png.toString('base64'),mime:'image/png',width:1,height:1}]})});assert.equal(response.status,200);await response.arrayBuffer();for(let i=0;i<50&&!cleanup;i++)await new Promise(resolve=>setTimeout(resolve,5));assert.equal(cleanup,1);assert(seen.referenceImages[0].bytes.every(byte=>byte===0));
});

test('private image server retains busy slot and close ownership through delayed output cleanup without real sockets',async t=>{
 const {Readable}=await import('node:stream'),{setImmediate:tick}=await import('node:timers/promises');
 let handler,release,entered,jobTask,cleaned=false,closeCalls=0;const gate=new Promise(resolve=>{release=resolve}),cleanupEntered=new Promise(resolve=>{entered=resolve});
 const app=new EventEmitter();app.address=()=>({port:44999});app.listen=(_port,_host,ready)=>{queueMicrotask(ready);return app};app.closeAllConnections=()=>{};app.close=done=>{queueMicrotask(done);return app};
 t.mock.method(http,'createServer',callback=>{handler=callback;return app});
 const server=await createCodexCliImageServer({runner:{generate:async()=>({bytes:Buffer.from(png),cleanup:async()=>{entered();await gate;cleaned=true}}),close:async()=>{closeCalls++;}}});
 t.after(async()=>{release();await jobTask?.catch(()=>{});await server.close();});
 const request=(method,url,body)=>Object.assign(Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]),{method,url,headers:{authorization:server.authorization,host:'127.0.0.1:44999','content-type':'application/json'}});
 const response=()=>{const res=new EventEmitter();Object.assign(res,{headersSent:false,writableEnded:false,destroyed:false});res.writeHead=(status,headers)=>{res.statusCode=status;res.headers=headers;res.headersSent=true;return res};res.end=body=>{res.body=Buffer.isBuffer(body)?Buffer.from(body):body;res.writableEnded=true;queueMicrotask(()=>res.emit('finish'));return res};res.destroy=()=>{res.destroyed=true;res.emit('close')};return res;};
 const output=response();jobTask=handler(request('POST','/generate',{prompt:'public fixture'}),output);await cleanupEntered;assert.equal(output.statusCode,200);assert.equal(cleaned,false);
 const health=response();await handler(request('GET','/health'),health);assert.deepEqual(JSON.parse(health.body),{available:true,busy:true});
 const second=response();await handler(request('POST','/generate',{prompt:'second'}),second);assert.equal(second.statusCode,409);
 let acknowledged=false;const closing=server.close().then(()=>{acknowledged=true});await tick();await tick();assert.equal(closeCalls,1);assert.equal(acknowledged,false);assert.equal(cleaned,false);
 release();await jobTask;await closing;assert.equal(cleaned,true);assert.equal(acknowledged,true);assert.equal(closeCalls,1);
});
