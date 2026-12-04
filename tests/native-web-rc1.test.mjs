import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {Readable} from 'node:stream';
import {loadNativeWebDependencies,safeHttpProvider,NATIVE_WEB_LIMITS,createNativeWebBackend} from '../plugins/suna-dsh/native-web-fetch.mjs';
import {resolveNativePublicAddresses,capturePublicAddressSnapshot,revalidatePublicAddressSnapshot} from '../plugins/suna-dsh/native-web-doh.mjs';
const root=process.env.SUNA_NATIVE_TEST_PROJECT||fileURLToPath(new URL('..',import.meta.url));
const runtime=process.env.SUNA_TEST_RUNTIME_DIR||path.join(root,'.suna-dev/runtime/runtimes/0.2.1-rc.5-bf774be7');
const d=await loadNativeWebDependencies(createRequire(runtime+'/node_modules/@deepseek-ai/dsh/lib/bin.js').resolve);
const signal=()=>new AbortController().signal;
const publicAnswer=[{address:'93.184.216.34',family:4}];
test('actual installed HTTP contract is identified and all required pipeline methods exist',()=>{assert(['owned','response'].includes(d.httpResponseShape));assert.equal(typeof safeHttpProvider(d).resolveAddresses,'function');});
test('complete DNS answer admission rejects empty, malformed, private and mixed sets',async()=>{
 for(const answers of [[],[{address:'bad',family:4}],[{address:'1.1.1.1',family:6}],[...publicAnswer,{address:'127.0.0.1',family:4}],[{address:'::ffff:10.0.0.1',family:6}],[{address:'fc00::1',family:6}]])await assert.rejects(resolveNativePublicAddresses('public.com',signal(),d,async()=>answers),{code:'WEB_BLOCKED_URL'});
 assert.deepEqual(await resolveNativePublicAddresses('public.com',signal(),d,async()=>publicAnswer),publicAnswer);
});
test('DNS64 discovery rejects private embedded IPv4 in every RFC6052 layout',async()=>{
 for(const bits of [32,40,48,56,64,96]){
  const encode=ipv4=>{const bytes=Array(16).fill(0);bytes.splice(0,4,0x20,1,0x48,0x60);const pos=Array.from({length:16},(_,i)=>i).filter(i=>i>=bits/8&&(bits===96||i!==8)).slice(0,4);ipv4.split('.').forEach((v,i)=>bytes[pos[i]]=Number(v));return d.ipaddr.fromByteArray(bytes).toString();};
  const lookup=async host=>[{address:encode(host==='ipv4only.arpa'?'192.0.0.170':'10.0.0.1'),family:6}];
  await assert.rejects(resolveNativePublicAddresses('public.com',signal(),d,lookup),{code:'WEB_BLOCKED_URL'});
 }
});
test('DNS resolution is abortable even when the OS resolver never settles',async()=>{const c=new AbortController();const work=resolveNativePublicAddresses('public.com',c.signal,d,()=>new Promise(()=>{}));c.abort();await assert.rejects(work,{name:'AbortError'});});
test('immutable snapshots revalidate without another lookup',async()=>{const provider={resolveAddresses:(h,s,l)=>resolveNativePublicAddresses(h,s,d,l)};const snapshot=await capturePublicAddressSnapshot({provider,hostname:'public.com',addresses:publicAnswer,signal:signal(),dependencies:d,systemLookup:()=>{throw Error('no DNS expected');}});assert(Object.isFrozen(snapshot.addresses[0]));assert.deepEqual(await revalidatePublicAddressSnapshot({provider,snapshot,signal:signal(),dependencies:d}),publicAnswer);});
function transport({redirect,crossOrigin=false,proxied=false,requestError=false}={}){
 const calls=[],agents=[];class Agent{constructor(){agents.push(this);this.closed=0;}async close(){this.closed++;}async destroy(){this.closed++;}}
 const deps={...d,Agent,ProxyAgent:Agent,proxyRouteFor:()=>proxied?{proxied:true,proxy:'http://127.0.0.1:9'}:{proxied:false},request:async(url,options)=>{calls.push({url:url.href,host:options.headers.host});if(requestError)throw Error('Bearer upstream-secret');const move=redirect&&calls.length===1;return{statusCode:move?302:200,headers:move?{location:crossOrigin?'http://127.0.0.1/private':'/final'}:{'content-type':'text/plain'},body:Readable.from([Buffer.from(move?'':'bounded fixture')])};}};
 const lookup=async()=>proxied?[{address:'198.18.0.1',family:4}]:publicAnswer;
 const queries=[];const queryDoh=async({hostname,type})=>{queries.push(type);return{Status:0,TC:false,Question:[{name:hostname,type}],Answer:type===1?[{name:hostname,type,TTL:60,data:publicAnswer[0].address}]:[]};};
 return{deps,calls,agents,queries,provider:safeHttpProvider(deps,NATIVE_WEB_LIMITS,{systemLookup:lookup,queryDoh})};
}
for(const proxied of [false,true])test(`actual HTTP pipeline pins and closes same-origin redirects; proxy=${proxied}`,async()=>{const f=transport({redirect:true,proxied});const result=await f.provider.fetch({url:'https://public.com/'},signal());assert.equal(result.body.content,'bounded fixture');assert.deepEqual(f.calls.map(c=>c.url),['https://93.184.216.34/','https://93.184.216.34/final']);assert(f.calls.every(c=>c.host==='public.com'));assert(f.agents.every(a=>a.closed===1));if(proxied)assert.deepEqual(f.queries.sort(),[1,28]);});
test('cross-origin redirect never creates a second transport and closes the first',async()=>{const f=transport({redirect:true,crossOrigin:true});await assert.rejects(f.provider.fetch({url:'https://public.com/'},signal()),{code:'WEB_REDIRECT_BLOCKED'});assert.equal(f.calls.length,1);assert(f.agents.every(a=>a.closed===1));});
test('real transport errors are sanitized and the dispatcher is destroyed',async()=>{const f=transport({requestError:true});class Fixed extends d.HttpFetchProvider{resolveAddresses=async()=>publicAnswer;}
 const lifecycle=new AbortController(),backend=await createNativeWebBackend({signal:lifecycle.signal,authorize:()=>true,dependencies:{...f.deps,HttpFetchProvider:Fixed}});const agent={};backend.bindAgent(agent);const exec={agent,name:'web_fetch',arguments:{url:'https://public.com/'},signal:signal()};try{await assert.rejects(backend.execute(exec,()=>backend.provider.fetch(exec.arguments,exec.signal)),e=>e.code==='WEB_PROVIDER_ERROR'&&!e.message.includes('secret'));assert(f.agents.every(a=>a.closed===1));}finally{await backend.close();}});
test('private DoH answers fail before any tunnel is created',async()=>{const f=transport({proxied:true});const provider=safeHttpProvider(f.deps,NATIVE_WEB_LIMITS,{systemLookup:async()=>[{address:'198.18.0.1',family:4}],queryDoh:async({hostname,type})=>({Status:0,TC:false,Question:[{name:hostname,type}],Answer:type===1?[{name:hostname,type,TTL:60,data:'127.0.0.1'}]:[]})});await assert.rejects(provider.fetch({url:'https://public.com/'},signal()),{code:'WEB_BLOCKED_URL'});assert.equal(f.calls.length,0);assert.equal(f.agents.length,0);});
test('a changed proxy route after DNS admission is rejected before transport',async()=>{const f=transport();let changed=false;const provider=safeHttpProvider({...f.deps,proxyRouteFor:()=>changed?{proxied:true,proxy:'http://127.0.0.1:9'}:{proxied:false}},NATIVE_WEB_LIMITS,{systemLookup:async()=>{changed=true;return publicAnswer;}});await assert.rejects(provider.fetch({url:'https://public.com/'},signal()),{code:'WEB_REDIRECT_BLOCKED'});assert.equal(f.calls.length,0);});
test('actual transport cancellation destroys its dispatcher',async()=>{const f=transport();let entered;const ready=new Promise(r=>entered=r);const provider=safeHttpProvider({...f.deps,request:(_url,{signal})=>new Promise((_,reject)=>{entered();signal.addEventListener('abort',()=>reject(signal.reason),{once:true});})},NATIVE_WEB_LIMITS,{systemLookup:async()=>publicAnswer});const c=new AbortController(),work=provider.fetch({url:'https://public.com/'},c.signal);const rejected=assert.rejects(work);await ready;c.abort();await rejected;assert(f.agents.every(a=>a.closed===1));});
