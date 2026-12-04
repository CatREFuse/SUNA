import assert from 'node:assert/strict';
import {copyFile,link,mkdir,mkdtemp,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {assertNoProjectHardLinks} from '../src/client/scoped-project-files.mjs';
import {createRoleDevelopmentProjects} from '../src/core/role-development-projects.mjs';
import {createScopedModelProvider} from '../plugins/codex-run/scoped-model-provider.mjs';

test('project settings identify physical directories per role and revoke stale bindings',async t=>{
  const base=await mkdtemp('/private/tmp/suna-project-grants-');
  t.after(()=>rm(base,{recursive:true,force:true}));
  const directory=path.join(base,'SUNA copy'),other=path.join(base,'Second project'),dataDir=path.join(directory,'.suna-dev');
  await Promise.all([mkdir(dataDir,{recursive:true}),mkdir(other)]);
  const store=new Map();
  const service=createRoleDevelopmentProjects({dataDir,character:id=>assert.ok(['a','b'].includes(id)),
    read:(_kind,id)=>store.get(id),put:(_kind,id,entry)=>store.set(id,{...entry,version:(store.get(id)?.version??0)+1})});
  assert.equal(service.configured('a'),false);
  const {projects}=await service.update('a',{expectedVersion:0,projects:[{label:'SUNA',directory},{label:'Sample',directory:other}]});
  assert.equal(projects.length,2);
  assert.deepEqual(projects[0],{id:projects[0].id,label:'SUNA',directory});
  const grant=await service.resolve('a',projects[0].id);
  assert.equal(service.current('a',grant),true);
  await assert.rejects(service.resolve('b',directory),{code:'TASK_PROJECT_DENIED'});
  await assert.rejects(service.update('a',{expectedVersion:0,projects:[]}),{code:'VERSION_CONFLICT'});
  await service.update('a',{expectedVersion:1,projects:[]});
  assert.equal(service.configured('a'),true);
  assert.equal(service.current('a',grant),false);
  await assert.rejects(service.resolve('a',projects[0].id),{code:'TASK_PROJECT_DENIED'});
  await service.update('a',{expectedVersion:2,projects:[{label:'SUNA again',directory},{label:'Sample',directory:other}]});
  assert.equal(service.current('a',grant),false);
  assert.equal(service.current('a',await service.resolve('a',projects[0].id)),true);
  await rename(other,other+' old');
  await mkdir(other);
  await assert.rejects(service.resolve('a',other),{code:'TASK_PROJECT_DENIED'});
});

test('scoped file scan rejects aliases of unauthorized host data',async t=>{
  const base=await mkdtemp('/private/tmp/suna-project-files-');
  t.after(()=>rm(base,{recursive:true,force:true}));
  const project=path.join(base,'project'),outside=path.join(base,'outside');
  await mkdir(project);
  await writeFile(outside,'synthetic');
  await writeFile(path.join(project,'regular.txt'),'ok');
  await assertNoProjectHardLinks(project,()=>{});
  await link(outside,path.join(project,'alias'));
  await assert.rejects(assertNoProjectHardLinks(project,()=>{}),{code:'DEVELOPMENT_PROJECT_HARDLINK'});
});

test('scoped DSH worker stages trusted code outside an authorized SUNA root', {
  skip:process.env.SAND_NATIVE_BACKEND_SMOKE!=='1'||process.platform!=='darwin',
},async t=>{
  const base=await mkdtemp('/private/tmp/suna-native-development-');
  t.after(()=>rm(base,{recursive:true,force:true}));
  const project=path.join(base,'SUNA checkout'),bridge=path.join(project,'.suna-dev','runtime','bridge');
  await mkdir(bridge,{recursive:true});
  for(const file of ['native-backends.mjs','system-metrics.mjs','native-process-identity.mjs'])
    await copyFile(new URL('../plugins/suna-dsh/'+file,import.meta.url),path.join(bridge,file));
  const helper=path.join(bridge,'native-backends.mjs');
  const {createNativeBackends}=await import(pathToFileURL(helper).href);
  await writeFile(helper,'throw Error("An edited helper must never execute")');
  await writeFile(path.join(bridge,'private.txt'),'not exposed');
  const native=await createNativeBackends({workspaceRoot:project,scopedDevelopment:true});
  try{
    const target=await native.fs.resolve('probe.txt');
    const created=await native.fs.writeText(target,'first',{kind:'createIfAbsent'});
    await native.fs.editText(target,{oldString:'first',newString:'final',replaceAll:false},{version:created.version});
    assert.equal(await native.fs.readText(target),'final');
    await writeFile(path.join(project,'proof.test.cjs'),"require('node:test')('isolated staged worker',()=>require('node:assert').strictEqual(require('node:fs').readFileSync('probe.txt','utf8'),'final'));");
    const {exitCode,stdout}=await (await native.shell.execute({command:
      'node --test --test-reporter=spec proof.test.cjs'})).result();
    assert.equal(exitCode,0);
    assert.match(stdout.text,/isolated staged worker/);
    assert.match(stdout.text,/pass 1/);
    await assert.rejects(native.fs.resolve('.suna-dev/runtime/bridge/private.txt'),{code:'FS_SANDBOX_DENIED'});
  }finally{await native.close();}
});

test('scoped DSH stages the current Node executable from a protected in-checkout runtime', {
  skip:process.env.SAND_NATIVE_BACKEND_SMOKE!=='1'||process.platform!=='darwin',
},async t=>{
  const base=await mkdtemp('/private/tmp/suna-node-development-');
  t.after(()=>rm(base,{recursive:true,force:true}));
  const project=path.join(base,'SUNA checkout'),runtime=path.join(project,'.suna-dev','runtime'),node=path.join(runtime,'node');
  await mkdir(runtime,{recursive:true});
  await copyFile(process.execPath,node);
  const helper=new URL('../plugins/suna-dsh/native-backends.mjs',import.meta.url).href;
  const command=`
    const {createNativeBackends}=await import(${JSON.stringify(helper)});
    const runtime=await createNativeBackends({workspaceRoot:process.cwd(),scopedDevelopment:true});
    try {
      const facts=await (await runtime.shell.execute({command:'node --version'})).result();
      if(facts.exitCode!==0)throw Error(facts.stderr.text);
      console.log(facts.stdout.text);
    }finally{await runtime.close();}
  `;
  const {stdout}=await promisify(execFile)(node,['--input-type=module','-e',command],{cwd:project,timeout:10000});
  assert.equal(stdout.trim(),process.version);
});

test('scoped model gateway pins endpoint and selected model without handing the provider key to adapters',async t=>{
  for(const [backend,api,endpoint] of [
    ['claude-code','anthropic-messages','messages'],
    ['dsh','anthropic-messages','messages'],
    ['opencode','openai-completions','chat/completions'],
    ['opencode','openai-responses','responses'],
  ])await t.test(backend+':'+api,async t=>{
    let calls=0,current=true;
    const open=createScopedModelProvider({
      registry:{resolve:async()=>({provider:{kind:'api-key',api,baseURL:'https://invalid.example/v1',apiKey:'upstream-fixture-only'},selection:{modelId:'scoped-model'}})},
      fetchImpl:async(url,options)=>{
        calls++;
        assert.equal(url.href,'https://invalid.example/v1/'+endpoint);
        assert.equal(JSON.parse(options.body).model,'scoped-model');
        assert.equal(options.headers['x-api-key']??options.headers.authorization,
          api==='anthropic-messages'?'upstream-fixture-only':'Bearer upstream-fixture-only');
        assert.equal(options.redirect,'error');
        return new Response('{"fixture":true}',{headers:{'content-type':'application/json'}});
      },
    });
    const signal=new AbortController().signal;
    const session=await open({backend,signal,assertCurrent:()=>current});
    t.after(session.close);
    assert.notEqual(session.apiKey,'upstream-fixture-only');
    const field=api==='openai-responses'?'input':'messages';
    const post=(segment,token,extra)=>fetch(session.origin+'/v1/'+segment,{method:'POST',headers:{authorization:'Bearer '+token},
      body:JSON.stringify({model:'wrong',[field]:[],...extra})});
    assert.equal((await post(endpoint,'wrong')).status,403);
    assert.equal((await post('not-allowed',session.apiKey)).status,403);
    for(const extra of [{tools:[{type:'mcp',server_url:'https://invalid.example'}]},
      {tools:[{type:'web_search'}]},{previous_response_id:'resp_old'},{[field]:[{type:'input_file',file_id:'fixture'}]}])
      assert.equal((await post(endpoint,session.apiKey,extra)).status,400);
    assert.deepEqual(await (await post(endpoint,session.apiKey)).json(),{fixture:true});
    assert.equal(calls,1);
    current=false;
    assert.equal((await post(endpoint,session.apiKey)).status,502);
    assert.equal(calls,1);
  });
});
