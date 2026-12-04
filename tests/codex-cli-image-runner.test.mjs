import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createHash} from 'node:crypto';
import {PassThrough,Writable} from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {openCodexImageRpc} from '../src/client/codex-cli-image-rpc.mjs';
import {createCodexCliImageRunner} from '../src/client/codex-cli-image-runner.mjs';
import {codexImageFailureCode} from '../src/client/codex-cli-image-errors.mjs';

test('known image parameter errors become static codes without private upstream content',()=>{
 assert.equal(codexImageFailureCode({message:"PRIVATE /secret Complexity 'medium' is not supported for this image model. token=PRIVATE"}),'IMAGE_CLI_PARAMETER_UNSUPPORTED');
 for(const value of [null,{},'complexity', {message:"private upstream error"},{message:"Complexity 'medium' is supported"},{type:'unknown',secret:'PRIVATE'}])assert.equal(codexImageFailureCode(value),'IMAGE_CLI_GENERATION_FAILED');
 assert.equal(codexImageFailureCode({message:'PRIVATE'},'IMAGE_CLI_REQUEST_FAILED'),'IMAGE_CLI_REQUEST_FAILED');
});

// No executable or OS signal is used. The child streams and process-group
// lifecycle are entirely local fakes, with a mock that rejects every real PID.
const NO_REPLY=Symbol('no reply');let nextPid=800000;
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD5Ip3+AAAADElEQVQIHWP4z8AAAAMBAQBb2/lEAAAAAElFTkSuQmCC','base64');
const disabled=['shell_tool','multi_agent','multi_agent_v2','apps','plugins','remote_plugin','hooks','browser_use','browser_use_external','browser_use_full_cdp_access','in_app_browser','view_image','skill_mcp_dependency_install','skill_search'];
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done});return {promise,resolve};};
const nativeItem=(id='image-a')=>({type:'imageGeneration',status:'completed',id,result:png.toString('base64')});
const itemEvent=(method,item,turnId='turn-a')=>({method,params:{threadId:'thread-a',turnId,item}});
const turnEvent=(id='turn-a',status='completed')=>({method:'turn/completed',params:{threadId:'thread-a',turn:{id,status}}});
const protocol=JSON.parse(await fs.readFile(new URL('./fixtures/codex-image-schema-0.164.0.json',import.meta.url),'utf8'));
const mcpProtocol=JSON.parse(await fs.readFile(new URL('./fixtures/codex-image-mcp-schema-0.164.0.json',import.meta.url),'utf8'));
function fakeSpawner(t,{handle=()=>NO_REPLY,closeDelay=0,groupSticks=false}={}){
 const children=[],requests=[],pids=new Map(),timers=new Set();
 const schedule=(fn,delay=0)=>{const timer=setTimeout(()=>{timers.delete(timer);fn()},delay);timers.add(timer);return timer;};
 t.mock.method(process,'kill',(pid,signal='SIGTERM')=>{
  const child=pids.get(-pid);assert(child,'the fixture must never signal a real process');
  if(signal===0){if(child.closed&&!groupSticks)throw Object.assign(Error('fixture exited'),{code:'ESRCH'});return true;}
  child.signals.push(signal);child.stop(null,signal);return true;
 });
 const spawnProcess=(executable,args,options)=>{
  const child=new EventEmitter();Object.assign(child,{pid:++nextPid,index:children.length,executable,args,options,stdout:new PassThrough(),stderr:new PassThrough(),closed:false,signals:[],writes:[],frames:[]});
  let incoming='',stopping=false;
  child.stop=(code=0,signal=null)=>{if(stopping||child.closed)return;stopping=true;schedule(()=>{child.closed=true;child.stdout.end();child.stderr.end();child.emit('exit',code,signal);child.emit('close',code,signal)},closeDelay);};
  child.emitJson=value=>{if(!child.closed)child.stdout.write(JSON.stringify(value)+'\n')};
  child.reply=(id,result)=>child.emitJson({id,result});
  child.later=(fn,delay=0)=>schedule(()=>{if(!child.closed)fn()},delay);
  child.stdin=new Writable({write(chunk,_encoding,done){
   child.writes.push(Buffer.from(chunk));incoming+=chunk.toString('utf8');let index;
   while((index=incoming.indexOf('\n'))!==-1){const line=incoming.slice(0,index);incoming=incoming.slice(index+1);const message=JSON.parse(line);child.frames.push(message);requests.push({child,message});
    queueMicrotask(()=>Promise.resolve().then(()=>handle(message,child)).then(result=>{if(result!==NO_REPLY&&message.id!==undefined&&message.method)child.reply(message.id,result)}).catch(()=>{if(message.id!==undefined)child.emitJson({id:message.id,error:{code:-32000,message:'fixture handler failed'}})}));
   }done();
  }});
  child.stdin.on('finish',()=>child.stop());children.push(child);pids.set(child.pid,child);return child;
 };
 return {spawnProcess,children,requests};
}
async function rpcFixture(t,options={}){
 const fake=fakeSpawner(t,options),rpc=openCodexImageRpc({executable:'/fixture/codex',args:['app-server'],cwd:'/fixture',env:{},spawnProcess:fake.spawnProcess,...options.rpcOptions});
 t.after(()=>rpc.close());return {...fake,rpc,child:fake.children[0]};
}
async function runnerFixture(t,{onTurn,metadata={},closeDelay=0,groupSticks=false,timeoutMs=3000}={}){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'suna-cli-runner-fake-'))),jobRoot=path.join(root,'jobs'),diagnostics=[];
 const fake=fakeSpawner(t,{closeDelay,groupSticks,handle:async(message,child)=>{
  if(!message.method||message.id===undefined)return NO_REPLY;
  const p=message.params??{};
  if(message.method==='initialize')return {userAgent:'fixture'};
  if(message.method==='config/read'){const config=child.index===0?{mcp_servers:{'fixture-mcp':{enabled:true}},plugins:{'fixture-plugin':{enabled:true}}}:{mcp_servers:{'fixture-mcp':{enabled:false}},plugins:{'fixture-plugin':{enabled:false}}},next=typeof metadata.config==='function'?metadata.config(message,child,config):config;return next===NO_REPLY?NO_REPLY:{config:next};}
  if(message.method==='account/read'){assert.equal(p.refreshToken,false);return {account:{type:'chatgpt',chatgptPlanType:'pro'}};}
  if(message.method==='modelProvider/capabilities/read')return {imageGeneration:metadata.imageGeneration??true};
  if(message.method==='thread/start')return {thread:{id:'thread-a',ephemeral:true,environments:[{environmentId:'local',cwd:child.options.cwd,runtimeWorkspaceRoots:[child.options.cwd]}]},runtimeWorkspaceRoots:[child.options.cwd],model:'fixture-model',modelProvider:'openai',cwd:child.options.cwd,activePermissionProfile:{id:'suna_image_only',extends:null},sandbox:{type:'workspaceWrite',networkAccess:false,writableRoots:[child.options.cwd]},...(typeof metadata.thread==='function'?metadata.thread(child):metadata.thread)};
  if(message.method==='experimentalFeature/list')return {data:[...disabled.map(name=>({name,enabled:false})),{name:'image_generation',enabled:true}],...metadata.flags};
  if(message.method==='mcpServerStatus/list')return typeof metadata.mcp==='function'?metadata.mcp(message,child):{data:[{name:'fixture-mcp',tools:{},runtimeStatus:'disabled'}],...metadata.mcp};
  if(message.method==='turn/start'){
   if(onTurn)return onTurn(message,child);
   child.reply(message.id,{turn:{id:'turn-a'}});
   queueMicrotask(()=>{child.emitJson(itemEvent('item/started',{type:'imageGeneration',id:'image-a',status:'in_progress'}));child.emitJson(itemEvent('item/completed',nativeItem()));child.emitJson(turnEvent());});return NO_REPLY;
  }
  throw Error('unexpected fixture method');
 }});
 const runner=createCodexCliImageRunner({executable:'/fixture/codex',jobRoot,spawnProcess:fake.spawnProcess,timeoutMs,environment:{CODEX_HOME:path.join(root,'fake-codex-home'),PRIVATE_TOKEN:'must-not-inherit'},onDiagnostic:value=>diagnostics.push(value)});
 t.after(async()=>{try{await runner.close();}catch(error){if(!groupSticks||error.code!=='IMAGE_CLI_CLEANUP_UNCERTAIN')throw error;}finally{await fs.rm(root,{recursive:true,force:true});}});
 const scope={modelId:'fixture-model',assertCurrent:()=>true,deadline:Date.now()+3000};
 return {...fake,root,jobRoot,runner,scope,diagnostics};
}

// RPC wire format, bounded input and teardown.
test('RPC emits one JSON line per call and decodes a split UTF-8 response',async t=>{
 const f=await rpcFixture(t),pending=f.rpc.request('fixture/echo',{text:'line\n中文'}),call=f.child.frames[0];
 assert.equal(f.child.writes.length,1);assert.equal(f.child.writes[0].toString().split('\n').length,2);assert.equal(call.params.text,'line\n中文');
 const encoded=Buffer.from(JSON.stringify({id:call.id,result:{text:'中文'}})+'\n'),split=encoded.indexOf(Buffer.from('中'))+1;
 f.child.stdout.write(encoded.subarray(0,split));f.child.stdout.write(encoded.subarray(split));assert.deepEqual(await pending,{text:'中文'});
});
test('RPC correlates out-of-order responses and forwards notifications separately',async t=>{
 const f=await rpcFixture(t),seen=[];f.rpc.onNotification(value=>seen.push(value.method));const a=f.rpc.request('first',{}),b=f.rpc.request('second',{});
 f.child.reply(f.child.frames[1].id,'b');f.child.emitJson({method:'thread/started',params:{}});f.child.reply(f.child.frames[0].id,'a');assert.equal(await a,'a');assert.equal(await b,'b');assert.deepEqual(seen,['thread/started']);
});
test('RPC exposes a recognised parameter rejection only as a safe static code',async t=>{
 const f=await rpcFixture(t),pending=f.rpc.request('turn/start',{});f.child.emitJson({id:f.child.frames[0].id,error:{code:-32000,message:"Complexity 'medium' is not supported for this image model. PRIVATE /secret"}});await assert.rejects(pending,error=>error.code==='IMAGE_CLI_PARAMETER_UNSUPPORTED'&&!JSON.stringify(error).includes('PRIVATE'));
});
for(const method of ['item/tool/call','item/commandExecution/requestApproval','account/chatgptAuthTokens/refresh'])test('RPC refuses server requests without invoking native tools: '+method,async t=>{
 const f=await rpcFixture(t),pending=f.rpc.request('waiting',{});const outcome=pending.catch(error=>error);f.child.emitJson({id:'server-call',method,params:{secret:'PRIVATE'}});
 assert.equal((await outcome).code,'IMAGE_CLI_UNEXPECTED_TOOL');const refusal=f.child.frames.find(value=>value.id==='server-call');assert.equal(refusal.error.code,-32601);assert(!JSON.stringify(refusal).includes('PRIVATE'));await f.rpc.close();assert(f.child.closed);
});
for(const raw of ['null','[]','42','"text"','{broken'])test('RPC malformed or non-object JSON fails closed without an uncaught host exception: '+raw,async t=>{
 const f=await rpcFixture(t),outcome=f.rpc.request('waiting',{}).catch(error=>error);assert.doesNotThrow(()=>f.child.stdout.write(raw+'\n'));assert.equal((await outcome).code,'IMAGE_CLI_PROTOCOL_INVALID');
});
test('RPC bounds stdout and stderr and never returns their raw content',async t=>{
 const f=await rpcFixture(t,{rpcOptions:{maxBytes:64}}),outcome=f.rpc.request('waiting',{}).catch(error=>error);f.child.stdout.write('PRIVATE'.repeat(20));const error=await outcome;assert.equal(error.code,'IMAGE_RESPONSE_TOO_LARGE');assert(!error.message.includes('PRIVATE'));
});
test('RPC stderr flooding stops the owned fake process with a fixed safe error',async t=>{
 const f=await rpcFixture(t),outcome=f.rpc.request('waiting',{}).catch(error=>error);f.child.stderr.write(Buffer.alloc(256*1024+1,65));assert.equal((await outcome).code,'IMAGE_CLI_PROTOCOL_INVALID');
});
test('RPC close is idempotent and rejects pending requests after its own child exits',async t=>{
 const f=await rpcFixture(t),outcome=f.rpc.request('waiting',{}).catch(error=>error),first=f.rpc.close();assert.equal(f.rpc.close(),first);const status=await first;assert.equal((await outcome).code,'IMAGE_CLI_EXITED');assert.equal(status.processGroupGone,true);assert(f.child.closed);assert.deepEqual(f.child.signals,['SIGTERM']);
});
test('RPC parent abort stops the fake child and future requests retain the cancellation reason',async t=>{
 const controller=new AbortController(),f=await rpcFixture(t,{rpcOptions:{signal:controller.signal}}),outcome=f.rpc.request('waiting',{}).catch(error=>error);controller.abort();assert.equal((await outcome).code,'IMAGE_CANCELLED');await f.rpc.close();await assert.rejects(f.rpc.request('later',{}),{code:'IMAGE_CANCELLED'});assert(f.child.closed);
});
test('RPC spawn failures never expose the supplied exception text',()=>{
 assert.throws(()=>openCodexImageRpc({spawnProcess:()=>{throw Error('PRIVATE_PATH_AND_TOKEN')}}),error=>error.code==='IMAGE_CLI_UNAVAILABLE'&&!error.message.includes('PRIVATE'));
});

// Runner admission and native evidence; metadata alone must never produce an image.
test('runner availability performs metadata only, launches no turn and cleans both fake children',async t=>{
 const f=await runnerFixture(t);assert.deepEqual(await f.runner.available(f.scope),{available:true});assert.equal(f.children.length,2);assert.equal(f.requests.filter(({message})=>['thread/start','turn/start'].includes(message.method)).length,0);assert(f.children.every(child=>child.closed));assert.deepEqual(await fs.readdir(f.jobRoot),[]);
});
test('runner accepts exactly one same-turn native image and uses a fresh restricted child',async t=>{
 const f=await runnerFixture(t),result=await f.runner.generate({prompt:'draw a fixture circle',size:'1024x1024',quality:'low'},f.scope);
 assert(result.bytes.equals(png));assert.deepEqual(result.native,{threadId:'thread-a',itemId:'image-a'});assert.equal(f.children.length,2);assert.equal(f.requests.filter(({message})=>message.method==='turn/start').length,1);assert.equal(f.requests.filter(({message})=>message.method==='thread/start').length,1);assert(f.children.every(child=>child.closed));
 const active=f.children[1];assert(active.args.includes('default_permissions="suna_image_only"'));assert(active.args.some(value=>value.includes('permissions.suna_image_only=')&&value.includes('network={enabled=false}')));assert(active.args.some(value=>value.includes('mcp_servers=')&&value.includes('enabled=false')));assert(active.args.some(value=>value.includes('plugins=')&&value.includes('enabled=false')));assert.equal(active.options.shell,false);assert.equal(active.options.detached,true);assert.equal(Object.hasOwn(active.options.env,'PRIVATE_TOKEN'),false);assert.equal(active.options.cwd,result.jobDirectory);
});
test('both owned CLI processes disable plugin discovery without disabling native image generation',async t=>{
 const f=await runnerFixture(t);const output=await f.runner.generate({prompt:'fixture'},f.scope);assert(output.bytes.equals(png));
 for(const child of f.children){for(const feature of ['plugins','remote_plugin'])assert(child.args.some((value,index)=>value==='--disable'&&child.args[index+1]===feature));assert(child.args.some((value,index)=>value==='--enable'&&child.args[index+1]==='image_generation'));}
});
for(const feature of ['plugins','remote_plugin'])for(const state of ['enabled','omitted'])test(`plugin discovery ${feature} ${state} cannot pass the owned thread feature contract`,async t=>{
 const data=[...disabled.filter(name=>name!==feature).map(name=>({name,enabled:false})),{name:'image_generation',enabled:true},...(state==='enabled'?[{name:feature,enabled:true}]:[])];
 const f=await runnerFixture(t,{metadata:{flags:{data}}});await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_CONFIGURATION_UNSAFE'});assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,0);assert(f.children.every(child=>child.closed));assert.deepEqual(await fs.readdir(f.jobRoot),[]);
});

test('actual image request matches exported local app-server schema rather than Responses HTTP tools',async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{
  const p=message.params;assert(Object.keys(p).every(key=>protocol.turnFields.includes(key)));
  for(const input of p.input){const branch=protocol.userInput.oneOf.find(v=>v.properties.type.enum.includes(input.type));assert(branch);for(const key of branch.required)assert(Object.hasOwn(input,key));assert(Object.keys(input).every(key=>Object.hasOwn(branch.properties,key)));assert.equal(typeof input[input.type==='text'?'text':'path'],'string');}
  for(const forbidden of ['tools','tool_choice','complexity','quality'])assert.equal(Object.hasOwn(p,forbidden),false);
  const images=p.input.filter(v=>v.type==='localImage');assert.equal(images.length,1);assert(path.isAbsolute(images[0].path));
  const native={...nativeItem(),inputImages:[{path:images[0].path,sha256:createHash('sha256').update(png).digest('hex')}]};assert(protocol.imageItem.properties.inputImages);assert(protocol.imageItem.properties.savedPath);assert(protocol.imageItem.anyOf.some(v=>v.required.includes('fileId')));
  child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>{child.emitJson(itemEvent('item/completed',native));child.emitJson(turnEvent());});return NO_REPLY;
 }});const result=await f.runner.generate({prompt:'public fixture',referenceImages:[{bytes:Buffer.from(png),descriptor:{mime:'image/png',width:1,height:1}}]},f.scope);assert(result.bytes.equals(png));await result.cleanup();
});
test('failed native turn retains a safe parameter rejection without retry or publication',async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>child.emitJson({method:'turn/completed',params:{threadId:'thread-a',turn:{id:'turn-a',status:'failed',error:{message:"Complexity 'medium' is not supported for this image model. PRIVATE"}}}}));return NO_REPLY;}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_PARAMETER_UNSUPPORTED'});assert.equal(f.requests.filter(v=>v.message.method==='turn/start').length,1);assert.deepEqual(await fs.readdir(f.jobRoot),[]);assert(!JSON.stringify(f.diagnostics).includes('PRIVATE'));
});
test('native usage-limit failure overrides terminal success and never reads its image bytes',async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>{child.emitJson(itemEvent('item/completed',{...nativeItem(),status:'failed',failure:{type:'usageLimitExceeded',limitId:'PRIVATE',resetsAt:null}}));child.emitJson(turnEvent());});return NO_REPLY;}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_USAGE_LIMIT'});assert.equal(f.requests.filter(v=>v.message.method==='turn/start').length,1);assert.deepEqual(await fs.readdir(f.jobRoot),[]);assert(!JSON.stringify(f.diagnostics).includes('PRIVATE'));
});
for(const mode of ['image-capability','profile','foreign-write-root','feature','mcp-tools'])test('unsafe initialization metadata cannot authorize a turn: '+mode,async t=>{
 const metadata=mode==='image-capability'?{imageGeneration:false}:mode==='profile'?{thread:{activePermissionProfile:{id:'foreign'}}}:mode==='foreign-write-root'?{thread:{sandbox:{networkAccess:false,writableRoots:['/foreign']}}}:mode==='feature'?{flags:{data:[{name:'image_generation',enabled:true}]}}:{mcp:{data:[{name:'fixture-mcp',runtimeStatus:'connected',tools:{execute:{}}}]}};
 const f=await runnerFixture(t,{metadata});await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope));assert.equal(f.requests.filter(({message})=>message.method==='turn/start').length,0);assert(f.children.every(child=>child.closed));assert.deepEqual(await fs.readdir(f.jobRoot),[]);
});

test('exported native MCP response permits unknown runtime status while requiring a tool inventory',()=>{
 const status=mcpProtocol.definitions.McpServerStatus;assert(!status.required.includes('runtimeStatus'));assert(status.properties.runtimeStatus.anyOf.some(value=>value.type==='null'));assert(status.required.includes('tools'));assert(mcpProtocol.required.includes('data'));
 assert(mcpProtocol.definitions.McpServerConnectionStatus.enum.includes('connected'));assert(!mcpProtocol.definitions.McpServerConnectionStatus.enum.includes('ready'));
});

for(const source of ['server','plugin'])for(const state of ['null','omitted'])test(`disabled ${source} with legal ${state} MCP runtime state admits exactly one image turn`,async t=>{
 const row={name:source==='server'?'fixture-mcp':'plugin-owned-server',...(source==='plugin'?{pluginId:'fixture-plugin'}:{}),tools:{},resources:[],resourceTemplates:[],toolsError:null,...(state==='null'?{runtimeStatus:null}:{})};
 const f=await runnerFixture(t,{metadata:{mcp:{data:[row],nextCursor:null}}}),output=await f.runner.generate({prompt:'fixture'},f.scope);
 assert(output.bytes.equals(png));assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,1);
 assert.equal(f.requests.filter(x=>x.child.index===1&&x.message.method==='config/read').length,2,'disabled configuration rechecked before inference');
 assert.deepEqual(f.diagnostics.find(x=>x.phase==='mcp'&&x.status==='checked'),{phase:'mcp',status:'checked',pageCount:1,serverCount:1,unknownStateCount:1});
});

test('all MCP inventory pages are checked before a native image turn is admitted',async t=>{
 const f=await runnerFixture(t,{metadata:{mcp:message=>message.params.cursor===undefined?{data:[{name:'fixture-mcp',runtimeStatus:null,tools:{}}],nextCursor:'page-two'}:{data:[{name:'plugin-server',pluginId:'fixture-plugin',tools:{}}],nextCursor:null}}});
 const output=await f.runner.generate({prompt:'fixture'},f.scope);assert(output.bytes.equals(png));
 const requests=f.requests.filter(x=>x.message.method==='mcpServerStatus/list');assert.equal(requests.length,2);assert.equal(requests[1].message.params.cursor,'page-two');assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,1);
});

const unsafeMcpCases=[
 ['connected server',()=>({data:[{name:'fixture-mcp',runtimeStatus:'connected',tools:{}}]}),'mcp-state-active'],
 ['starting server',()=>({data:[{name:'fixture-mcp',runtimeStatus:'starting',tools:{}}]}),'mcp-state-active'],
 ['server requiring authentication',()=>({data:[{name:'fixture-mcp',runtimeStatus:'authenticationRequired',tools:{}}]}),'mcp-state-active'],
 ['unknown runtime state',()=>({data:[{name:'fixture-mcp',runtimeStatus:'future-state',tools:{}}]}),'mcp-state-active'],
 ['unknown source with null state',()=>({data:[{name:'PRIVATE_UNKNOWN',runtimeStatus:null,tools:{}}]}),'mcp-state-unproven'],
 ['unknown source with missing state',()=>({data:[{name:'PRIVATE_UNKNOWN',tools:{}}]}),'mcp-state-unproven'],
 ...['disabled','notStarted','failed','cancelled'].map(runtimeStatus=>['unknown source in '+runtimeStatus,()=>({data:[{name:'PRIVATE_UNKNOWN',runtimeStatus,tools:{}}]}),'mcp-state-unproven']),
 ...['disabled','notStarted','failed','cancelled'].map(runtimeStatus=>['known server collides with unknown plugin in '+runtimeStatus,()=>({data:[{name:'fixture-mcp',pluginId:'PRIVATE_PLUGIN',runtimeStatus,tools:{}}]}),'mcp-state-unproven']),
 ['disabled server name colliding with unknown plugin',()=>({data:[{name:'fixture-mcp',pluginId:'PRIVATE_PLUGIN',runtimeStatus:null,tools:{}}]}),'mcp-state-unproven'],
 ['nonempty tool catalog',()=>({data:[{name:'fixture-mcp',runtimeStatus:null,tools:{PRIVATE_TOOL:{}}}]}),'mcp-tools-present'],
 ['disabled state with nonempty tool catalog',()=>({data:[{name:'fixture-mcp',runtimeStatus:'disabled',tools:{PRIVATE_TOOL:{}}}]}),'mcp-tools-present'],
 ['missing data',()=>({}),'mcp-response-invalid'],
 ['non-array data',()=>({data:{}}),'mcp-response-invalid'],
 ['missing tools',()=>({data:[{name:'fixture-mcp',runtimeStatus:'disabled'}]}),'mcp-response-invalid'],
 ['null tools',()=>({data:[{name:'fixture-mcp',runtimeStatus:'disabled',tools:null}]}),'mcp-response-invalid'],
 ['array tools',()=>({data:[{name:'fixture-mcp',runtimeStatus:'disabled',tools:[]}]}),'mcp-response-invalid'],
 ['missing server identity',()=>({data:[{runtimeStatus:'disabled',tools:{}}]}),'mcp-response-invalid'],
 ['catalog error',()=>({data:[{name:'fixture-mcp',runtimeStatus:null,tools:{},toolsError:'PRIVATE_ERROR'}]}),'mcp-catalog-unavailable'],
 ['resource catalog',()=>({data:[{name:'fixture-mcp',runtimeStatus:null,tools:{},resources:[{uri:'PRIVATE_RESOURCE'}]}]}),'mcp-resources-present'],
 ['later page exposes a tool',message=>message.params.cursor?{data:[{name:'second',runtimeStatus:'disabled',tools:{PRIVATE_TOOL:{}}}]}:{data:[],nextCursor:'page-two'},'mcp-tools-present'],
 ['repeated pagination cursor',()=>({data:[],nextCursor:'repeated'}),'mcp-cursor-invalid'],
 ['invalid pagination cursor',()=>({data:[],nextCursor:12}),'mcp-cursor-invalid'],
 ['too many inventory pages',message=>({data:[],nextCursor:String(Number(message.params.cursor??0)+1)}),'mcp-page-limit'],
 ['replayed server identity',message=>({data:[{name:'fixture-mcp',runtimeStatus:'disabled',tools:{}}],nextCursor:message.params.cursor?null:'page-two'}),'mcp-server-duplicate'],
];
for(const [name,mcp,reason] of unsafeMcpCases)test(`unsafe MCP admission fails before inference and clears owned processes: ${name}`,async t=>{
 const f=await runnerFixture(t,{metadata:{mcp}});await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_CONFIGURATION_UNSAFE'});
 assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,0);assert(f.children.every(child=>child.closed));assert.deepEqual(await fs.readdir(f.jobRoot),[]);
 const diagnostic=f.diagnostics.find(x=>x.phase==='mcp'&&x.status==='failed');assert.equal(diagnostic.safetyReason,reason);assert(!JSON.stringify(f.diagnostics).includes('PRIVATE'));
});

test('oversized complete MCP inventory is rejected even when each source is explicitly disabled',async t=>{
 const entries=Array.from({length:1025},(_,index)=>['server-'+index,{enabled:false}]);
 const f=await runnerFixture(t,{metadata:{config:()=>({mcp_servers:Object.fromEntries(entries),plugins:{}}),mcp:{data:entries.map(([name])=>({name,tools:{},runtimeStatus:'disabled'}))}}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_CONFIGURATION_UNSAFE'});assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,0);assert.equal(f.diagnostics.find(x=>x.phase==='mcp'&&x.status==='failed').safetyReason,'mcp-server-limit');
});

for(const mutation of ['enabled-server','enabled-plugin','added-source','removed-source','invalid-config'])test(`configuration change after MCP inventory prevents a model turn: ${mutation}`,async t=>{
 let reads=0;const f=await runnerFixture(t,{metadata:{mcp:{data:[{name:'fixture-mcp',runtimeStatus:null,tools:{}}]},config:(_message,child,config)=>{
  if(child.index!==1||++reads!==2)return config;
  if(mutation==='enabled-server')config.mcp_servers['fixture-mcp'].enabled=true;
  if(mutation==='enabled-plugin')config.plugins['fixture-plugin'].enabled=true;
  if(mutation==='added-source')config.mcp_servers['new-server']={enabled:false};
  if(mutation==='removed-source')delete config.mcp_servers['fixture-mcp'];
  if(mutation==='invalid-config')return null;return config;
 }}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_CONFIGURATION_UNSAFE'});assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,0);assert(f.children.every(child=>child.closed));
});

const mcpStartup=(status='ready',threadId='thread-a')=>({method:'mcpServer/startupStatus/updated',params:{threadId,name:'PRIVATE_SOURCE',status,error:'PRIVATE_ERROR'}});
for(const state of ['starting','ready'])test(`MCP startup ${state} before thread/start resolves cannot escape the thread binding fence`,async t=>{
 const f=await runnerFixture(t,{metadata:{thread:child=>{child.emitJson(mcpStartup(state));return {};},mcp:{data:[{name:'fixture-mcp',tools:{},runtimeStatus:null}]}}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_CONFIGURATION_UNSAFE'});assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,0);assert(f.children.every(child=>child.closed));assert(!JSON.stringify(f.diagnostics).includes('PRIVATE'));
});

for(const threadId of [false,0,{},[],'','bad\nthread'])test(`invalid MCP notification thread identity is not treated as an external thread: ${JSON.stringify(threadId)}`,async t=>{
 const f=await runnerFixture(t,{metadata:{mcp:(message,child)=>{child.emitJson(mcpStartup('ready',threadId));return {data:[{name:'fixture-mcp',tools:{},runtimeStatus:'disabled'}]};}}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_CONFIGURATION_UNSAFE'});assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,0);assert(f.children.every(child=>child.closed));
});

for(const stage of ['pagination','config-reply'])for(const state of ['starting','ready'])test(`MCP becomes ${state} during ${stage}: no image turn is sent`,async t=>{
 let reads=0;const f=await runnerFixture(t,{metadata:{mcp:(message,child)=>{
  if(stage!=='pagination')return {data:[{name:'fixture-mcp',tools:{},runtimeStatus:'disabled'}]};
  child.reply(message.id,{data:[{name:'fixture-mcp',tools:{},runtimeStatus:'disabled'}],nextCursor:'page-two'});child.emitJson(mcpStartup(state));return NO_REPLY;
 },config:(message,child,config)=>{
  if(child.index!==1||++reads!==2||stage!=='config-reply')return config;
  child.reply(message.id,{config});child.emitJson(mcpStartup(state));return NO_REPLY;
 }}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_CONFIGURATION_UNSAFE'});assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,0);assert(f.children.every(child=>child.closed));assert.deepEqual(await fs.readdir(f.jobRoot),[]);assert.equal(f.diagnostics.find(x=>x.status==='failed').safetyReason,'mcp-runtime-changed');assert(!JSON.stringify(f.diagnostics).includes('PRIVATE'));
});

test('MCP startup fence remains active through an in-flight native image turn and rejects late image output',async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>{child.emitJson(mcpStartup());child.emitJson(itemEvent('item/completed',nativeItem()));child.emitJson(turnEvent());});return NO_REPLY;}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_CONFIGURATION_UNSAFE'});assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,1);assert(f.children.every(child=>child.closed));assert.deepEqual(await fs.readdir(f.jobRoot),[]);assert(!f.diagnostics.some(x=>x.phase==='artifact'&&x.status==='completed'));
});

test('MCP startup events for another explicit thread do not revoke the owned image thread',async t=>{
 const f=await runnerFixture(t,{metadata:{mcp:(message,child)=>{child.emitJson(mcpStartup('ready','other-thread'));return {data:[{name:'fixture-mcp',tools:{},runtimeStatus:'disabled'}]};}}});const output=await f.runner.generate({prompt:'fixture'},f.scope);assert(output.bytes.equals(png));assert.equal(f.requests.filter(x=>x.message.method==='turn/start').length,1);
});
test('assistant success text and a completed turn cannot masquerade as a generated image',async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>{child.emitJson(itemEvent('item/completed',{type:'agentMessage',id:'agent',text:'PRIVATE: saved image at /private/claimed.png'}));child.emitJson(turnEvent());});return NO_REPLY;}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_OUTPUT_MISSING'});assert(!JSON.stringify(f.diagnostics).includes('PRIVATE'));assert.deepEqual(await fs.readdir(f.jobRoot),[]);
});
for(const type of ['commandExecution','mcpToolCall','dynamicToolCall','fileChange','webSearch'])test('runner denies unknown or side-effect native tool items: '+type,async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>child.emitJson(itemEvent('item/started',{type,id:'not-image'})));return NO_REPLY;}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_UNEXPECTED_TOOL'});assert.equal(f.requests.filter(({message})=>message.method==='turn/start').length,1);assert(f.children.every(child=>child.closed));
});
for(const events of [
 [itemEvent('item/started',{type:'imageGeneration',id:'image-a'}),itemEvent('item/started',{type:'imageGeneration',id:'image-b'})],
 [itemEvent('item/completed',nativeItem('image-a')),itemEvent('item/started',{type:'imageGeneration',id:'image-b'})],
 [itemEvent('item/completed',nativeItem('image-a')),itemEvent('item/started',{type:'imageGeneration',id:'image-a'})],
 [itemEvent('item/completed',nativeItem('image-a')),itemEvent('item/completed',nativeItem('image-a'))],
])test('runner image budget rejects replay or a second native generation: '+events.map(e=>e.method+e.params.item.id).join(','),async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>events.forEach(event=>child.emitJson(event)));return NO_REPLY;}});await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_BUDGET_EXHAUSTED'});
});
test('foreign completed turns cannot terminate the current native generation',async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>child.emitJson(turnEvent('foreign-turn')));child.later(()=>{child.emitJson(itemEvent('item/completed',nativeItem()));child.emitJson(turnEvent());},15);return NO_REPLY;}});
 const result=await f.runner.generate({prompt:'fixture'},f.scope);assert(result.bytes.equals(png));
});
test('notifications preceding turn/start response are bound after the actual turn id arrives',async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.emitJson(itemEvent('item/completed',nativeItem()));child.emitJson(turnEvent());child.reply(message.id,{turn:{id:'turn-a'}});return NO_REPLY;}});
 assert((await f.runner.generate({prompt:'fixture'},f.scope)).bytes.equals(png));
});
test('a missing turn id is rejected rather than accepting unbound image notifications',async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{}});queueMicrotask(()=>{child.emitJson(itemEvent('item/completed',nativeItem()));child.emitJson(turnEvent());});return NO_REPLY;}});await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope));assert.deepEqual(await fs.readdir(f.jobRoot),[]);
});
test('native image items without the actual turn identity cannot authorize an output',async t=>{
 const event=itemEvent('item/completed',nativeItem());delete event.params.turnId;
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>{child.emitJson(event);child.emitJson(turnEvent());});return NO_REPLY;}});await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope));
});
for(const mode of ['abort','stale'])test('runner '+mode+' stops pending generation and cleans its job without accepting late native output',async t=>{
 const entered=deferred(),controller=new AbortController();let current=true,activeChild;
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});activeChild=child;entered.resolve();return NO_REPLY;}});
 const pending=f.runner.generate({prompt:'fixture'},{...f.scope,signal:controller.signal,assertCurrent:()=>current}),outcome=pending.catch(error=>error);await entered.promise;
 if(mode==='abort')controller.abort();else current=false;assert.equal((await outcome).code,'IMAGE_CANCELLED');assert(activeChild.closed);assert(activeChild.signals.includes('SIGTERM'));assert.deepEqual(await fs.readdir(f.jobRoot),[]);
 activeChild.emitJson(itemEvent('item/completed',nativeItem()));assert(!f.diagnostics.some(value=>value.phase==='artifact'&&value.status==='completed'));
});
test('runner admits one turn, rejects concurrent jobs and close waits for owned child cleanup',async t=>{
 const entered=deferred();const f=await runnerFixture(t,{closeDelay:15,onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});entered.resolve();return NO_REPLY;}});
 const pending=f.runner.generate({prompt:'fixture'},f.scope),outcome=pending.catch(error=>error);await entered.promise;await assert.rejects(f.runner.generate({prompt:'second'},f.scope),{code:'IMAGE_BUSY'});await f.runner.close();assert.equal((await outcome).code,'IMAGE_CANCELLED');assert(f.children.every(child=>child.closed));assert.deepEqual(await fs.readdir(f.jobRoot),[]);await assert.rejects(f.runner.generate({prompt:'later'},f.scope),{code:'IMAGE_CLI_CLOSED'});assert.equal(f.requests.filter(({message})=>message.method==='turn/start').length,1);
});

for(const [name,event,code] of [
 ['second image after terminal turn',itemEvent('item/started',{type:'imageGeneration',id:'image-b'}),'IMAGE_CLI_BUDGET_EXHAUSTED'],
 ['unexpected tool after terminal turn',itemEvent('item/started',{type:'commandExecution',id:'command-b'}),'IMAGE_CLI_UNEXPECTED_TOOL'],
])test('terminal turn cannot hide a subsequent same-batch protocol fault: '+name,async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>{child.emitJson(itemEvent('item/completed',nativeItem()));child.emitJson(turnEvent());child.emitJson(event);});return NO_REPLY;}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code});assert.deepEqual(await fs.readdir(f.jobRoot),[]);
});


test('runner cannot claim success or start inference after its owned discovery process group remains alive',{timeout:7000},async t=>{
 const f=await runnerFixture(t,{groupSticks:true,timeoutMs:6000});
 await assert.rejects(f.runner.generate({prompt:'fixture'},{...f.scope,deadline:Date.now()+6000}),error=>/^IMAGE_CLI_/.test(error.code??''));
 assert.equal(f.requests.filter(({message})=>message.method==='turn/start').length,0);
});

test('an explicit failed terminal event cannot be hidden by an earlier completed terminal',async t=>{
 const f=await runnerFixture(t,{onTurn:(message,child)=>{child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>{child.emitJson(itemEvent('item/completed',nativeItem()));child.emitJson(turnEvent());child.emitJson(turnEvent('turn-a','failed'));});return NO_REPLY;}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_GENERATION_FAILED'});assert.deepEqual(await fs.readdir(f.jobRoot),[]);
});


test('frozen reference is attached as localImage and accepted only through native path/hash evidence',async t=>{
 let frozenPath;
 const f=await runnerFixture(t,{onTurn:async(message,child)=>{
  assert.equal(message.params.input.length,2);
  assert.equal(message.params.input[0].type,'text');
  const image=message.params.input[1];assert.deepEqual(Object.keys(image).sort(),['path','type']);assert.equal(image.type,'localImage');
  frozenPath=image.path;assert(frozenPath.startsWith(child.options.cwd+path.sep+'inputs'+path.sep));assert.equal(await fs.realpath(frozenPath),frozenPath);
  const bytes=await fs.readFile(frozenPath);assert(bytes.equals(png));assert.equal((await fs.stat(frozenPath)).mode&0o777,0o400);
  assert(message.params.input[0].text.includes(JSON.stringify([frozenPath])));
  child.reply(message.id,{turn:{id:'turn-a'}});
  queueMicrotask(()=>{child.emitJson(itemEvent('item/completed',{...nativeItem(),inputImages:[{path:frozenPath,sha256:createHash('sha256').update(bytes).digest('hex')}]}));child.emitJson(turnEvent());});return NO_REPLY;
 }});
 const result=await f.runner.generate({prompt:'use the frozen fixture',referenceImages:[{bytes:Buffer.from(png),descriptor:{mime:'image/png',width:1,height:1}}]},f.scope);
 assert(result.bytes.equals(png));assert.deepEqual(result.native,{threadId:'thread-a',itemId:'image-a'});
 const thread=f.requests.find(({message})=>message.method==='thread/start').message.params;
 assert(thread.developerInstructions.includes('Use only the explicitly provided frozen reference images with the native image tool.'));assert(!thread.developerInstructions.includes('Use no reference images.'));
 assert(f.children.every(child=>child.closed));await result.cleanup();await assert.rejects(fs.stat(frozenPath),{code:'ENOENT'});
});

test('no-reference native generation keeps input text-only and explicitly forbids references',async t=>{
 const f=await runnerFixture(t),result=await f.runner.generate({prompt:'draw an original fixture'},f.scope);
 const turn=f.requests.find(({message})=>message.method==='turn/start').message.params;
 assert.equal(turn.input.length,1);assert.equal(turn.input[0].type,'text');assert(turn.input[0].text.includes('No reference images.'));
 const thread=f.requests.find(({message})=>message.method==='thread/start').message.params;
 assert(thread.developerInstructions.includes('Use no reference images.'));await result.cleanup();
});

for(const mode of ['missing','empty','remote','foreign-cwd','foreign-environment-root','foreign-runtime-root'])test('runner rejects unsafe returned native environment before a turn: '+mode,async t=>{
 const bad=child=>{
  const cwd=child.options.cwd,env={environmentId:'local',cwd,runtimeWorkspaceRoots:[cwd]};
  if(mode==='foreign-runtime-root')return {runtimeWorkspaceRoots:['/foreign']};
  if(mode==='remote')env.environmentId='remote';
  if(mode==='foreign-cwd')env.cwd='/foreign';
  if(mode==='foreign-environment-root')env.runtimeWorkspaceRoots=['/foreign'];
  return {thread:{id:'thread-a',ephemeral:true,...(mode==='missing'?{}:{environments:mode==='empty'?[]:[env]})}};
 };
 const f=await runnerFixture(t,{metadata:{thread:bad}});
 await assert.rejects(f.runner.generate({prompt:'fixture'},f.scope),{code:'IMAGE_CLI_CONFIGURATION_UNSAFE'});
 assert.equal(f.requests.filter(({message})=>message.method==='turn/start').length,0);assert(f.children.every(child=>child.closed));assert.deepEqual(await fs.readdir(f.jobRoot),[]);
});

test('thread inherits default native environment and turn binds only the validated own-job local environment',async t=>{
 const f=await runnerFixture(t),result=await f.runner.generate({prompt:'fixture'},f.scope);
 const thread=f.requests.find(({message})=>message.method==='thread/start').message.params;
 assert.equal(Object.hasOwn(thread,'environments'),false);
 const turn=f.requests.find(({message})=>message.method==='turn/start').message.params;
 assert.deepEqual(turn.environments,[{environmentId:'local',cwd:result.jobDirectory,runtimeWorkspaceRoots:[result.jobDirectory]}]);await result.cleanup();
});

test('native de-duplication retains explicit source-to-derived hash pairs without positional assumptions',async t=>{
 const derived=createHash('sha256').update(png).digest('hex'),sources=['a'.repeat(64),'b'.repeat(64)];const f=await runnerFixture(t,{onTurn:async(message,child)=>{const inputs=message.params.input.filter(v=>v.type==='localImage');assert.equal(inputs.length,1);child.reply(message.id,{turn:{id:'turn-a'}});queueMicrotask(()=>{child.emitJson(itemEvent('item/completed',{...nativeItem(),inputImages:[{path:inputs[0].path,sha256:derived}]}));child.emitJson(turnEvent());});return NO_REPLY;}});const output=await f.runner.generate({prompt:'fixture duplicate derivative',referenceImages:sources.map(sourceSha256=>({bytes:Buffer.from(png),sourceSha256,descriptor:{mime:'image/png',width:1,height:1}}))},f.scope);const receipt=f.diagnostics.find(v=>v.phase==='artifact'&&v.status==='completed');assert.deepEqual(receipt.referenceSha256s,[derived]);assert.deepEqual(receipt.referenceMappings,sources.map(sourceSha256=>({sourceSha256,referenceSha256:derived})));assert.equal(receipt.referenceImageCount,1);assert.equal('sourceReferenceSha256s' in receipt,false);await output.cleanup();
});
