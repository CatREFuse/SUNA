import assert from 'node:assert/strict';
import {lstat,mkdir,mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import {createLocalDevelopmentRunner} from '../plugins/codex-run/local-development-backends.mjs';
import {createScopedModelProvider} from '../plugins/codex-run/scoped-model-provider.mjs';
import {openAgyProjectTools} from '../plugins/codex-run/agy-development.mjs';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
const agy=process.env.SUNA_AGY_TEST_BINARY;
const model='gemini-2.5-flash';
for(const backend of ['agy','agy-acp'])test(backend+' real executable uses isolated Gemini and project MCP', {skip:!agy}, async t=>{
 const folder=await mkdtemp('/private/tmp/suna-agy-backend-');
 const project=path.join(folder,'project'),outside=path.join(folder,'outside.txt');
 t.after(()=>rm(folder,{recursive:true,force:true}));
 await mkdir(project);
 await writeFile(outside,'OUTSIDE_SENTINEL');
 await writeFile(path.join(project,'seed.txt'),'SEED');
 await writeFile(path.join(project,'package.json'),JSON.stringify({scripts:{test:'node --test test.cjs',build:"node -e \"require('node:fs').writeFileSync('built.txt','REAL_BUILD')\""}}));
 await writeFile(path.join(project,'test.cjs'),"require('node:test')('test actual project',()=>require('node:assert/strict').equal(require('node:fs').readFileSync('proof.txt','utf8'),'final'));");
 for(const args of [['init','-b','qa'],['add','.'],['-c','user.name=Fixture','-c','user.email=fixture@invalid.test','commit','-m','Initial QA']])execFileSync('/usr/bin/git',args,{cwd:project});
 const info=await lstat(project,{bigint:true});
 const providerKey='synthetic-provider-secret';
 const registry={resolve:async()=>({provider:{kind:'api-key',api:'google-generative-ai',apiKey:providerKey,baseURL:'https://model.invalid/v1beta'},selection:{modelId:model}})};
 let invoked=false,modelReceivedExit=false,failure;
 const openModelSession=createScopedModelProvider({registry,fetchImpl:async(url,options)=>{
  try {
   assert.equal(url.href,`https://model.invalid/v1beta/models/${model}:streamGenerateContent?alt=sse`);
   assert.equal(options.headers['x-goog-api-key'],providerKey);
   const body=JSON.parse(options.body);
   const tools=body.tools?.flatMap(declaration=>declaration.functionDeclarations??[])??[];
   assert.ok(tools.every(({name})=>name==='mcp_suna_workspace_bash'));
   let part;
   if(!invoked){
    const tool=tools.find(({name})=>name.includes('suna_workspace')&&name.endsWith('bash'));
    if(!tool){part={text:'SUNA synthetic project'};}else {
      invoked=true;
      const command=`set -e; test "$(pwd)" = ${JSON.stringify(project)}; test "$(cat seed.txt)" = SEED; ! cat ${JSON.stringify(outside)}; printf first > proof.txt; sed -i '' s/first/final/ proof.txt; node --version; npm --version; git status --short; git log -1 --format=%s; npm test; npm run build; printf SUNA_VERIFIED`;
      part={functionCall:{name:tool.name,args:{command,toolSummary:'Verify the synthetic project'}}};
    }
   }else{
    const receipt=JSON.stringify(body.contents.filter(turn=>turn.parts.some(item=>item.functionResponse)));
    assert.match(receipt,/SUNA_VERIFIED/);assert.match(receipt,/pass 1/);assert.match(receipt,/Initial QA/);
    assert.doesNotMatch(receipt,/OUTSIDE_SENTINEL/);
    modelReceivedExit=true;part={text:'Actual project proof received.'};
   }
   const result={candidates:[{index:0,content:{role:'model',parts:[part]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:20,candidatesTokenCount:10,totalTokenCount:30},modelVersion:model};
   return new Response('data: '+JSON.stringify(result)+'\n\n',{headers:{'content-type':'text/event-stream'}});
  }catch(error){failure=error;throw error;}
 }});
 const signal=AbortSignal.timeout(35000);
 const options={backend,prompt:'Use project MCP Bash for this authorized synthetic project and check its result.',projectRoot:project,
  projectIdentity:{device:String(info.dev),inode:String(info.ino)},taskId:'isolated-'+backend,revision:1,signal,assertCurrent:()=>true};
 const diagnostic=d=>{if(process.env.SUNA_AGY_TEST_TRACE==='1')console.error('AGY process',d.backend,d.exitCode,d.signal??'');};
 const coverage=createLocalDevelopmentRunner({jobRoot:folder,executables:{[backend]:agy}});
 await assert.rejects(coverage(options),{code:'AGY_AUTH_REQUIRED'});
 const unconfigured=createLocalDevelopmentRunner({jobRoot:folder,executables:{[backend]:agy},
  openModelSession:createScopedModelProvider({registry:{resolve:async()=>{throw Object.assign(new Error('private text'),{code:'MODEL_NOT_CONFIGURED'});}}})});
 await assert.rejects(unconfigured(options),{code:'AGY_AUTH_REQUIRED'});
 const run=createLocalDevelopmentRunner({jobRoot:folder,executables:{[backend]:agy},openModelSession,onDiagnostic:diagnostic});
 const receipt=await run(options).catch(error=>{throw failure??error;});
 assert.ifError(failure);
 assert.equal(receipt.status,'completed',JSON.stringify(receipt));
 assert.deepEqual(receipt.commandExitCodes,[0]);
 assert.equal(receipt.processExitCode,0);
 assert.equal(modelReceivedExit,true);
 assert.equal(await readFile(path.join(project,'proof.txt'),'utf8'),'final');
 assert.equal(await readFile(path.join(project,'built.txt'),'utf8'),'REAL_BUILD');
 assert.equal(await readFile(outside,'utf8'),'OUTSIDE_SENTINEL');
});


test('effective AGY project revocation denies a command and preserves actual nonzero exits', {skip:!agy}, async t=>{
  const project=await mkdtemp('/private/tmp/suna-agy-revocation-');
  const cancel=new AbortController();
  let allowed=true;
  const workspace=await openAgyProjectTools({project,signal:cancel.signal,assertCurrent:()=>allowed,developmentNetwork:false});
  t.after(async()=>{cancel.abort();await workspace.close();await rm(project,{recursive:true,force:true});});
  const request=command=>fetch(workspace.url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'bash',arguments:{command}},
  })});
  const first=await (await request('exit 17')).json();
  assert.equal(first.result.isError,true);
  assert.equal(JSON.parse(first.result.content[0].text).exitCode,17);
  assert.deepEqual(workspace.exitCodes,[17]);
  allowed=false;
  const denied=await request('printf wrong > no-marker.txt');
  assert.equal(denied.status,403);
  assert.deepEqual(workspace.exitCodes,[17]);
  await assert.rejects(readFile(path.join(project,'no-marker.txt')),{code:'ENOENT'});
  cancel.abort();await workspace.close();
  await assert.rejects(request('printf wrong'),TypeError);
});

test('the AGY provider relay pins the selected Gemini model and denies hosted tools and resource references', {skip:!agy}, async t=>{
  const cancel=new AbortController(),observed=[];
  const registry={resolve:async()=>({provider:{kind:'api-key',api:'google-generative-ai',apiKey:'test-server-only'},selection:{modelId:model}})};
  const open=createScopedModelProvider({registry,fetchImpl:async(url,options)=>{
    observed.push({url:String(url),apiKey:options.headers['x-goog-api-key'],body:JSON.parse(options.body)});
    return new Response('{}',{headers:{'content-type':'application/json'}});
  }});
  const session=await open({backend:'agy-acp',signal:cancel.signal,assertCurrent:()=>true});
  t.after(async()=>{cancel.abort();await session.close();});
  const target=session.origin+'/v1beta/models/gemini-internal:generateContent';
  const request=(extra,key=session.apiKey,url=target)=>fetch(url,{method:'POST',headers:{'content-type':'application/json','x-goog-api-key':key},
    body:JSON.stringify({contents:[{role:'user',parts:[{text:'Only the fixture.'}]}],...extra})});
  assert.equal((await request({},'wrong-task-token')).status,403);
  assert.equal((await request({},session.apiKey,session.origin+'/v1beta/files')).status,403);
  assert.equal((await request({tools:[{googleSearch:{}}]})).status,400);
  assert.equal((await request({cachedContent:'cachedContents/private'})).status,400);
  assert.equal((await request({contents:[{parts:[{fileData:{fileUri:'https://example.invalid/unchecked'}}]}]})).status,400);
  assert.equal((await request({tools:[{functionDeclarations:[{name:'mcp_suna_workspace_bash'},{name:'run_command'}]}]})).status,200);
  assert.equal(observed.length,1);
  assert.equal(observed[0].url,`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`);
  assert.equal(observed[0].apiKey,'test-server-only');
  assert.deepEqual(observed[0].body.tools,[{functionDeclarations:[{name:'mcp_suna_workspace_bash'}]}]);
});


test('AGY model selection reuses standalone Gemini beside OpenAI without changing conversation assignments', {skip:!agy}, async t=>{
  const dataDir=await mkdtemp('/private/tmp/suna-agy-providers-');
  const cancel=new AbortController();
  t.after(async()=>{cancel.abort();await rm(dataDir,{recursive:true,force:true});});
  const registry=createProviderRegistry({dataDir});
  await registry.saveProvider({id:'fixture-openai',name:'Fixture OpenAI',api:'openai-responses',baseURL:'https://model.invalid/v1',apiKey:'fixture-a',models:['gpt-fixture']});
  await registry.saveAssignments({conversation:{providerId:'fixture-openai',modelId:'gpt-fixture'}});
  const open=createScopedModelProvider({registry});
  const args={backend:'agy',signal:cancel.signal,assertCurrent:()=>true};
  await assert.rejects(open(args),{code:'AGY_AUTH_REQUIRED'});
  await registry.saveProvider({id:'fixture-google',name:'Fixture Gemini',api:'google-generative-ai',apiKey:'fixture-b',models:[{id:'gemini-qa-one',name:'QA One'}]});
  const single=await open(args);
  assert.equal(single.model,'gemini-qa-one');await single.close();
  await registry.saveProvider({id:'fixture-gemini-other',name:'Other Gemini',api:'google-generative-ai',apiKey:'fixture-c',models:['gemini-qa-two']});
  await assert.rejects(open(args),{code:'AGY_MODEL_SELECTION_REQUIRED'});
  const explicit=await open({...args,modelSelection:{provider:'Fixture Gemini',model:'QA One'}});
  assert.equal(explicit.model,'gemini-qa-one');await explicit.close();
  assert.equal((await registry.resolve('conversation')).provider.id,'fixture-openai');
  await registry.saveAssignments({conversation:{providerId:'fixture-gemini-other',modelId:'gemini-qa-two'}});
  const selected=await open(args);
  assert.equal(selected.model,'gemini-qa-two');await selected.close();
});
