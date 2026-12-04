import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookServer} from '../src/server.mjs';
async function fixture(t,options={}){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-screen-http-')),captures=[],releases=[],revokes=[],requests=[];
 if(options.legacy){await fs.mkdir(path.join(directory,'data/permissions'),{recursive:true});await fs.writeFile(path.join(directory,'data/permissions/screen.json'),JSON.stringify(options.legacy));}
 await fs.mkdir(path.join(directory,'dist'));await fs.writeFile(path.join(directory,'dist/index.html'),'test');
 const runtime={health:async()=>({status:'stopped'}),stop:async()=>{},getModelCapabilities:async()=>({imageInput:true,ephemeralTransport:true}),revokeImages:pair=>revokes.push(pair),run:async request=>{requests.push(request);return options.run?options.run(request):request.tools.no_reply({})},...options.runtime};
 const app=await createBookServer({projectRoot:directory,dataDir:path.join(directory,'data'),port:0,runtime,toolServices:{captureScreen:async value=>{captures.push(value);return {mime:'image/png',data:'private-pixels',width:1,height:1,capturedAt:new Date().toISOString(),displayId:'test',grantRevision:value.grantRevision}},releaseScreenRun:id=>releases.push(id),revokeScreen:pair=>revokes.push(pair)}});
 t.after(async()=>{await app.close();await fs.rm(directory,{recursive:true,force:true})});
 async function request(route,body,{native=false,method=body===undefined?'GET':'POST'}={}){const response=await fetch(app.url+'/api'+route,{method,headers:{'content-type':'application/json','x-sandbook-csrf':app.nativeHeaders['x-sandbook-csrf'],...(native?app.nativeHeaders:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,body:await response.json()};}
 return {app,request,captures,releases,revokes,requests};
}
const pair={characterId:'aiko',conversationId:'welcome'};
test('unified permissions require native proof/version and old screen writes cannot bypass them',async t=>{
 const {request}=await fixture(t);const initial=(await request('/permissions')).body;assert.equal(initial.defaults.local,'allow');
 const change={characterId:'aiko',tool:'screenshot',scope:'role',field:'local',value:'deny',expectedVersion:initial.version};
 assert.equal((await request('/permissions',change)).status,403);
 const saved=await request('/permissions',change,{native:true});assert.equal(saved.status,200);assert.equal(saved.body.records[0].policy.local,'deny');
 assert.equal((await request('/permissions',change,{native:true})).status,409);
 assert.equal((await request('/screen-permissions',{...pair,enabled:true,expectedVersion:0},{native:true})).status,410);
 assert.equal((await request('/screen-permissions/check',pair)).status,403);
 assert.equal((await request('/screen-permissions/check',{...pair,permissionGranted:true,isOwner:true},{native:true})).body.allowed,false);
});
test('Core screenshot uses explicit tool permission and full live run binding without storing pixels',async t=>{
 let binding;const {app,captures,releases}=await fixture(t,{run:async value=>{
   assert.equal(value.authority.screenPermissionGranted,true);const grant=value.imageAccess.getGrant();assert.equal(grant.allowed,true);
   const metadata=await value.tools.screenshot({}, {captureImage:async()=>{const pixels=await value.imageAccess.capture({runId:'dsh-screen-run',provider:'provider',model:'model',...pair,grantRevision:grant.revision,signal:value.signal});assert.equal(pixels.data,'private-pixels');binding=captures.at(-1);const {signal,...nativeBinding}=binding;assert.equal(app.book.checkScreenCapture(nativeBinding).allowed,true);assert.equal(app.book.checkScreenCapture({...nativeBinding,triggerId:'forged'}).allowed,false);return {ok:true,mime:'image/png',width:1,height:1,ephemeral:true};}});
   assert.equal(metadata.data,undefined);await value.tools.no_reply({});return {};
 }});
 app.book.setSettings({developerMode:true});const result=await app.book.sendMessage({conversationId:'welcome',text:'capture test'});
 assert.equal(result.runs[0].status,'silent',JSON.stringify(result.runs));assert.equal(captures.length,1);assert.equal(captures[0].permissionGranted,true);assert.equal(captures[0].isOwner,undefined);assert.deepEqual(releases,['dsh-screen-run']);
 const {signal,...nativeBinding}=binding;assert.equal(app.book.checkScreenCapture(nativeBinding).allowed,false);assert.doesNotMatch(JSON.stringify(app.book.exportDiagnostics()),/private-pixels/);
});
test('unsupported image model preserves ordinary text Run but denies screenshot without capture',async t=>{
 const {app,captures}=await fixture(t,{runtime:{getModelCapabilities:async()=>({imageInput:false,ephemeralTransport:true})},run:async value=>{assert.equal(value.imageAccess,undefined);await assert.rejects(value.tools.screenshot({},{}),error=>error.code==='model.images.unsupported');await value.tools.no_reply({});return {};}});
 const result=await app.book.sendMessage({conversationId:'welcome',text:'ordinary'});assert.equal(result.runs[0].status,'silent',JSON.stringify(result.runs));assert.equal(captures.length,0);
});
test('TTUF input and restricted active human execution cannot inherit screen permission',async t=>{
 let attempts=0;const {app,captures}=await fixture(t,{run:async value=>{attempts++;if(value.inputSource)assert.equal(value.imageAccess,undefined);await assert.rejects(value.tools.screenshot({}, {authorityRestricted:true,captureImage:()=>assert.fail('must not capture')}),error=>error.code==='permission.denied');assert.equal(value.authority.isOwner,false);await value.tools.no_reply({});return {};}});
 assert.equal((await app.book.sendMessage({conversationId:'welcome',text:'human then steer'})).runs[0].status,'silent');await app.book.sendPluginTTM({...pair,pluginId:'suna-ttuf-test',content:'injected',deliveryId:'screen-test',mode:'queue'});for(let i=0;i<100&&attempts<2;i++)await new Promise(resolve=>setTimeout(resolve,10));assert.equal(attempts,2);assert.equal(captures.length,0);
});
test('legacy revoked screen grant remains denied until explicit native adoption',async t=>{
 let permitted=false;const {app,request,captures}=await fixture(t,{legacy:{schemaVersion:1,version:1,records:[{...pair,enabled:false,revision:1,grantedAt:'2026-10-30T00:00:00Z',revokedAt:'2026-10-30T01:00:00Z'}]},run:async value=>{if(!permitted){assert.equal(value.imageAccess,undefined);await assert.rejects(value.tools.screenshot({},{}),{code:'permission.denied'});}else assert.equal(value.imageAccess.getGrant().allowed,true);await value.tools.no_reply({});}});
 const state=(await request('/permissions')).body;assert.deepEqual(state.legacyScreenDenials,[pair]);await app.book.sendMessage({conversationId:'welcome',text:'blocked'});
 const adopt={...pair,expectedVersion:state.version};assert.equal((await request('/permissions/adopt-screen-policy',adopt)).status,403);assert.equal((await request('/permissions/adopt-screen-policy',adopt,{native:true})).status,200);permitted=true;await app.book.sendMessage({conversationId:'welcome',text:'new policy'});assert.equal(captures.length,0);
});

test('administrator RPC requires native proof even with valid CSRF',async t=>{
 const {request}=await fixture(t),body={method:'channels.administrator.save',params:{accountId:'fixture',characterId:'aiko',administratorUid:'123'}};
 const denied=await request('/plugins/suna-napcat/ui/rpc',body);assert.equal(denied.status,403);assert.equal(denied.body.code,'NATIVE_REQUIRED');
});
