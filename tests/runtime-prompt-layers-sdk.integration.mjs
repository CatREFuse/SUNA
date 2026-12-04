// Explicit isolated SDK contract check. No DSH process, production store or real HTTP.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {realpath,readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';
import {wrapClientDeveloperPrompt} from '../src/core/runtime-prompt-layers.mjs';
import {syncClientPromptLayers,CLIENT_DEVELOPER_SOURCE} from '../plugins/suna-dsh/client-prompt-layers.mjs';
import {joinClientPromptLayers} from '../plugins/suna-dsh/client-prompt-xml.mjs';

const reportPath=path.resolve(process.argv[2]||'artifacts/client-prompt-layers-20261107/sdk-boundary.json');
const selection=JSON.parse(await readFile('.suna-dev/runtime/dsh-selected.json','utf8'));
const roots=[path.resolve('runtime/dsh'),path.resolve(selection.path)],results=[];
for(const root of [...new Set(roots)]){
  const cli=await realpath(path.join(root,'node_modules/@deepseek-ai/dsh/lib/bin.js'));
  const requireBase=createRequire(createRequire(cli).resolve('@deepseek-ai/dsh-base'));
  const {Session}=await import(pathToFileURL(requireBase.resolve('@deepseek-ai/dsh-session')).href);
  const {createDeveloperMessage,createUserMessage}=await import(pathToFileURL(requireBase.resolve('@deepseek-ai/dsh-llm')).href);
  const metadata=JSON.parse(await readFile(path.resolve(path.dirname(cli),'../package.json'),'utf8'));
  const session=Session.create('isolated-prompt-layers');
  const system='CLIENT_SYSTEM_FIXTURE',first='CLIENT_DEVELOPER_V1',second='CLIENT_DEVELOPER_V2 <tool> & literal';
  syncClientPromptLayers(session,{systemPrompt:'OLD_SYSTEM_WITH_RUNTIME_GUIDANCE',developerPrompt:wrapClientDeveloperPrompt(first),turn:1,step:1});
  session.append('developer/message',{turn:1,step:1,message:createDeveloperMessage({content:[{type:'text',text:'OTHER_PRODUCER_CONTENT'}],source:{kind:'other-producer'}})},{surfaceOp:'append'});
  session.append('user/message',createUserMessage({content:[{type:'text',text:'SYNTHETIC_USER'}],source:{kind:'user'}}),{surfaceOp:'append'});
  // Positional replacement preserves the durable archive without accumulating active instructions.
  syncClientPromptLayers(session,{systemPrompt:system,developerPrompt:wrapClientDeveloperPrompt(second),turn:2,step:1});
  const seq=session.seq;
  assert.equal(syncClientPromptLayers(session,{systemPrompt:system,developerPrompt:wrapClientDeveloperPrompt(second),turn:2,step:2}).changed,false);
  assert.equal(session.seq,seq);
  const messages=session.deriveMessages();
  assert.deepEqual(messages.map(message=>message.role),['system','developer','user']);
  assert.equal(messages[0].content[0].text,joinClientPromptLayers(system,wrapClientDeveloperPrompt(second)));
  assert.equal(messages[1].source.kind,'other-producer');
  const events=JSON.parse(JSON.stringify(session.snapshotEvents()));
  assert.equal(events.some(event=>JSON.stringify(event).includes(first)),true);
  const replay=Session.create('isolated-prompt-replay',events);
  assert.deepEqual(replay.deriveMessages(),messages);
  const dependencies=await resolveRuntimeModelDependencies(root);
  const {PiAiAdapter}=await import(pathToFileURL(dependencies.adapterPath).href);
  const protocol=await import(pathToFileURL(path.join(dependencies.piDist,'api/openai-completions.js')).href);
  const {InMemoryCredentialStore}=await import(pathToFileURL(path.join(dependencies.piDist,'auth/credential-store.js')).href);
  for(const compatible of [false,true]){
  const route='suna-fixture-layer',model='fixture-model';
  const piModel={id:model,name:model,provider:route,api:'openai-completions',baseUrl:'https://fixture.invalid/v1',input:['text'],reasoning:compatible,compat:{supportsDeveloperRole:compatible},cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32768,maxTokens:100};
  const profile={provider:route,piProvider:{id:route,name:route,baseUrl:piModel.baseUrl,auth:{apiKey:{name:route,resolve:async()=>({auth:{apiKey:'fixture-only'},source:route})}},getModels:()=>[piModel],stream:protocol.stream,streamSimple:protocol.streamSimple},modelErrors:new Map(),configuredMaxTokens:new Map(),streamIdleTimeoutMs:1000};
  const adapter=new PiAiAdapter({profiles:()=>new Map([[route,profile]]),resolveApiKey:async()=>'fixture-only',auth:{credentials:new InMemoryCredentialStore(),authContext:{env:async()=>undefined,fileExists:async()=>false}}});
  let wire;const originalFetch=globalThis.fetch;
  try{
    globalThis.fetch=async(url,options)=>{
      assert.equal(String(url),'https://fixture.invalid/v1/chat/completions');wire=JSON.parse(options.body);
      const frame=(delta,reason=null)=>'data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model,choices:[{index:0,delta,finish_reason:reason}]})+'\n\n';
      return new Response(frame({role:'assistant',content:'fixture'})+frame({},'stop')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    };
    const chunks=[];for await(const chunk of adapter.stream({provider:route,model,messages,tools:[],maxTokens:100}))chunks.push(chunk);
    assert.notEqual(chunks.find(chunk=>chunk.type==='finish')?.reason.kind,'error',JSON.stringify(chunks));
  }finally{globalThis.fetch=originalFetch;}
  assert(wire,'the real SDK adapter must reach the mocked protocol transport');
  const developerWire=wire.messages.find(message=>JSON.stringify(message.content).includes('CLIENT_DEVELOPER_V2'));
  const systemWire=wire.messages.find(message=>JSON.stringify(message.content).includes(system));
  assert(developerWire&&systemWire);
  assert.equal(developerWire.role,compatible?'developer':'system');
  assert.match(JSON.stringify(developerWire.content),/<dev-prompt>/);
  assert.match(JSON.stringify(developerWire.content),/<\/dev-prompt>/);
  assert.match(JSON.stringify(developerWire.content),/&lt;tool&gt; &amp; literal/);
  const result={runtimeDir:root,version:metadata.version,sessionRoles:messages.map(message=>message.role),clientInstructionsLoggedAs:'complete-system-with-xml',replacementAndReplayPassed:true,directAdapterCheckOnly:true,wireProtocol:'openai-completions',developerCompatible:compatible,wireSystemRole:systemWire.role,wireDeveloperRole:developerWire.role,xmlWrapper:true};
  results.push(result);console.log(JSON.stringify(result));
  }
  const controller=new AbortController();controller.abort();
  assert.throws(()=>syncClientPromptLayers(session,{systemPrompt:'must-not-land',developerPrompt:'no',turn:3,step:1,signal:controller.signal}));
  assert.equal(session.seq,seq);
  syncClientPromptLayers(session,{systemPrompt:system,developerPrompt:'',turn:3,step:1});
  assert.deepEqual(session.deriveMessages().filter(message=>message.role==='developer').map(message=>message.source.kind),['other-producer']);
}
await mkdir(path.dirname(reportPath),{recursive:true});
await writeFile(reportPath,JSON.stringify({checkedAt:new Date().toISOString(),results,realHttp:false,realProvider:false,productionWrites:0,dshSourceModified:false},null,2)+'\n');
