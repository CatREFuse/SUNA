import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {crc32,deflateSync} from 'node:zlib';
import {createSelfieLibrary} from '../src/plugins/selfie-library.mjs';
import {createSelfieLibraryRoutes} from '../src/server/selfie-library-routes.mjs';

function png(red=1){
  const chunk=(kind,data)=>{const name=Buffer.from(kind),length=Buffer.alloc(4),crc=Buffer.alloc(4);length.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([name,data])));return Buffer.concat([length,name,data,crc]);};
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',Buffer.from('00000001000000010806000000','hex')),chunk('IDAT',deflateSync(Buffer.from([0,red,0,0,255]))),chunk('IEND',Buffer.alloc(0))]);
}
class Response extends EventEmitter{
  headers={};status=0;body;destroyed=false;writableEnded=false;
  setHeader(key,value){this.headers[key.toLowerCase()]=value;}
  writeHead(status,headers){this.status=status;for(const [key,value] of Object.entries(headers))this.setHeader(key,value);}
  end(bytes,callback){this.body=Buffer.from(bytes);this.writableEnded=true;this.emit('finish');callback?.();}
}
async function fixture(t,options={}){
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'suna-selfie-routes-')));t.after(()=>rm(root,{recursive:true,force:true}));
  const actual=createSelfieLibrary({root:path.join(root,'library')}),roles=new Set(['a','b']),replies=[],validated=[];
  const library={...actual,...options.library};
  const handle=createSelfieLibraryRoutes({library,validateCharacter:options.validateCharacter??(id=>{validated.push(id);if(!roles.has(id))throw Object.assign(new Error('private role path /Users/example'),{code:'CHARACTER_NOT_FOUND'});return {id};}),writeJson:options.writeJson??((res,status,body)=>{res.status=status;replies.push({status,body:structuredClone(body)});}),isClosing:options.isClosing});
  const call=(pathname,{method='GET',body,rawBody,headers={},res=new Response()}={})=>{
    const url=new URL(pathname,'http://127.0.0.1'),data=rawBody??(body===undefined?undefined:JSON.stringify(body)),req=Readable.from(data===undefined?[]:[Buffer.from(data)]);
    req.method=method;req.headers={'content-type':'application/json',...(data===undefined?{}:{'content-length':String(Buffer.byteLength(data))}),...headers};
    return {req,res,pending:handle(req,res,url,url.pathname)};
  };
  const upload=(patch={},characterId='a')=>call('/characters/'+characterId+'/selfie-references',{method:'POST',body:{data:png().toString('base64'),note:'脸部与服装',expectedVersion:0,...patch}});
  return {actual,library,root,roles,replies,validated,handle,call,upload};
}

test('empty scoped selfie catalogs are real version zero and unknown roles never access storage',async t=>{
  const f=await fixture(t);assert.equal(await f.call('/characters/a/selfie-references').pending,true);assert.deepEqual(f.replies[0],{status:200,body:{version:0,items:[]}});
  let touched=false;const missing=await fixture(t,{library:{list:()=>{touched=true;return {version:0,items:[]};}}});await assert.rejects(missing.call('/characters/missing/selfie-references').pending,{status:404,code:'CHARACTER_NOT_FOUND'});assert.equal(touched,false);assert.equal(missing.replies.length,0);assert.ok(missing.validated.includes('missing'));
});

test('upload, note update and removal use the real role-scoped library and CAS versions',async t=>{
  const f=await fixture(t);await f.upload().pending;const first=f.replies.at(-1).body,id=first.items[0].id;
  assert.equal(first.version,1);assert.equal(first.items[0].note,'脸部与服装');assert.equal('relativePath' in first.items[0],false);assert.equal(typeof first.items[0].bytes,'number');
  await f.call('/characters/b/selfie-references').pending;assert.deepEqual(f.replies.at(-1).body,{version:0,items:[]});
  await f.call('/characters/a/selfie-references/'+id,{method:'PATCH',body:{note:'新的参考说明',expectedVersion:1}}).pending;assert.equal(f.replies.at(-1).body.version,2);assert.equal(f.replies.at(-1).body.items[0].note,'新的参考说明');
  await assert.rejects(f.call('/characters/a/selfie-references/'+id,{method:'PATCH',body:{note:'迟到修改',expectedVersion:1}}).pending,{status:409,code:'VERSION_CONFLICT'});
  await f.call('/characters/a/selfie-references/'+id,{method:'DELETE',body:{expectedVersion:2}}).pending;assert.deepEqual(f.replies.at(-1).body,{version:3,items:[]});
  await assert.rejects(f.call('/characters/a/selfie-references/'+id+'/image').pending,{status:404,code:'SELFIE_REFERENCE_NOT_FOUND'});
});

test('image GET binds the latest catalog version, serves no-store bytes and erases after the write completes',async t=>{
  const f=await fixture(t);await f.upload().pending;const id=f.replies[0].body.items[0].id;let source,readArgs,started,flush;
  const entered=new Promise(resolve=>started=resolve),rawRead=f.actual.readForRun;
  f.library.readForRun=async args=>{readArgs=args;source=await rawRead(args);return source;};
  const res=new Response();res.end=(bytes,callback)=>{assert.deepEqual(bytes,png());started();flush=()=>{res.body=Buffer.from(bytes);res.writableEnded=true;res.emit('finish');callback();};};
  const reading=f.call('/characters/a/selfie-references/'+id+'/image',{res});await entered;assert.deepEqual(source.data,png(),'the Buffer must remain valid while HTTP still owns it');flush();await reading.pending;
  assert.equal(readArgs.characterId,'a');assert.equal(readArgs.id,id);assert.equal(readArgs.revision,1);assert.equal(readArgs.signal.aborted,false);assert.equal(res.status,200);assert.equal(res.headers['content-type'],'image/png');assert.equal(res.headers['content-length'],png().length);assert.equal(res.headers['cache-control'],'no-store');assert.equal(res.headers['x-content-type-options'],'nosniff');assert.deepEqual(res.body,png());assert.ok(source.data.every(byte=>byte===0));
});

test('image requests cannot borrow another role reference or choose an old revision via query',async t=>{
  const f=await fixture(t);await f.upload().pending;const id=f.replies[0].body.items[0].id;
  await assert.rejects(f.call('/characters/b/selfie-references/'+id+'/image').pending,{status:404,code:'SELFIE_REFERENCE_NOT_FOUND'});
  await assert.rejects(f.call('/characters/a/selfie-references/'+id+'/image?revision=0').pending,{status:400});
  let reads=0;f.library.readForRun=()=>{reads++;throw Object.assign(new Error('private change'),{code:'SELFIE_REFERENCES_CHANGED'});};
  await assert.rejects(f.call('/characters/a/selfie-references/'+id+'/image').pending,error=>error.status===409&&error.code==='SELFIE_REFERENCES_CHANGED'&&!error.message.includes('private'));assert.equal(reads,1);
});

test('URL encodings, identifiers, duplicate or unknown queries and malformed suffixes are rejected',async t=>{
  const f=await fixture(t),id='a'.repeat(64);
  for(const uri of ['/characters/%ZZ/selfie-references','/characters/a%2Fb/selfie-references','/characters/a%5Cb/selfie-references','/characters/a%00/selfie-references','/characters/a%252fb/selfie-references','/characters/a/selfie-references/%ZZ','/characters/a/selfie-references/not-a-hash','/characters/a/selfie-references/'+id+'?x=1&x=2','/characters/a/selfie-references?query=all','/characters/a/selfie-references?%FF=x','/characters/a/selfie-references#fragment'])await assert.rejects(f.call(uri).pending,{status:400});
  for(const uri of ['/characters/a/selfie-references/'+id+'/image/extra','/characters/a/selfie-references/'])await assert.rejects(f.call(uri).pending,{status:404});
  assert.equal(await f.call('/characters/a/emojis').pending,false);assert.equal(await f.call('/characters/a/selfie-references-other').pending,false);assert.equal(f.replies.length,0);
});

test('methods advertise the exact Allow contract without consuming mutation bodies',async t=>{
  const f=await fixture(t),id='a'.repeat(64);
  for(const [uri,method,allowed] of [['/characters/a/selfie-references','PATCH','GET, POST'],['/characters/a/selfie-references','DELETE','GET, POST'],['/characters/a/selfie-references/'+id,'GET','PATCH, DELETE'],['/characters/a/selfie-references/'+id,'POST','PATCH, DELETE'],['/characters/a/selfie-references/'+id+'/image','HEAD','GET'],['/characters/a/selfie-references/'+id+'/image','POST','GET']]){
    const request=f.call(uri,{method,rawBody:'invalid JSON'});await assert.rejects(request.pending,{status:405,code:'METHOD_NOT_ALLOWED'});assert.equal(request.res.headers.allow,allowed);
  }
  assert.equal(f.replies.length,0);assert.equal((await f.actual.list({characterId:'a'})).version,0);
});

test('write bodies accept only canonical base64 data, note and integer versions',async t=>{
  const f=await fixture(t);
  for(const patch of [{expectedVersion:-1},{expectedVersion:0.5},{expectedVersion:'0'},{expectedVersion:null},{note:''},{note:'\nline'},{note:'x'.repeat(121)},{note:'x\u0000'},{data:''},{data:'AQ'},{data:'AB=='},{data:'AA==\n'},{data:'data:image/png;base64,AA=='},{data:'file:///private/pixel.png'},{path:'/tmp/image.png'},{characterId:'b'},{mime:'image/png'}])await assert.rejects(f.upload(patch).pending,{status:400});
  for(const method of ['PATCH','DELETE']){
    const id='a'.repeat(64),body=method==='PATCH'?{note:'test',expectedVersion:0,characterId:'b'}:{expectedVersion:0,path:'/tmp/secret'};
    await assert.rejects(f.call('/characters/a/selfie-references/'+id,{method,body}).pending,{status:400});
  }
  const invalidImage=f.upload({data:Buffer.from('not an image').toString('base64')});await assert.rejects(invalidImage.pending,{status:400,code:'MEDIA_INVALID_IMAGE'});
  const longUnicode='🙂'.repeat(120);await f.upload({note:longUnicode}).pending;assert.equal(f.replies.at(-1).body.items[0].note,longUnicode);
});

test('JSON content type, syntax and size limits return fixed HTTP errors',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.call('/characters/a/selfie-references',{method:'POST',rawBody:'{}',headers:{'content-type':'text/plain'}}).pending,{status:415,code:'JSON_REQUIRED'});
  for(const rawBody of ['{','[]','null','1'])await assert.rejects(f.call('/characters/a/selfie-references',{method:'POST',rawBody}).pending,{status:400,code:'JSON_INVALID'});
  await assert.rejects(f.call('/characters/a/selfie-references',{method:'POST',rawBody:'{}',headers:{'content-length':String(16*1024*1024)}}).pending,{status:413,code:'BODY_TOO_LARGE'});
  const over='A'.repeat(4*Math.ceil(8*1024*1024/3));await assert.rejects(f.upload({data:over}).pending,{status:413,code:'SELFIE_IMAGE_TOO_LARGE'});assert.equal((await f.actual.list({characterId:'a'})).items.length,0);
});

test('unexpected storage failures never expose server paths or submitted bytes, and decoded uploads are wiped',async t=>{
  let submitted;const f=await fixture(t,{library:{add:async input=>{submitted=input.bytes;throw Object.assign(new Error('/Users/private/account.png raw image data'),{code:'EACCES'});}}});
  await assert.rejects(f.upload().pending,error=>error.status===500&&error.code==='SELFIE_STORAGE_ERROR'&&!error.message.includes('/Users')&&!error.message.includes('raw image'));assert.ok(submitted.every(byte=>byte===0));assert.equal(f.replies.length,0);
});

test('catalog responses strip private storage fields and corrupt metadata fail closed',async t=>{
  const f=await fixture(t);await f.upload().pending;const current=await f.actual.list({characterId:'a'});
  f.library.list=async()=>({...current,root:'/Users/private',items:current.items.map(item=>({...item,relativePath:'/private/image.png',data:'private base64'}))});await f.call('/characters/a/selfie-references').pending;
  assert.ok(!JSON.stringify(f.replies.at(-1)).includes('/Users'));assert.ok(!JSON.stringify(f.replies.at(-1)).includes('relativePath'));assert.ok(!JSON.stringify(f.replies.at(-1)).includes('base64'));
  for(const bad of [{version:-1,items:[]},{version:0,items:current.items},{version:1,items:[...current.items,...current.items]},{version:1,items:[{...current.items[0],mime:'image/svg+xml'}]}]){f.library.list=async()=>bad;await assert.rejects(f.call('/characters/a/selfie-references').pending,{status:500,code:'SELFIE_STORAGE_ERROR'});}
});

test('closing or role removal during a pending read prevents a success response and wipes loaded pixels',async t=>{
  let closed=true,touched=false;const first=await fixture(t,{isClosing:()=>closed,library:{list:()=>{touched=true;return {version:0,items:[]};}}});await assert.rejects(first.call('/characters/a/selfie-references').pending,{status:503});assert.equal(touched,false);
  closed=false;let finish;const held=new Promise(resolve=>finish=resolve);first.library.list=()=>held;const pending=first.call('/characters/a/selfie-references').pending;await Promise.resolve();closed=true;finish({version:0,items:[]});await assert.rejects(pending,{status:503});assert.equal(first.replies.length,0);
  const f=await fixture(t);await f.upload().pending;const id=f.replies[0].body.items[0].id,read=f.actual.readForRun;let loaded;
  f.library.readForRun=async input=>{loaded=await read(input);f.roles.delete('a');return loaded;};
  await assert.rejects(f.call('/characters/a/selfie-references/'+id+'/image').pending,{status:404,code:'CHARACTER_NOT_FOUND'});assert.ok(loaded.data.every(byte=>byte===0));
});

test('image connection failure wipes the pending response Buffer and yields a fixed error',async t=>{
  const f=await fixture(t);await f.upload().pending;const id=f.replies[0].body.items[0].id,read=f.actual.readForRun;let loaded;
  f.library.readForRun=async input=>{loaded=await read(input);return loaded;};
  const res=new Response();res.end=()=>{res.destroyed=true;res.emit('close');};
  await assert.rejects(f.call('/characters/a/selfie-references/'+id+'/image',{res}).pending,{status:500,code:'SELFIE_STORAGE_ERROR'});assert.ok(loaded.data.every(byte=>byte===0));
});

test('an inconsistent image reader result is erased and never served',async t=>{
  const f=await fixture(t);await f.upload().pending;const id=f.replies[0].body.items[0].id,read=f.actual.readForRun;let loaded;
  f.library.readForRun=async input=>{loaded=await read(input);loaded.data[loaded.data.length-1]^=1;return loaded;};
  const request=f.call('/characters/a/selfie-references/'+id+'/image');await assert.rejects(request.pending,{status:500,code:'SELFIE_STORAGE_ERROR'});assert.equal(request.res.status,0);assert.ok(loaded.data.every(byte=>byte===0));
});
