import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

test('failed health check preserves the existing managed DSH process and generation', async t => {
  const projectRoot = process.cwd();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-health-guard-'));
  const runtime = createDshRuntime({projectRoot, dataDir, runtimeDir:process.env.SUNA_TEST_RUNTIME_DIR});
  t.after(async () => {
    await runtime.close();
    await rm(dataDir, {recursive:true, force:true});
  });
  const before = await runtime.start();
  assert.ok(before.ok && before.pid > 0 && before.a2aRuntimeId);
  const originalFetch = globalThis.fetch;
  const fault = t.mock.method(globalThis, 'fetch', (input, init) => {
    if (new URL(input).pathname === '/health') throw new Error('fixture health unavailable');
    return originalFetch(input, init);
  });
  try {
    await assert.rejects(runtime.start(), /process is still running/);
  } finally {
    fault.mock.restore();
  }
  const after = await runtime.health();
  assert.equal(after.ok, true);
  assert.equal(after.pid, before.pid);
  assert.equal(after.a2aRuntimeId, before.a2aRuntimeId);
  assert.equal((await runtime.start()).pid, before.pid);
});

test('failed end RPC is diagnosed, host reclaims lease and Book completes a delivered reply', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-cleanup-delivery-'));
  const model = 'fixture';
  const events = [];
  const ephemeralFetch = async (_url, options) => {
    const main = JSON.parse(options.body).tools?.some(tool => tool.function.name === 'send_message');
    const delta = main ? {role:'assistant', tool_calls:[{index:0, id:'final', type:'function',
      function:{name:'send_message', arguments:JSON.stringify({content:'<dialog>fixture</dialog>',terminate:true})}}]} : {role:'assistant',content:'title'};
    const frame = (delta,finish_reason) => 'data: ' + JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model,choices:[{index:0,delta,finish_reason}]}) + '\n\n';
    return new Response(frame(delta,null)+frame({},main?'tool_calls':'stop')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  };
  const registry=createProviderRegistry({dataDir:path.join(dataDir,'registry')});
  await registry.saveProvider({id:'fixture',name:'Fixture',kind:'api-key',api:'openai-completions',baseURL:'http://127.0.0.1:1/v1',
    apiKey:'fixture',models:[{id:model,contextWindow:256000,maxTokens:4096}]});
  await registry.saveAssignments({conversation:{providerId:'fixture',modelId:model,reasoningEffort:''}});
  const runtime = createDshRuntime({projectRoot:process.cwd(),dataDir:path.join(dataDir,'runtime'),runtimeDir:process.env.SUNA_TEST_RUNTIME_DIR,ephemeralFetch,registry});
  let book;
  t.after(async () => {
    await book?.close();
    await runtime.close();
    await rm(dataDir,{recursive:true,force:true});
  });
  const emit = http.Server.prototype.emit;
  let verifyLease;
  t.mock.method(http.Server.prototype,'emit',function(event,...args){
    const [req,res]=args;
    if(event==='request'&&req.url==='/control/end'){
      const port=this.address().port;
      const headers={authorization:req.headers.authorization,'content-type':'application/json'};
      const chunks=[];
      req.on('data',chunk=>chunks.push(chunk));
      req.on('end',()=>{
        const body=Buffer.concat(chunks);
        verifyLease=()=>fetch('http://127.0.0.1:'+port+'/control/budget',{method:'POST',headers,body});
        res.writeHead(503);res.end('private fixture response');
      });
      return true;
    }
    return emit.call(this,event,...args);
  });
  book=createBookService({dataDir:path.join(dataDir,'book'),runtime:{...runtime,run:request=>runtime.run({...request,onEvent:event=>{
    events.push(event);request.onEvent?.(event);
  }})}});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false}});
  const {runs:[run]}=await book.sendMessage({conversationId:'welcome',text:'fixture question'});
  assert.equal(run.status,'completed',JSON.stringify({code:run.code,error:run.error}));
  assert.deepEqual(run.cleanupWarning,{code:'EPHEMERAL_CLEANUP_FAILED',leaseReleased:true});
  assert.equal(book.snapshot().messages.filter(message=>message.role==='assistant'&&message.status==='delivered').length,1);
  const diagnostic=events.find(event=>event.type==='cleanup-failed');
  assert.deepEqual(diagnostic,{sequence:diagnostic.sequence,type:'cleanup-failed',operation:'end',reason:'http',status:503});
  assert.ok(!JSON.stringify(events).includes('private fixture response'));
  const response=await verifyLease();
  assert.equal(response.status,410);
  await response.body.cancel();
});
