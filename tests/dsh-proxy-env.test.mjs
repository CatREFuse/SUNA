// Synthetic managed-child environment regression tests only. No real proxy values, DNS,
// listeners or requests. Official precedence is checked in disposable processes.
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const stage=path.resolve(import.meta.dirname,'..');
const target=stage+'/src/runtime/dsh-proxy-env.mjs';
const files=[target,stage+'/src/runtime/dsh-runtime.mjs',stage+'/plugins/suna-dsh/native-web-fetch.mjs',stage+'/plugins/suna-dsh/native-preset.mjs'];
const runtime=process.env.SUNA_TEST_RUNTIME_DIR||path.join(process.env.SUNA_NATIVE_TEST_PROJECT||stage,'runtime/dsh');
const cases=[],report={createdAt:new Date().toISOString(),passed:false,realPublicNetwork:false,realSystemDns:false,realProxyEnvironmentRead:false,productionTouched:false,cases};
let managedDshProxyEnvironment,keys,marker;
const hash=async file=>createHash('sha256').update(await readFile(file)).digest('hex');
const blocked=()=>({[marker]:'1'});
function checked(name,fn){test(name,{timeout:10000},async()=>{const row={name,passed:false};cases.push(row);try{await fn(row);row.passed=true;}catch(error){row.error={name:error.name,message:String(error.message).slice(0,600)};throw error;}});}
before(async()=>{
 const module=await import(pathToFileURL(target).href);({managedDshProxyEnvironment}=module);keys=module.MANAGED_DSH_PROXY_KEYS;marker=module.NATIVE_WEB_PROXY_UNAVAILABLE_ENV;
 report.sourceHashes=Object.fromEntries(await Promise.all(files.map(async file=>[path.relative(stage,file),await hash(file)])));
});
checked('the exact eight recognized proxy keys are frozen and no host marker can be configured',()=>{
 assert.deepEqual([...keys],['http_proxy','HTTP_PROXY','https_proxy','HTTPS_PROXY','all_proxy','ALL_PROXY','no_proxy','NO_PROXY']);assert(Object.isFrozen(keys));assert.equal(marker,'SUNA_NATIVE_WEB_PROXY_UNAVAILABLE');
});
checked('no configuration retains old behavior and unknown fields are never read or forwarded',()=>{
 const source={};for(const name of [marker,'NODE_OPTIONS','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE','AWS_SECRET_ACCESS_KEY','SUNA_MODEL_API_KEY'])Object.defineProperty(source,name,{get(){throw Error('unknown synthetic field must not be read');},enumerable:true});
 assert.deepEqual(managedDshProxyEnvironment(source),{});assert.deepEqual(managedDshProxyEnvironment({}),{});
});
checked('all safe lower/upper conflicts remain distinct for the official policy to resolve',()=>{
 const source={http_proxy:'http://lower-http.fixture.invalid:8080',HTTP_PROXY:'http://upper-http.fixture.invalid:8081',https_proxy:'https://lower-https.fixture.invalid:8443/',HTTPS_PROXY:'https://upper-https.fixture.invalid:8444',all_proxy:'http://lower-all.fixture.invalid:18080',ALL_PROXY:'https://upper-all.fixture.invalid:18443',no_proxy:'localhost,.fixture.invalid',NO_PROXY:'127.0.0.1,[::1]:8080'};
 assert.deepEqual(managedDshProxyEnvironment(source),source);
});
checked('safe HTTP/HTTPS authorities, IPv4, IPv6 and optional one root slash are admitted without normalization',()=>{
 for(const uri of ['http://proxy.fixture.invalid','https://proxy.fixture.invalid:443/','HTTP://PROXY.FIXTURE.INVALID:80','http://127.0.0.1:8080','https://[::1]:8443/'])assert.deepEqual(managedDshProxyEnvironment({HTTPS_PROXY:uri}),{HTTPS_PROXY:uri});
});
checked('plain blank values are omitted without manufacturing an unavailable marker',()=>{
 for(const value of ['', ' ', '   '])assert.deepEqual(managedDshProxyEnvironment(Object.fromEntries(keys.map(key=>[key,value]))),{});
});
checked('URI whitespace, controls and Unicode formatting controls cannot survive trimming',()=>{
 for(const value of [' http://proxy.fixture.invalid','http://proxy.fixture.invalid ','\u00a0http://proxy.fixture.invalid\u00a0','http://pro xy.fixture.invalid','http://proxy.fixture.invalid\t','\n','\u0000','http://proxy.fixture.invalid\u0085','http://proxy.fixture.invalid\u200b','http://proxy.fixture.invalid\ufeff'])assert.deepEqual(managedDshProxyEnvironment({HTTP_PROXY:value}),blocked());
});
checked('userinfo, empty-userinfo and percent-encoded credential tricks reject the entire envelope',()=>{
 for(const value of ['http://synthetic-user:synthetic-password@proxy.fixture.invalid','http://@proxy.fixture.invalid','http://user@proxy.fixture.invalid','http://%75ser:%70ass@proxy.fixture.invalid','https://proxy.fixture.invalid@other.fixture.invalid'])assert.deepEqual(managedDshProxyEnvironment({HTTP_PROXY:'http://safe.fixture.invalid',ALL_PROXY:value}),blocked());
});
checked('unsupported schemes, malformed authority and invalid ports fail closed',()=>{
 for(const value of ['socks5://proxy.fixture.invalid:1080','ftp://proxy.fixture.invalid','file:///tmp/proxy','proxy.fixture.invalid:8080','http:proxy.fixture.invalid','http:///proxy.fixture.invalid','http://','http://proxy.fixture.invalid:99999','http://proxy.fixture.invalid:word'])assert.deepEqual(managedDshProxyEnvironment({HTTPS_PROXY:value}),blocked());
});
checked('raw path/query/fragment/backslash and normalized dot paths are rejected',()=>{
 for(const value of ['http://proxy.fixture.invalid/path','http://proxy.fixture.invalid//','http://proxy.fixture.invalid/a/..','http://proxy.fixture.invalid/.','http://proxy.fixture.invalid/%2e','http://proxy.fixture.invalid/a/%2e%2e','http://proxy.fixture.invalid?key=synthetic-secret','http://proxy.fixture.invalid#fragment','http://proxy.fixture.invalid\\path','http:\\proxy.fixture.invalid'])assert.deepEqual(managedDshProxyEnvironment({HTTP_PROXY:value}),blocked());
});
checked('URI input accepts its 2048-character boundary and rejects 2049 characters',()=>{
 const limit='http://'+'a'.repeat(2048-7);assert.equal(limit.length,2048);assert.deepEqual(managedDshProxyEnvironment({HTTP_PROXY:limit}),{HTTP_PROXY:limit});assert.deepEqual(managedDshProxyEnvironment({HTTP_PROXY:limit+'a'}),blocked());
});
checked('NO_PROXY supports bounded ASCII hosts, globs, ports, IPv6 and CIDR strings',()=>{
 const value=' localhost, .example.com,*.fixture.invalid,127.0.0.1:8080,[::1],10.0.0.0/8,2001:db8::/32 ';
 assert.deepEqual(managedDshProxyEnvironment({NO_PROXY:value}),{NO_PROXY:value.trim()});
});
checked('NO_PROXY rejects raw non-ASCII even when Unicode whitespace would trim to ASCII',()=>{
 for(const value of ['caf\u00e9.example.com','\u00a0localhost\u00a0','\u3000localhost','localhost\u200b','localhost\ufeff','localhost\u0085'])assert.deepEqual(managedDshProxyEnvironment({NO_PROXY:value}),blocked());
});
checked('NO_PROXY raw length boundary is 4096 and surrounding whitespace cannot bypass it',()=>{
 assert.deepEqual(managedDshProxyEnvironment({NO_PROXY:'a'.repeat(4096)}),{NO_PROXY:'a'.repeat(4096)});
 assert.deepEqual(managedDshProxyEnvironment({NO_PROXY:'a'.repeat(4097)}),blocked());assert.deepEqual(managedDshProxyEnvironment({NO_PROXY:' '+('a'.repeat(4096))}),blocked());
});
checked('NO_PROXY permits at most 256 nonempty list entries',()=>{
 const valid=Array.from({length:256},(_,i)=>'p'+i).join(',');assert.deepEqual(managedDshProxyEnvironment({NO_PROXY:valid}),{NO_PROXY:valid});assert.deepEqual(managedDshProxyEnvironment({NO_PROXY:valid+',p256'}),blocked());
});
checked('NO_PROXY controls and non-list punctuation reject the whole environment',()=>{
 for(const value of ['localhost\n','localhost\t','localhost\0','localhost;proxy','user@proxy','localhost?secret','localhost#fragment','localhost\\other'])assert.deepEqual(managedDshProxyEnvironment({NO_PROXY:value}),blocked());
});
checked('all recognized keys reject null, non-string and throwing-getter values without leaking a value',()=>{
 for(const key of keys)for(const value of [null,true,0,{},[],Symbol('synthetic-secret'),()=>{}])assert.deepEqual(managedDshProxyEnvironment({[key]:value}),blocked());
 const source={HTTP_PROXY:'http://safe.fixture.invalid'};Object.defineProperty(source,'NO_PROXY',{get(){throw Error('SYNTHETIC_PRIVATE_SECRET');}});const output=managedDshProxyEnvironment(source);assert.deepEqual(output,blocked());assert(!JSON.stringify(output).includes('SYNTHETIC_PRIVATE_SECRET'));
});
checked('invalid top-level input shapes and revoked objects return only the safe marker, never throw',()=>{
 for(const source of [null,false,0,'synthetic-secret',[],()=>{}])assert.deepEqual(managedDshProxyEnvironment(source),blocked());
 const {proxy,revoke}=Proxy.revocable({},{});revoke();assert.deepEqual(managedDshProxyEnvironment(proxy),blocked());
});
checked('invalid shadowed upper-case proxy configuration cannot leak or fall back to a valid lower-case route',()=>{
 const source={http_proxy:'http://safe.fixture.invalid:8080',HTTP_PROXY:'http://user:SYNTHETIC_PRIVATE_SECRET@other.fixture.invalid',NO_PROXY:'localhost'};
 const result=managedDshProxyEnvironment(source);assert.deepEqual(result,blocked());assert(!JSON.stringify(result).includes('SECRET'));assert(!JSON.stringify(result).includes('fixture.invalid'));
});
checked('the source environment is unchanged, and mutating the result never mutates its source',()=>{
 const source=Object.freeze({HTTP_PROXY:'http://proxy.fixture.invalid:8080',NO_PROXY:' localhost ',[marker]:'1',UNRELATED:'synthetic-secret'});const before={...source};const result=managedDshProxyEnvironment(source);
 assert.deepEqual(source,before);assert.deepEqual(result,{HTTP_PROXY:source.HTTP_PROXY,NO_PROXY:'localhost'});result.HTTP_PROXY='http://changed.fixture.invalid';assert.deepEqual(source,before);
});
checked('official lower/upper, HTTPS and ALL fallback semantics are preserved in an isolated child',()=>{
 const routes=[
  {env:{http_proxy:'http://lower.fixture.invalid:8080',HTTP_PROXY:'http://upper.fixture.invalid:8080',HTTPS_PROXY:'https://https.fixture.invalid:8443'},http:'http://lower.fixture.invalid:8080',https:'https://https.fixture.invalid:8443'},
  {env:{http_proxy:' ',HTTP_PROXY:'http://upper.fixture.invalid:8080'},http:'http://upper.fixture.invalid:8080',https:'http://upper.fixture.invalid:8080'},
  {env:{ALL_PROXY:'http://all.fixture.invalid:8080'},http:'http://all.fixture.invalid:8080',https:'http://all.fixture.invalid:8080'},
  {env:{HTTPS_PROXY:'http://https.fixture.invalid:8080'},https:'http://https.fixture.invalid:8080'},
  {env:{http_proxy:'http://own.fixture.invalid:8080',ALL_PROXY:'http://all.fixture.invalid:8080'},http:'http://own.fixture.invalid:8080',https:'http://all.fixture.invalid:8080'},
  {env:{http_proxy:'http://lower.fixture.invalid:8080',HTTP_PROXY:'http://upper.fixture.invalid:8080',https_proxy:'http://lower-https.fixture.invalid:8080',HTTPS_PROXY:'http://upper-https.fixture.invalid:8080',no_proxy:'.bypass.fixture.invalid',NO_PROXY:'*'},http:'http://lower.fixture.invalid:8080',https:'http://lower-https.fixture.invalid:8080'},
  {env:{HTTP_PROXY:'http://proxy.fixture.invalid:8080',NO_PROXY:'*'}},
  {env:{}},
 ];
 const runtimeRequire=createRequire(realpathSync(path.join(runtime,'node_modules/@deepseek-ai/dsh/lib/bin.js')));
 const proxyModule=runtimeRequire.resolve('@deepseek-ai/dsh-http-proxy');
 const script=`import assert from 'node:assert/strict';import {managedDshProxyEnvironment} from ${JSON.stringify(pathToFileURL(target).href)};import {installProxyFromEnvironment,proxyRouteFor} from ${JSON.stringify(pathToFileURL(proxyModule).href)};const cases=${JSON.stringify(routes)};for(const item of cases){const safe=managedDshProxyEnvironment(item.env);const teardown=await installProxyFromEnvironment({get:key=>safe[key]===undefined?undefined:{value:safe[key]}},()=>{});try{assert.equal(proxyRouteFor(new URL('http://public.example.com/')).proxy,item.http);assert.equal(proxyRouteFor(new URL('https://public.example.com/')).proxy,item.https);assert.equal(proxyRouteFor(new URL('http://127.0.0.1/')).proxied,false);}finally{await teardown();}}console.log(JSON.stringify({passed:true,cases:cases.length,networkCalls:0}));`;
 const child=spawnSync(process.execPath,['--input-type=module'],{input:script,encoding:'utf8',timeout:5000,env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'}});assert.equal(child.status,0,child.stderr);assert.deepEqual(JSON.parse(child.stdout),{passed:true,cases:routes.length,networkCalls:0});
});
checked('unavailable marker stops web dependency loading early, preserves safe reason and leaves non-web boundaries intact',()=>{
 const script=`import assert from 'node:assert/strict';import {loadNativeWebDependencies} from ${JSON.stringify(pathToFileURL(stage+'/plugins/suna-dsh/native-web-fetch.mjs').href)};import {nativeBackendUnavailableReason} from ${JSON.stringify(pathToFileURL(stage+'/plugins/suna-dsh/native-preset.mjs').href)};let resolverCalls=0;await assert.rejects(loadNativeWebDependencies(()=>{resolverCalls++;throw Error('do not load');}),error=>error.message==='Native public web proxy configuration is unavailable.'&&!error.message.includes('SYNTHETIC_PRIVATE_SECRET'));assert.equal(resolverCalls,0);assert.equal(nativeBackendUnavailableReason('web_fetch'),'native.web_fetch_backend_unavailable');assert.equal(nativeBackendUnavailableReason('web_search'),'native.network_backend_unavailable');assert.equal(nativeBackendUnavailableReason('bash'),undefined);assert.equal(nativeBackendUnavailableReason('read'),undefined);console.log(JSON.stringify({passed:true,resolverCalls}));`;
 const child=spawnSync(process.execPath,['--input-type=module'],{input:script,encoding:'utf8',timeout:5000,env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',[marker]:'1'}});assert.equal(child.status,0,child.stderr);assert.deepEqual(JSON.parse(child.stdout),{passed:true,resolverCalls:0});
});
after(async()=>{
 report.passed=cases.length===21&&cases.every(row=>row.passed);report.sourceHashesAfter=Object.fromEntries(await Promise.all(files.map(async file=>[path.relative(stage,file),await hash(file)])));report.sourceUnchangedDuringRun=JSON.stringify(report.sourceHashes)===JSON.stringify(report.sourceHashesAfter);
 if(process.env.SUNA_PROXY_ENV_REPORT)await writeFile(process.env.SUNA_PROXY_ENV_REPORT,JSON.stringify(report,null,2)+'\n');assert(report.sourceUnchangedDuringRun,'candidate changed during independent run');
});
