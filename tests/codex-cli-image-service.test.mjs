async function expectFailure(promise,code){const value=await promise;assert.equal(value.ok,false);assert.equal(value.error.code,code);assert.equal(value.imageAvailable,false);assert.equal(value.error.retryable,false);assert(value.error.recovery.instructions);assert.equal(value.terminate,false);}
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createCodexImageService} from '../src/client/codex-image-service.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {parseMessageContent} from '../src/core/message-content.mjs';
import {createSelfieLibrary} from '../src/plugins/selfie-library.mjs';
import {createCodexCliImageBackend,findCodexImageExecutable} from '../src/client/codex-cli-image-backend.mjs';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD5Ip3+AAAADElEQVQIHWP4z8AAAAMBAQBb2/lEAAAAAElFTkSuQmCC','base64');
async function fixture(t){const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'suna-native-service-'))),workspace=path.join(root,'work');await fs.mkdir(workspace);t.after(()=>fs.rm(root,{recursive:true,force:true}));const scope={characterId:'role-a',toolName:'suna_generate_image',workspace,media:createWorkbenchMedia({workspace,mediaDir:path.join(root,'media')}),assertCurrent:()=>true,signal:new AbortController().signal,config:{textModelId:'gpt-6.1-sol'}};return {root,workspace,scope};}
test('native transport skips OAuth/HTTP completely and archives verified bytes before clearing them',async t=>{
 const f=await fixture(t);let calls=0,cleanups=0,transportBytes;const service=createCodexImageService({resolveProvider:()=>assert.fail('must not read Client grant'),fetchImpl:()=>assert.fail('must not HTTP fallback'),imageTransport:async(input,scope)=>{calls++;assert.equal(input.prompt,'public circle');assert.equal(input.referenceImages.length,0);assert.equal(scope.characterId,'role-a');transportBytes=Buffer.from(png);return {bytes:transportBytes,cleanup:async()=>cleanups++}}});const result=await service.generate({prompt:'public circle'},f.scope);assert.equal(result.ok,true);assert.equal(calls,1);assert.equal(cleanups,1);assert(transportBytes.every(byte=>byte===0));assert((await fs.readFile(path.join(f.workspace,result.media.src))).equals(png));
});
test('native input references are Host-resolved buffers, stay role scoped and are erased after use',async t=>{
 const f=await fixture(t);let retained;const service=createCodexImageService({resolveReference:async ref=>{assert.deepEqual(ref,{kind:'media',id:'own-image'});return {data:png,descriptor:{mime:'image/png',width:1,height:1}}},imageTransport:async input=>{retained=input.referenceImages[0].bytes;assert(retained.equals(png));assert.notEqual(retained,png);return {bytes:Buffer.from(png)}}});await service.generate({prompt:'reference',references:[{kind:'media',id:'own-image'}]},f.scope);assert(retained.every(byte=>byte===0));assert(png.some(byte=>byte!==0));
});
test('generation and two-reference editing return send_message arguments for the exact archived image', async t => {
 const {scope} = await fixture(t);
 const referenceCounts = [];
 const service = createCodexImageService({
  resolveReference: async () => ({data: Buffer.from(png), descriptor: {mime: 'image/png', width: 1, height: 1}}),
  imageTransport: async ({referenceImages}) => {
   referenceCounts.push(referenceImages.length);
   return {bytes: Buffer.from(png)};
  },
 });
 for (const references of [[], ['first', 'second'].map(id => ({kind: 'media', id}))]) {
  const result = await service.generate({prompt: 'fixture', references}, scope);
  const parsed = parseMessageContent(result.send_message.content);
  assert.equal(parsed.segments.length, 1);
  const [image] = await scope.media.persistSegments(parsed.segments);
  assert.equal(image.type, 'image');
  assert.equal(image.sha256, result.media.sha256);
  assert.equal(image.src, result.media.src);
  assert.deepEqual(await fs.readFile(await scope.media.resolveStored(image.relativePath)), png);
 }
 assert.deepEqual(referenceCounts, [0, 2]);
});
test('native selfie still selects the current role library and never substitutes another role',async t=>{
 const f=await fixture(t),library=createSelfieLibrary({root:path.join(f.root,'selfie')}),catalog=await library.add({characterId:'role-a',bytes:png,note:'own identity',expectedVersion:0});let calls=0;const service=createCodexImageService({selfieLibrary:library,rewriteSelfie:async()=>({prompt:'selected identity selfie',selectedSelfieReferenceIds:[catalog.items[0].id]}),imageTransport:async input=>{calls++;assert.equal(input.prompt,'selected identity selfie');assert.equal(input.referenceImages.length,1);assert(input.referenceImages[0].bytes.equals(png));return {bytes:Buffer.from(png)}}});await service.generate({prompt:'selfie'},{...f.scope,toolName:'suna_selfie'});await expectFailure(service.generate({prompt:'foreign'},{...f.scope,toolName:'suna_selfie',characterId:'role-b'}),'SELFIE_REFERENCES_MISSING');assert.equal(calls,1);
});
test('native cancellation waits for owned transport cleanup and never publishes a late result',async t=>{
 const f=await fixture(t),controller=new AbortController();let entered,cleaned=false;const ready=new Promise(resolve=>entered=resolve);const service=createCodexImageService({imageTransport:async(_input,{signal})=>{entered();await new Promise(resolve=>signal.addEventListener('abort',()=>setTimeout(resolve,15),{once:true}));cleaned=true;throw Object.assign(Error('cancelled'),{code:'IMAGE_CANCELLED'})}});const task=service.generate({prompt:'cancel'},{...f.scope,signal:controller.signal}),rejected=assert.rejects(task,{code:'IMAGE_CANCELLED'});await ready;controller.abort();await rejected;assert.equal(cleaned,true);await assert.rejects(fs.stat(path.join(f.workspace,'generated')),{code:'ENOENT'});
});
test('native errors are fixed and caller model/provider/command overrides are rejected before invocation',async t=>{
 const f=await fixture(t);let calls=0;const service=createCodexImageService({imageTransport:async()=>{calls++;throw Error('PRIVATE_UPSTREAM_BODY')}});for(const key of ['modelId','providerId','command','executable','cwd'])await assert.rejects(service.generate({prompt:'safe',[key]:'PRIVATE'},f.scope),{code:'IMAGE_ARGUMENTS_INVALID'});assert.equal(calls,0);await assert.rejects(service.generate({prompt:'safe'},f.scope),error=>error.code==='IMAGE_GENERATION_FAILED'&&error.message==='IMAGE_GENERATION_FAILED');assert.equal(calls,1);
});
test('Host backend fixes model selection without consulting any credential store',async()=>{
 const calls=[];const backend=createCodexCliImageBackend({runner:{generate:async(input,scope)=>{calls.push({input,scope});return {bytes:Buffer.from(png)}},available:async()=>({available:true}),close:async()=>{}}});assert.equal(await backend.available({textModelId:'gpt-6.1-sol'}),true);await backend.generate({prompt:'safe'},{config:{textModelId:'chosen-model'}});assert.equal(calls[0].scope.modelId,'chosen-model');await assert.rejects(backend.generate({prompt:'safe'},{config:{textModelId:'bad\nmodel'}}),{code:'IMAGE_MODEL_UNAVAILABLE'});assert.equal(calls.length,1);await backend.close();
});
test('explicit unavailable executable never falls back to another PATH command',async t=>{
 const f=await fixture(t);await assert.rejects(findCodexImageExecutable({explicit:path.join(f.root,'missing'),environment:{PATH:'/usr/bin:/bin'}}),{code:'IMAGE_CLI_UNAVAILABLE'});const file=path.join(f.root,'codex');await fs.writeFile(file,'fixture binary, never executed');await fs.chmod(file,0o700);assert.equal(await findCodexImageExecutable({explicit:file}),file);
});

test('real missing identity file returns actionable selfie receipt before transport without leaking paths',async t=>{
 const f=await fixture(t),libraryRoot=path.join(f.root,'selfie'),library=createSelfieLibrary({root:libraryRoot}),catalog=await library.add({characterId:'role-a',bytes:png,note:'identity',expectedVersion:0});const roleDirectory=(await fs.readdir(libraryRoot))[0];await fs.unlink(path.join(libraryRoot,roleDirectory,'images',catalog.items[0].id+'.png'));let generated=0;const service=createCodexImageService({selfieLibrary:library,rewriteSelfie:async()=>({prompt:'selfie',selectedSelfieReferenceIds:[catalog.items[0].id]}),imageTransport:async()=>{generated++;throw Error('must not generate')}});const receipt=await service.generate({prompt:'selfie'},{...f.scope,toolName:'suna_selfie'});assert.equal(receipt.ok,false);assert.equal(receipt.imageAvailable,false);assert.equal(receipt.error.code,'SELFIE_REFERENCE_FILE_MISSING');assert.equal(receipt.error.recovery.action,'replace-selfie-reference');assert.equal(receipt.error.retryable,false);assert.equal(receipt.terminate,false);assert.equal(generated,0);assert(!JSON.stringify(receipt).includes(f.root));assert(!JSON.stringify(receipt).includes(catalog.items[0].id));assert.equal((await library.list({characterId:'role-a'})).items.length,1);
});
test('missing chat reference is distinct from output archive failures',async t=>{
 const f=await fixture(t),library=createSelfieLibrary({root:path.join(f.root,'selfie')}),catalog=await library.add({characterId:'role-a',bytes:png,note:'identity',expectedVersion:0});let generated=0;const rewriteSelfie=async()=>({prompt:'selfie',selectedSelfieReferenceIds:[catalog.items[0].id]});const service=createCodexImageService({selfieLibrary:library,rewriteSelfie,resolveReference:async()=>{throw Object.assign(Error('PRIVATE_PATH'),{code:'MEDIA_NOT_FOUND'})},imageTransport:async()=>{generated++;return {bytes:Buffer.from(png)}}});const receipt=await service.generate({prompt:'selfie',references:[{kind:'media',id:'input'}]},{...f.scope,toolName:'suna_selfie'});assert.equal(receipt.error.code,'IMAGE_REFERENCE_UNAVAILABLE');assert.equal(receipt.error.recovery.action,'replace-input-reference');assert.equal(generated,0);assert(!JSON.stringify(receipt).includes('PRIVATE_PATH'));
 const archiveService=createCodexImageService({selfieLibrary:library,rewriteSelfie,imageTransport:async()=>({bytes:Buffer.from(png)})});await assert.rejects(archiveService.generate({prompt:'selfie'},{...f.scope,toolName:'suna_selfie',media:{persistBytes:async()=>{throw Object.assign(Error('PRIVATE_ARCHIVE'),{code:'ENOENT'})}}}),error=>error.code==='IMAGE_GENERATION_FAILED'&&!error.message.includes('PRIVATE_ARCHIVE'));
});

test('migrated large identity stays original in the library while only a bounded prepared copy reaches native transport',async t=>{
 const {default:sharp}=await import('sharp'),{prepareSelfieReference}=await import('../src/client/selfie-reference-preparation.mjs'),{createHash}=await import('node:crypto');const f=await fixture(t),original=await sharp({create:{width:4200,height:2500,channels:3,background:'#3579ac'}}).jpeg().toBuffer(),originalHash=createHash('sha256').update(original).digest('hex'),library=createSelfieLibrary({root:path.join(f.root,'selfie')}),catalog=await library.add({characterId:'role-a',bytes:original,note:'original migrated identity',expectedVersion:0});let seen,prepared;const service=createCodexImageService({selfieLibrary:library,rewriteSelfie:async()=>({prompt:'selfie',selectedSelfieReferenceIds:[catalog.items[0].id]}),prepareReference:async(...args)=>{prepared=await prepareSelfieReference(...args);return prepared},imageTransport:async input=>{seen=input.referenceImages[0];assert.equal(seen.sourceSha256,originalHash);assert.equal(seen.descriptor.mime,'image/jpeg');assert(Math.max(seen.descriptor.width,seen.descriptor.height)<=3840);assert(seen.descriptor.width*seen.descriptor.height<=8294400);assert(seen.bytes.length<=16*1024*1024);assert.notEqual(createHash('sha256').update(seen.bytes).digest('hex'),originalHash);assert(prepared.data.every(byte=>byte===0),'derived source disposed immediately after Host copy');return {bytes:Buffer.from(png)}}});const output=await service.generate({prompt:'use original identity'},{...f.scope,toolName:'suna_selfie'});assert.equal(output.ok,true);assert(seen.bytes.every(byte=>byte===0));const stored=await library.readForRun({characterId:'role-a',id:originalHash,revision:catalog.version});assert(stored.data.equals(original));stored.data.fill(0);assert.equal((await library.list({characterId:'role-a'})).items[0].id,originalHash);
});

// Security obligations retained when the unused image OAuth resolver is retired.
test('CLI route ignores stale image OAuth config, never touches Client grants and does not mutate the model catalog',async t=>{
 const f=await fixture(t),grant=path.join(f.root,'client-openai.json'),registry=path.join(f.root,'model-providers.json');
 const savedGrant='PRIVATE_GRANT_SENTINEL',savedRegistry=JSON.stringify({version:7,models:['worker-only']});await fs.writeFile(grant,savedGrant);await fs.writeFile(registry,savedRegistry);
 let calls=0;const backend=createCodexCliImageBackend({runner:{generate:async(input,scope)=>{calls++;assert.equal(scope.modelId,'chosen-cli-model');assert.deepEqual(Object.keys(input).sort(),['prompt','quality','referenceImages','size']);assert(!JSON.stringify(input).includes(savedGrant));return {bytes:Buffer.from(png)}},close:async()=>{}}});t.after(()=>backend.close());
 const config={textModelId:'chosen-cli-model',providerId:'retired-oauth',imageModelId:'retired-image-model'};
 Object.defineProperties(config,{apiKey:{get:()=>assert.fail('Client API key must not be read')},headers:{get:()=>assert.fail('Client authorization headers must not be read')}});
 const service=createCodexImageService({resolveProvider:()=>assert.fail('retired OAuth resolver must not run'),fetchImpl:()=>assert.fail('no HTTP fallback'),imageTransport:(input,scope)=>backend.generate(input,scope)});
 assert.equal((await service.generate({prompt:'safe'}, {...f.scope,config})).ok,true);assert.equal(calls,1);assert.equal(await fs.readFile(grant,'utf8'),savedGrant);assert.equal(await fs.readFile(registry,'utf8'),savedRegistry);
});
test('revoked Host lease rejects pending CLI output, wipes bytes and awaits cleanup without archiving',async t=>{
 const f=await fixture(t);let release,entered,alive=true,archived=0,cleaned=false;const ready=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve),bytes=Buffer.from(png);
 const service=createCodexImageService({imageTransport:async()=>{entered();await held;return {bytes,cleanup:async()=>{await new Promise(resolve=>setTimeout(resolve,5));cleaned=true}}}});
 const pending=service.generate({prompt:'safe'},{...f.scope,assertCurrent:()=>alive,media:{persistBytes:async()=>{archived++;assert.fail('revoked output must not archive')}}}),rejected=assert.rejects(pending,{code:'IMAGE_CANCELLED'});
 await ready;alive=false;release();await rejected;assert.equal(archived,0);assert.equal(cleaned,true);assert(bytes.every(byte=>byte===0));await assert.rejects(fs.stat(path.join(f.workspace,'generated')),{code:'ENOENT'});
});
test('a deadline expiring during CLI generation cannot publish stale output',async t=>{
 const f=await fixture(t);let now=10,archived=0,cleaned=0;const bytes=Buffer.from(png),service=createCodexImageService({clock:()=>now,imageTransport:async()=>{now=101;return {bytes,cleanup:async()=>cleaned++}}});
 await assert.rejects(service.generate({prompt:'safe'},{...f.scope,deadline:100,media:{persistBytes:async()=>{archived++;assert.fail('expired output must not archive')}}}),error=>error.code==='IMAGE_TIMEOUT'&&error.message==='IMAGE_TIMEOUT');assert.equal(archived,0);assert.equal(cleaned,1);assert(bytes.every(byte=>byte===0));
});
