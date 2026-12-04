import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {inspectArchivedSunabotSelfies as inspect,backfillSunabotSelfieReferences as backfill} from '../scripts/backfill-sunabot-selfie-references.mjs';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD5Ip3+AAAADElEQVQIHWP4z8AAAAMBAQBb2/lEAAAAAElFTkSuQmCC','base64');
const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
async function fixture(t,{characterId='plana',images=[png]}={}){
 const dataDir=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'suna-backfill-fixture-')));t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
 const archive=`imports/sunabot-${characterId}`,root=path.join(dataDir,archive),roleRoot=path.join(root,'role'),rows=images.map((bytes,i)=>({schemaVersion:1,id:hash(bytes),fileName:`ref${i}.${bytes===gif?'gif':'png'}`,note:`PRIVATE_NOTE_${i}`}));
 const files=new Map([['agent.json',Buffer.from(JSON.stringify({id:characterId}))],['workbench/selfie/references.jsonl',Buffer.from(rows.map(row=>JSON.stringify(row)).join('\n'))],...images.map((bytes,i)=>['workbench/selfie/'+rows[i].fileName,bytes])]);
 const tables={memory_records:[{id:'fixture',data_json:'PRIVATE_RECORD'}]},mediaFiles=[{name:'fixture-media.png',size:png.length,sha256:hash(png)}];
 const manifest={characterId,sourceDigest:'',files:[],mediaFiles};
 for(const [name,bytes]of files){await fs.mkdir(path.dirname(path.join(roleRoot,name)),{recursive:true});await fs.writeFile(path.join(roleRoot,name),bytes);manifest.files.push({name,size:bytes.length,sha256:hash(bytes)});}
 await fs.writeFile(path.join(root,'records.json'),JSON.stringify(tables));
 const save=async({rehash=true}={})=>{if(rehash)manifest.sourceDigest=hash(JSON.stringify({files:manifest.files.map(({name,sha256})=>({name,sha256})),tables:JSON.parse(await fs.readFile(path.join(root,'records.json'),'utf8')),media:manifest.mediaFiles.map(({name,sha256})=>({name,sha256}))}));await fs.writeFile(path.join(root,'manifest.json'),JSON.stringify(manifest));};await save();
 return {dataDir,archive,root,roleRoot,manifest,files,rows,save,characterId};
}
function api(f,{existing=[],snapshotOverride,onPost}={}){
 const calls=[],images=new Map(existing.map(item=>[item.id,item.bytes])),items=existing.map(({id,note})=>({id,note}));let version=existing.length?2:0,postCount=0;
 const snapshot={characters:[{id:f.characterId,sourceImport:{system:'sunabot',sourceDigest:f.manifest.sourceDigest,archive:f.archive}}]};
 const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
 const fetchImpl=async(url,options)=>{
  const parsed=new URL(url),route='/api/characters/'+f.characterId+'/selfie-references';calls.push({path:parsed.pathname,method:options.method});assert.equal(parsed.origin,'http://127.0.0.1:4261');assert.equal(options.redirect,'error');
  if(parsed.pathname==='/api/snapshot')return json(snapshotOverride??snapshot);
  if(parsed.pathname==='/api/bootstrap')return json({csrfToken:'c'.repeat(64)});
  if(parsed.pathname===route&&options.method==='GET')return json({version,items});
  if(parsed.pathname===route&&options.method==='POST'){
   const body=JSON.parse(options.body);assert.equal(options.headers['x-sandbook-csrf'],'c'.repeat(64));assert.equal(options.headers.origin,'http://127.0.0.1:4261');postCount++;
   if(onPost){const response=await onPost({body,postCount,changeVersion:()=>version++});if(response)return response;}
   if(body.expectedVersion!==version)return json({error:{code:'VERSION_CONFLICT',message:'SECRET'}},409);
   const bytes=Buffer.from(body.data,'base64'),id=hash(bytes);assert(!items.some(item=>item.id===id));items.push({id,note:body.note});images.set(id,bytes);version++;return json({version,items});
  }
  const match=new RegExp('^'+route+'/([a-f0-9]{64})/image$').exec(parsed.pathname);if(match&&images.has(match[1]))return new Response(images.get(match[1]));
  assert.fail('unexpected fixture request');
 };
 return {fetchImpl,calls,items,images,get postCount(){return postCount},get version(){return version}};
}
const run=(f,a,options={})=>backfill({dataDir:f.dataDir,characterId:f.characterId,fetchImpl:a.fetchImpl,...options});
test('archive inspection verifies exact role files and preserves source hash through PNG trailer normalization',async t=>{
 const original=Buffer.concat([png,Buffer.from('original trailer')]),f=await fixture(t,{images:[original]});const source=await inspect(f);
 assert.equal(source.archive,f.archive);assert.equal(source.sourceDigest,f.manifest.sourceDigest);assert.equal(source.plan.items[0].sourceId,hash(original));assert.equal(source.plan.items[0].id,hash(png));assert((await fs.readFile(path.join(f.roleRoot,'workbench/selfie/ref0.png'))).equals(original));
});
test('dry-run issues no writes or bootstrap and exposes only safe hashes/counts',async t=>{
 const f=await fixture(t),a=api(f),result=await run(f,a);assert.equal(result.apply,false);assert.equal(result.counts.pending,1);assert.equal(result.counts.added,0);assert.equal(a.postCount,0);assert(!a.calls.some(call=>call.path==='/api/bootstrap'));assert(a.calls.every(call=>call.method==='GET'));assert.equal(result.items[0].noteSha256,hash(f.rows[0].note));const serialized=JSON.stringify(result);for(const privateValue of ['PRIVATE_NOTE',f.dataDir,png.toString('base64'),'csrfToken'])assert(!serialized.includes(privateValue));
});
test('apply merges references preserving avatar and confirms durable intent before POST',async t=>{
 const f=await fixture(t),avatar={id:hash(gif),bytes:gif,note:'USER_AVATAR'},events=[];
 const a=api(f,{existing:[avatar],onPost:()=>{assert.equal(events.at(-1).phase,'add-intent')}}),result=await run(f,a,{apply:true,onProgress:async value=>events.push(value)});
 assert.equal(result.counts.added,1);assert.equal(result.counts.total,2);assert.equal(result.counts.verified,1);assert.equal(a.items[0].note,'USER_AVATAR');assert.deepEqual(events.map(e=>e.phase),['add-intent','confirmed']);assert(!JSON.stringify(events).includes('PRIVATE_NOTE'));assert(!JSON.stringify(events).includes('csrfToken'));
 const again=await run(f,a,{apply:true});assert.equal(again.counts.added,0);assert.equal(again.counts.existing,1);assert.equal(a.postCount,1);
});
test('existing hash keeps user-modified note and reports conflict without POST',async t=>{
 const f=await fixture(t),a=api(f,{existing:[{id:hash(png),bytes:png,note:'user modified PRIVATE'}]}),result=await run(f,a,{apply:true});assert.equal(result.counts.noteConflicts,1);assert.equal(a.postCount,0);assert.equal(a.items[0].note,'user modified PRIVATE');assert(!JSON.stringify(result).includes('user modified'));assert(!a.calls.some(c=>c.path==='/api/bootstrap'));
});
for(const type of ['system','digest','archive','role','duplicate'])test('snapshot source anchor mismatch refuses writes: '+type,async t=>{
 const f=await fixture(t),character={id:f.characterId,sourceImport:{system:'sunabot',sourceDigest:f.manifest.sourceDigest,archive:f.archive}};
 if(type==='system')character.sourceImport.system='other';if(type==='digest')character.sourceImport.sourceDigest='f'.repeat(64);if(type==='archive')character.sourceImport.archive='imports/sunabot-arona';if(type==='role')character.id='arona';
 const a=api(f,{snapshotOverride:{characters:type==='duplicate'?[character,character]:[character]}});await assert.rejects(run(f,a,{apply:true}),{code:'BACKFILL_SOURCE_MISMATCH'});assert.equal(a.postCount,0);assert.equal(a.calls.length,1);
});
for(const file of ['agent.json','workbench/selfie/references.jsonl','workbench/selfie/ref0.png'])test('tampering archive bytes is rejected before API: '+file,async t=>{
 const f=await fixture(t);await fs.appendFile(path.join(f.roleRoot,file),'SECRET');let calls=0;await assert.rejects(backfill({...f,fetchImpl:()=>calls++}),{code:'BACKFILL_ARCHIVE_INVALID'});assert.equal(calls,0);
});
for(const kind of ['image-symlink','image-hardlink','index-symlink','directory-symlink','manifest-hardlink'])test('symlink/hardlink archives refused: '+kind,async t=>{
 const f=await fixture(t),target=path.join(f.roleRoot,kind==='index-symlink'?'workbench/selfie/references.jsonl':'workbench/selfie/ref0.png');
 if(kind==='directory-symlink'){const dir=path.join(f.roleRoot,'workbench/selfie'),other=path.join(f.dataDir,'elsewhere');await fs.rename(dir,other);await fs.symlink(other,dir);}
 else if(kind==='manifest-hardlink')await fs.link(path.join(f.root,'manifest.json'),path.join(f.dataDir,'manifest-copy'));
 else{const copy=path.join(f.dataDir,'copy');await fs.copyFile(target,copy);await fs.unlink(target);if(kind.endsWith('symlink'))await fs.symlink(copy,target);else await fs.link(copy,target);}
 await assert.rejects(inspect(f),{code:'BACKFILL_ARCHIVE_INVALID'});
});
test('index traversal refused even when tampered index manifest hash was updated',async t=>{
 const f=await fixture(t);f.rows[0].fileName='../arona/ref.png';const bytes=Buffer.from(JSON.stringify(f.rows[0]));await fs.writeFile(path.join(f.roleRoot,'workbench/selfie/references.jsonl'),bytes);Object.assign(f.manifest.files.find(x=>x.name==='workbench/selfie/references.jsonl'),{size:bytes.length,sha256:hash(bytes)});await f.save();await assert.rejects(inspect(f),{code:'IMPORT_SELFIE_INDEX_INVALID'});
});
test('missing source photo and absent index with orphan photos are explicit errors',async t=>{
 const f=await fixture(t);await fs.unlink(path.join(f.roleRoot,'workbench/selfie/ref0.png'));await assert.rejects(inspect(f),{code:'IMPORT_SELFIE_FILE_MISSING'});
 const g=await fixture(t);await fs.unlink(path.join(g.roleRoot,'workbench/selfie/references.jsonl'));g.manifest.files=g.manifest.files.filter(x=>x.name!=='workbench/selfie/references.jsonl');await g.save();await assert.rejects(inspect(g),{code:'IMPORT_SELFIE_INDEX_MISSING'});
});
test('partial success then CAS conflict stops; rerun reads current catalog and merges only remaining hash',async t=>{
 const f=await fixture(t,{images:[png,gif]});let conflict=true;const a=api(f,{onPost:({postCount,changeVersion})=>{if(conflict&&postCount===2){changeVersion();conflict=false;return new Response('{"error":"SECRET"}',{status:409})}}});
 await assert.rejects(run(f,a,{apply:true}),{code:'VERSION_CONFLICT'});assert.equal(a.postCount,2);assert.equal(a.items.length,1);
 const result=await run(f,a,{apply:true});assert.equal(result.counts.added,1);assert.equal(result.counts.existing,1);assert.equal(result.counts.verified,2);assert.equal(a.postCount,3);assert.equal(a.items.length,2);
});
for(const kind of ['throw','http','bad-json','wrong-version'])test('ambiguous POST errors are fixed safe errors and never retried: '+kind,async t=>{
 const f=await fixture(t),a=api(f,{onPost:()=>{if(kind==='throw')throw Error('SECRET /private?token=KEY');if(kind==='http')return new Response('SECRET /private',{status:500});if(kind==='bad-json')return new Response('SECRET');return new Response(JSON.stringify({version:100,items:[{id:hash(png),note:f.rows[0].note}]}));}});
 await assert.rejects(run(f,a,{apply:true}),e=>/^BACKFILL_(HTTP_FAILED|RESPONSE_INVALID)$/.test(e.code)&&e.message===e.code&&!e.message.includes('SECRET'));assert.equal(a.postCount,1);
});
test('progress persistence failure prevents POST and cannot leak caller exception',async t=>{const f=await fixture(t),a=api(f);await assert.rejects(run(f,a,{apply:true,onProgress:()=>{throw Error('SECRET')}}),{code:'BACKFILL_PROGRESS_FAILED'});assert.equal(a.postCount,0);});
test('post-read image verification detects corrupt bytes and concurrent catalog revisions',async t=>{
 const f=await fixture(t),a=api(f,{existing:[{id:hash(png),bytes:gif,note:f.rows[0].note}]});await assert.rejects(run(f,a),{code:'BACKFILL_VERIFY_FAILED'});
 const b=api(f),fetchImpl=b.fetchImpl;let reads=0;b.fetchImpl=async(url,opts)=>{const response=await fetchImpl(url,opts);if(url.endsWith('selfie-references')&&++reads===2)return new Response(JSON.stringify({version:10,items:[]}));return response;};await assert.rejects(run(f,b),{code:'VERSION_CONFLICT'});
});
for(const endpoint of ['https://127.0.0.1:4261','http://localhost:4261','http://127.0.0.1.evil/','http://127.0.0.1:4261/path','http://user@127.0.0.1:4261','http://127.0.0.1:4261/?key=SECRET','http://127.0.0.1:4261/#SECRET','http://2130706433:4261'])test('non-exact bare loopback endpoint refused: '+endpoint,async()=>{let calls=0;await assert.rejects(backfill({endpoint,fetchImpl:()=>calls++}),{code:'BACKFILL_ARGUMENT_INVALID'});assert.equal(calls,0);});

test('archive agent ownership and manifest ownership must both match selected role',async t=>{
 const f=await fixture(t);const bytes=Buffer.from(JSON.stringify({id:'arona'}));await fs.writeFile(path.join(f.roleRoot,'agent.json'),bytes);Object.assign(f.manifest.files.find(x=>x.name==='agent.json'),{size:bytes.length,sha256:hash(bytes)});await f.save();await assert.rejects(inspect(f),{code:'IMPORT_SOURCE_ROLE_MISMATCH'});
 const g=await fixture(t);g.manifest.characterId='arona';await g.save();await assert.rejects(inspect(g),{code:'BACKFILL_SOURCE_MISMATCH'});
});
test('archive without selfie directory is a valid absent plan and never bootstraps',async t=>{
 const f=await fixture(t);await fs.rm(path.join(f.roleRoot,'workbench'),{recursive:true});f.manifest.files=f.manifest.files.filter(x=>x.name==='agent.json');await f.save();assert.equal((await inspect(f)).plan.present,false);const a=api(f),result=await run(f,a,{apply:true});assert.equal(result.counts.source,0);assert.equal(a.postCount,0);assert(!a.calls.some(c=>c.path==='/api/bootstrap'));
});
test('capacity is checked before bootstrap or any submission',async t=>{
 const f=await fixture(t),a=api(f,{existing:Array.from({length:9},(_,i)=>({id:hash(Buffer.from('old'+i)),bytes:Buffer.from('old'+i),note:'old'}))});await assert.rejects(run(f,a,{apply:true}),{code:'IMPORT_SELFIE_REFERENCE_LIMIT'});assert.equal(a.postCount,0);assert(!a.calls.some(c=>c.path==='/api/bootstrap'));
});
test('unknown submission that actually committed is never retried; rerun verifies existing hash',async t=>{
 const f=await fixture(t);let first=true;const a=api(f,{onPost:({body,changeVersion})=>{if(first){first=false;const bytes=Buffer.from(body.data,'base64'),id=hash(bytes);a.items.push({id,note:body.note});a.images.set(id,bytes);changeVersion();throw Error('SECRET transport lost after commit');}}});
 await assert.rejects(run(f,a,{apply:true}),{code:'BACKFILL_HTTP_FAILED'});assert.equal(a.postCount,1);const result=await run(f,a,{apply:true});assert.equal(result.counts.existing,1);assert.equal(result.counts.added,0);assert.equal(result.counts.verified,1);assert.equal(a.postCount,1);
});
test('malformed snapshot and malformed catalog are fixed response errors without secret output',async t=>{
 const f=await fixture(t);for(const characters of [null,{},[null]]){const a=api(f,{snapshotOverride:{characters}});await assert.rejects(run(f,a),{code:'BACKFILL_RESPONSE_INVALID'});}
 const a=api(f),fetchImpl=a.fetchImpl;a.fetchImpl=async(url,options)=>url.endsWith('selfie-references')?new Response('{"version":0,"items":[{"id":"SECRET"}]}'):fetchImpl(url,options);await assert.rejects(run(f,a),{code:'BACKFILL_RESPONSE_INVALID'});
});


test('replaced photo and edited index+manifest cannot retain an old imported sourceDigest',async t=>{
 const f=await fixture(t),oldDigest=f.manifest.sourceDigest,photo='workbench/selfie/ref0.png';
 f.rows[0].id=hash(gif);const indexBytes=Buffer.from(JSON.stringify(f.rows[0]));
 await fs.writeFile(path.join(f.roleRoot,photo),gif);await fs.writeFile(path.join(f.roleRoot,'workbench/selfie/references.jsonl'),indexBytes);
 for(const [name,bytes] of [[photo,gif],['workbench/selfie/references.jsonl',indexBytes]])Object.assign(f.manifest.files.find(entry=>entry.name===name),{size:bytes.length,sha256:hash(bytes)});
 await f.save({rehash:false});assert.equal(f.manifest.sourceDigest,oldDigest);const a=api(f);await assert.rejects(run(f,a,{apply:true}),{code:'BACKFILL_SOURCE_MISMATCH'});assert.equal(a.calls.length,0);
});
test('records and media commitments are included in the recomputed digest',async t=>{
 for(const mode of ['records','media','file-order']){
  const f=await fixture(t);
  if(mode==='records')await fs.writeFile(path.join(f.root,'records.json'),JSON.stringify({private:'SECRET_RECORD'}));
  if(mode==='media')f.manifest.mediaFiles[0].sha256='f'.repeat(64);
  if(mode==='file-order')f.manifest.files.reverse();
  await f.save({rehash:false});await assert.rejects(inspect(f),e=>e.code==='BACKFILL_SOURCE_MISMATCH'&&e.message===e.code);
 }
});
test('records require regular single-link bounded local files and valid JSON',async t=>{
 for(const mode of ['symlink','hardlink','too-large','json']){
  const f=await fixture(t),record=path.join(f.root,'records.json');
  if(mode==='hardlink')await fs.link(record,path.join(f.dataDir,'records-copy'));
  if(mode==='symlink'){const copy=path.join(f.dataDir,'records-copy');await fs.rename(record,copy);await fs.symlink(copy,record);}
  if(mode==='too-large')await fs.truncate(record,64*1024*1024+1);
  if(mode==='json')await fs.writeFile(record,'SECRET invalid JSON');
  await assert.rejects(inspect(f),e=>e.code==='BACKFILL_ARCHIVE_INVALID'&&e.message===e.code);
 }
});
