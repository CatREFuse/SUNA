import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {pathToFileURL,fileURLToPath} from 'node:url';
import path from 'node:path';
import {loadNativeWebDependencies,safeHttpProvider,createNativeWebBackend,NATIVE_WEB_LIMITS,NATIVE_WEB_TOOL_CONFIG,apply} from '../plugins/suna-dsh/native-web-fetch.mjs';
const root=process.env.SUNA_NATIVE_TEST_PROJECT||fileURLToPath(new URL('..',import.meta.url));
const runtimeDir=process.env.SUNA_TEST_RUNTIME_DIR||path.join(root,'.suna-dev/runtime/runtimes/0.2.1-rc.5-bf774be7');
const resolve=createRequire(path.join(runtimeDir,'node_modules/@deepseek-ai/dsh/lib/bin.js')).resolve;
const official=await loadNativeWebDependencies(resolve);
const result={url:'https://example.com/',statusCode:200,body:{kind:'text',content:'bounded synthetic page'},truncated:false};
// Pure lifecycle mocks bind their own transport hook explicitly. Real direct
// and proxied transports are exercised by the separate TLS/DSH fixtures.
function fixture(t,fetcher=async()=>result,{timeoutMs=1000}={}){
 const calls=[],controller=new AbortController();let allowed=true;
 class FakeHttp {constructor(){this.requestOnce=FakeHttp.prototype.requestOnce.bind(this);}async requestOnce(url,signal){calls.push({url,signal});return fetcher(url,signal);}async fetch(request,signal){return this.requestOnce(new URL(request.url),signal);}}
 const promise=createNativeWebBackend({signal:controller.signal,authorize:()=>allowed,dependencies:{...official,HttpFetchProvider:FakeHttp,proxyRouteFor:()=>({proxied:false})},limits:{...NATIVE_WEB_LIMITS,timeoutMs}});
 return promise.then(backend=>{const agent={id:'owner'},exec=()=>({agent,name:'web_fetch',arguments:{url:'https://example.com/'},signal:new AbortController().signal});backend.bindAgent(agent);t.after(()=>backend.close());return{backend,agent,exec,calls,controller,revoke:()=>allowed=false,run:(e=exec())=>backend.execute(e,()=>backend.provider.fetch({url:e.arguments.url},e.signal))};});
}
test('selected official packages load; missing or incompatible dependencies fail closed',async()=>{
 assert.equal(typeof official.HttpFetchProvider.prototype.requestOnce,'function');
 await assert.rejects(loadNativeWebDependencies(()=>{throw Error('missing');}));
 assert.equal(NATIVE_WEB_TOOL_CONFIG.search,false);assert(NATIVE_WEB_TOOL_CONFIG.fetchMaxOutputChars<=32768);
});
test('proxied hops validate public addresses before creating any tunnel, without changing env',async()=>{
 const env={...process.env},calls=[];
 class Http {async resolveAddresses(){return[{address:'127.0.0.1',family:4}];}requestOnce(){calls.push('unsafe');}}
 const provider=safeHttpProvider({...official,httpResponseShape:'owned',HttpFetchProvider:Http,proxyRouteFor:()=>({proxied:true,proxy:'http://127.0.0.1:9'})});
 await assert.rejects(provider.requestOnce(new URL('https://93.184.216.34/'),new AbortController().signal),{code:'WEB_BLOCKED_URL'});assert.deepEqual(calls,[]);assert.deepEqual({...process.env},env);
});
test('no exec, forged exact-id agent, foreign execution signal and mismatched arguments cannot access provider',async t=>{
 const f=await fixture(t);await assert.rejects(f.backend.provider.fetch({url:'https://example.com/'},new AbortController().signal),{code:'WEB_EXECUTION_DENIED'});
 await assert.rejects(f.run({...f.exec(),agent:{id:f.agent.id}}),{code:'WEB_EXECUTION_DENIED'});
 const e=f.exec();await assert.rejects(f.backend.execute(e,()=>f.backend.provider.fetch({url:e.arguments.url},new AbortController().signal)),{code:'WEB_EXECUTION_DENIED'});
 await assert.rejects(f.backend.execute(e,()=>f.backend.provider.fetch({url:'https://other.example/'},e.signal)),{code:'WEB_EXECUTION_DENIED'});assert.equal(f.calls.length,0);
});
test('late async work after execute ends cannot retain the web capability',async t=>{
 const f=await fixture(t);let release,pending;
 await f.backend.execute(f.exec(),()=>{pending=new Promise(resolve=>release=resolve).then(()=>f.backend.provider.fetch({url:'https://example.com/'},f.exec().signal));});
 const rejected=assert.rejects(pending,{code:'WEB_EXECUTION_DENIED'});release();await rejected;assert.equal(f.calls.length,0);
});
test('another run cannot use this private web service even with a valid-looking agent id',async t=>{
 const a=await fixture(t),b=await fixture(t);assert.notEqual(a.backend.provider,b.backend.provider);
 const e=b.exec();await assert.rejects(b.backend.execute(e,()=>a.backend.provider.fetch({url:e.arguments.url},e.signal)),{code:'WEB_EXECUTION_DENIED'});assert.equal(a.calls.length,0);assert.equal(b.calls.length,0);
 assert.equal((await a.run()).body.content,result.body.content);
});
test('per-run concurrency is bounded without starting an extra request',async t=>{
 const releases=[],f=await fixture(t,()=>new Promise(resolve=>releases.push(()=>resolve(result))));
 const a=f.run(),b=f.run();await new Promise(resolve=>setImmediate(resolve));
 await assert.rejects(f.run(),{code:'WEB_FETCH_BUSY'});assert.equal(f.calls.length,2);releases.forEach(release=>release());await Promise.all([a,b]);
});
test('run revocation before and after provider completion cannot deliver page content',async t=>{
 const f=await fixture(t);f.revoke();await assert.rejects(f.run(),{code:'WEB_EXECUTION_DENIED'});assert.equal(f.calls.length,0);
 const g=await fixture(t,async()=>{g.revoke();return result;});await assert.rejects(g.run(),{code:'WEB_EXECUTION_DENIED'});
});
test('execution cancellation aborts the provider, clears concurrency and keeps safe errors',async t=>{
 let seen;const f=await fixture(t,(_url,signal)=>new Promise((_,reject)=>{seen=signal;signal.addEventListener('abort',()=>reject(Error('Bearer secret-auth private body')),{once:true});}));
 const e=f.exec(),control=new AbortController();e.signal=control.signal;const run=f.run(e);const rejected=assert.rejects(run,err=>err.code==='WEB_ABORTED'&&!err.message.includes('secret'));await new Promise(resolve=>setImmediate(resolve));control.abort();await rejected;assert(seen.aborted);
});
test('deadline aborts underlying request and does not leak URL, proxy or upstream error details',async t=>{
 const f=await fixture(t,(_url,signal)=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('proxy://user:password@private/path')),{once:true})),{timeoutMs:25});
 const began=Date.now();await assert.rejects(f.run(),err=>err.code==='WEB_FETCH_TIMEOUT'&&!/password|private/.test(err.message));assert(Date.now()-began<500);
});
test('close cancels in-flight retrieval and leaves no usable service capability',async t=>{
 let seen;const f=await fixture(t,(_url,signal)=>new Promise((_,reject)=>{seen=signal;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});}));
 const task=f.run(),rejected=assert.rejects(task,{code:'WEB_ABORTED'});await new Promise(resolve=>setImmediate(resolve));await f.backend.close();await rejected;assert(seen.aborted);await assert.rejects(f.run(),{code:'WEB_EXECUTION_DENIED'});
});
test('official public-address provider refuses loopback/private/metadata and URL credentials without transport',async t=>{
 const controller=new AbortController(),backend=await createNativeWebBackend({signal:controller.signal,authorize:()=>true,dependencies:official}),agent={id:'only'};backend.bindAgent(agent);t.after(()=>backend.close());
 for(const url of ['http://127.0.0.1/','http://[::1]/','http://10.1.2.3/','http://169.254.169.254/latest/meta-data','https://user:secret@example.com/','file:///private/secret','invalid-secret']){
  const e={agent,name:'web_fetch',arguments:{url},signal:controller.signal};await assert.rejects(backend.execute(e,()=>backend.provider.fetch({url},e.signal)),err=>(['WEB_BLOCKED_URL','WEB_INVALID_URL'].includes(err.code)||(url==='http://[::1]/'&&err.code==='WEB_PROVIDER_ERROR'))&&!err.message.includes('secret'));
 }
});
test('official byte/body bounds reject declared overflow and truncate streaming excess',async()=>{
 const provider=safeHttpProvider(official,{...NATIVE_WEB_LIMITS,maxResponseBytes:10,maxBodyChars:5});
 await assert.rejects(provider.readBody(new Response('large',{headers:{'content-type':'text/plain','content-length':'11'}}),new URL('https://example.com/'),new AbortController().signal),{code:'WEB_FETCH_TOO_LARGE'});
 const value=await provider.readBody(new Response('12345678901234567890',{headers:{'content-type':'text/plain'}}),new URL('https://example.com/'),new AbortController().signal);assert.equal(value.body.content,'12345');assert.equal(value.truncated,true);
});
test('private plugin registers only on its isolated web and applies exact execution middleware',async t=>{
 const f=await fixture(t);let provider,handler;
 apply({web:{registerFetchProvider(p){provider=p;}},on(name,fn){assert.equal(name,'tools/execute');handler=fn;}},{bindingId:f.backend.bindingId});assert.equal(provider,f.backend.provider);
 const e=f.exec();assert.equal((await handler(e,()=>provider.fetch({url:e.arguments.url},e.signal))).statusCode,200);
});

test('official HTTP pipeline plus official model tool render a controlled transport fixture, never public DNS',async t=>{
 const hops=[];
 class TransportFixture extends official.HttpFetchProvider {
  constructor(...args){super(...args);this.requestOnce=TransportFixture.prototype.requestOnce.bind(this);}
  async requestOnce(url,signal){assert(!signal.aborted);hops.push(url.href);const response=url.pathname==='/'?new Response('',{status:302,headers:{location:'/page'}}):new Response('<h1>Controlled page</h1><p>Visible fixture text</p><script>do-not-execute</script><div hidden>hidden payload</div>',{headers:{'content-type':'text/html'}});return official.httpResponseShape==='response'?response:{response,close:async()=>{}};}
 }
 const controller=new AbortController(),backend=await createNativeWebBackend({signal:controller.signal,authorize:()=>true,dependencies:{...official,HttpFetchProvider:TransportFixture,proxyRouteFor:()=>({proxied:false})}});t.after(()=>backend.close());const agent={id:'fixture'};backend.bindAgent(agent);
 const toolModule=await import(pathToFileURL(resolve('@deepseek-ai/dsh-tool-web')).href);let definition;
 toolModule.apply({web:{fetch:(...args)=>backend.provider.fetch(...args)},tools:{register(tool){assert.equal(tool.name,'web_fetch');definition=tool;}},systemPrompt:{section(){},getSectionOrder(){return 0;}}},{searchMaxResults:10,searchMaxQueries:10,searchSummaryMaxChars:800,searchTimeoutMs:30000,...NATIVE_WEB_TOOL_CONFIG});
 const exec={agent,name:'web_fetch',arguments:{url:'https://fixture.example.com/'},signal:controller.signal};
 const output=await backend.execute(exec,()=>definition.execute(exec.arguments,exec));assert.equal(output.statusCode,200);assert.deepEqual(hops,['https://fixture.example.com/','https://fixture.example.com/page']);
 const rendered=JSON.stringify(definition.output.render(exec.arguments,output));assert.match(rendered,/Visible fixture text/);assert.match(rendered,/untrusted/i);assert(!rendered.includes('do-not-execute'));assert(!rendered.includes('hidden payload'));assert(rendered.length<=NATIVE_WEB_TOOL_CONFIG.fetchMaxOutputChars+100);
 assert.deepEqual(Object.keys(definition.parameters.properties),['url'],'no model host/Agent/provider parameters');
});
test('official redirect policy blocks crossing origins before another transport hop',async t=>{
 let requests=0;
 class TransportFixture extends official.HttpFetchProvider {constructor(...args){super(...args);this.requestOnce=TransportFixture.prototype.requestOnce.bind(this);}async requestOnce(){requests++;const response=new Response('',{status:302,headers:{location:'http://127.0.0.1/private'}});return official.httpResponseShape==='response'?response:{response,close:async()=>{}};}}
 const controller=new AbortController(),backend=await createNativeWebBackend({signal:controller.signal,authorize:()=>true,dependencies:{...official,HttpFetchProvider:TransportFixture,proxyRouteFor:()=>({proxied:false})}});t.after(()=>backend.close());const agent={id:'fixture'};backend.bindAgent(agent);const e={agent,name:'web_fetch',arguments:{url:'https://fixture.example.com/'},signal:controller.signal};await assert.rejects(backend.execute(e,()=>backend.provider.fetch({url:e.arguments.url},e.signal)),{code:'WEB_REDIRECT_BLOCKED'});assert.equal(requests,1);
});
test('real installed proxy policy cannot bypass official private-address validation in a separate process',()=>{
 const moduleUrl=new URL('../plugins/suna-dsh/native-web-fetch.mjs',import.meta.url).href,proxyUrl=pathToFileURL(resolve('@deepseek-ai/dsh-http-proxy')).href;
 const source=`import assert from 'node:assert/strict';import {createRequire} from 'node:module';import {loadNativeWebDependencies,safeHttpProvider} from ${JSON.stringify(moduleUrl)};import {installProxyFromEnvironment,proxyRouteFor} from ${JSON.stringify(proxyUrl)};const teardown=await installProxyFromEnvironment({get:key=>{const value=({HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9',NO_PROXY:''})[key];return value===undefined?undefined:{value};}},()=>{});try{const d=await loadNativeWebDependencies(createRequire(${JSON.stringify(path.join(runtimeDir,'node_modules/@deepseek-ai/dsh/lib/bin.js'))}).resolve);assert(proxyRouteFor(new URL('https://example.com')).proxied);const provider=safeHttpProvider(d);await assert.rejects(provider.fetch({url:'http://127.0.0.1/'}),{code:'WEB_BLOCKED_URL'});}finally{await teardown();}`;
 const result=spawnSync(process.execPath,['--input-type=module'],{input:source,encoding:'utf8',timeout:5000});assert.equal(result.status,0,result.stderr);
});
test('process-wide resource cap bounds concurrent fetches across independent run backends',async t=>{
 const releases=[],instances=[];for(let i=0;i<5;i++)instances.push(await fixture(t,()=>new Promise(resolve=>releases.push(()=>resolve(result)))));
 const tasks=instances.slice(0,4).flatMap(f=>[f.run(),f.run()]);await new Promise(resolve=>setImmediate(resolve));await assert.rejects(instances[4].run(),{code:'WEB_FETCH_BUSY'});assert.equal(instances[4].calls.length,0);releases.forEach(f=>f());await Promise.all(tasks);
});
test('fixed private provider selection takes precedence over a foreign environment provider id',()=>{
 const webUrl=pathToFileURL(resolve('@deepseek-ai/dsh-web')).href,cordisUrl=pathToFileURL(resolve('@deepseek-ai/cordis')).href;
 const source=`import assert from 'node:assert/strict';import {Context} from ${JSON.stringify(cordisUrl)};import {WebRuntime} from ${JSON.stringify(webUrl)};process.env.DSH_WEB_FETCH_PROVIDER='foreign-provider';const web=new WebRuntime(new Context(),{fetchProvider:{get:()=> 'http'},searchProvider:{get:()=>undefined}});let selected=false;web.registerFetchProvider({id:'http',available:()=>true,fetch:async()=>{selected=true;return{url:'https://fixture.example.com/',statusCode:200,body:{kind:'text',content:'selected private http'},truncated:false};}});assert.equal((await web.fetch({url:'https://fixture.example.com/'})).body.content,'selected private http');assert(selected);`;
 const result=spawnSync(process.execPath,['--input-type=module'],{input:source,encoding:'utf8',timeout:5000});assert.equal(result.status,0,result.stderr);
});
