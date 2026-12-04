import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {cp,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import test from 'node:test';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {createWorkspacePreviewService} from '../src/core/workspace-preview.mjs';

const runtimeDir=process.env.SUNA_TEST_SELECTED_RUNTIME;
test('official runtime starts exactly one static preview worker and configured denial never enters the host callback',{skip:!runtimeDir,timeout:40000},async t=>{
  const root=await mkdtemp('/private/tmp/suna-runtime-preview-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const pluginDir=path.join(root,'bridge'),dataDir=path.join(root,'runtime');
  await cp(new URL('../plugins/suna-dsh/',import.meta.url),pluginDir,{recursive:true});
  const entry=path.join(pluginDir,'index.mjs');
  await rename(entry,path.join(pluginDir,'production.mjs'));
  await writeFile(entry,`import * as bridge from './production.mjs';
export const name=bridge.name;export const inject=bridge.inject;
export async function apply(ctx, config){
  await bridge.apply(ctx,config);
  ctx.on('tools/pre-execute',(execution,next)=>execution.name==='preview_workspace'&&execution.arguments?.directory==='runtime-denies'
    ? {kind:'deny',reason:'synthetic runtime policy rejected this call'} : next(),{prepend:true});
}`);
  let requests=0,phase='permit',toolResult,errors=[];
  const provider=http.createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const payload=JSON.parse(Buffer.concat(chunks).toString());
      const preview=payload.tools?.some(x=>x.function.name==='preview_workspace');
      res.writeHead(200,{'content-type':'text/event-stream'});
      const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'preview-'+requests,object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
      if(!preview){frame({role:'assistant',content:'synthetic'});frame({},'stop');res.end('data: [DONE]\n\n');return;}
      const first=requests++===0;
      if(!first)toolResult=JSON.stringify(payload.messages.findLast(m=>m.role==='tool')?.content);
      const name=first?'preview_workspace':'send_message',args=first?{directory:phase==='permit'?'site':'runtime-denies'}:{content:'合成预览验收。',terminate:true};
      frame({role:'assistant',tool_calls:[{index:0,id:'preview-call-'+requests,type:'function',function:{name,arguments:JSON.stringify(args)}}]});frame({},'tool_calls');res.end('data: [DONE]\n\n');
    }catch(error){errors.push(error.code??error.name);res.end();}
  });
  await new Promise((resolve,reject)=>{provider.once('error',reject);provider.listen(0,'127.0.0.1',resolve);});
  t.after(()=>new Promise(resolve=>{provider.close(resolve);provider.closeAllConnections();}));
  const runtime=createDshRuntime({dataDir,runtimeDir,pluginDir});
  t.after(()=>runtime.close());
  await runtime.setModelConfig({provider:'fixture',model:'fixture',baseURL:'http://127.0.0.1:'+provider.address().port+'/v1',apiKey:'fixture-only'});
  const health=await runtime.start();
  assert(health.capabilities.includes('development-process-stream-v1'));
  const tools=await runtime.getNativeTools();
  await runtime.setNativeTools({targetId:tools.targetId,generation:tools.generation,catalogRevision:tools.catalogRevision,expectedVersion:tools.version,changes:[{id:'native:bash',enabled:true}]});
  const bookDir=path.join(root,'book'),file=path.join(bookDir,'workspaces/aiko/site/index.html');
  await mkdir(path.dirname(file),{recursive:true});
  await writeFile(file,'<!doctype html><h1>Synthetic runtime-owned preview</h1>');
  const preview=createWorkspacePreviewService(),launches=[],starts=[];
  t.after(()=>preview.close());
  const service={revoke:preview.revoke,async start(input){
    starts.push(input.directory);
    const {launch}=input;assert.equal(typeof launch,'function');
    const result=await preview.start({...input,launch:spec=>{launches.push(spec);return launch(spec);}});
    assert.equal((await fetch(result.url)).status,200);
    assert.equal(await(await fetch(result.url)).text(),await readFile(file,'utf8'));
    return result;
  }};
  const book=createBookService({dataDir:bookDir,runtime,toolServices:{workspacePreview:service},directInputTimers:{readReceiptMs:5,quietDelayMs:10}});
  t.after(()=>book.close());
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false}});
  await book.start();
  const first=await book.sendMessage({conversationId:'welcome',text:'请用工具预览测试目录。'});
  assert.equal(first.runs.at(-1).status,'completed',JSON.stringify({toolResult,errors,starts,launches:launches.length}));
  assert.match(toolResult,/previewId/);
  assert.deepEqual(starts,['site']);assert.equal(launches.length,1);
  requests=0;phase='denial';
  const second=await book.sendMessage({conversationId:'welcome',text:'请继续预览另一个目录。'});
  assert.equal(second.runs.at(-1).status,'completed',JSON.stringify({toolResult,errors,starts,launches:launches.length}));
  assert.match(toolResult,/synthetic runtime policy rejected this call/);
  assert.deepEqual(starts,['site']);assert.equal(launches.length,1);
  await book.close();await runtime.close();
});
