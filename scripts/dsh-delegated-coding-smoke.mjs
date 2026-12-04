// Real Client, managed DSH, nested Codex CLI and local file receipts. Both
// model endpoints are deterministic loopback fixtures; no live roles or QQ.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp,readFile,rm,writeFile,realpath} from 'node:fs/promises';
import {zstdDecompressSync,gunzipSync} from 'node:zlib';
import {execFileSync} from 'node:child_process';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createComposerAttachments} from '../src/core/composer-attachments.mjs';

const [runtimeDir,reportFile]=process.argv.slice(2);
assert(runtimeDir&&reportFile,'Supply a bundled DSH directory and a report destination');
const dir=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-coding-')));
const graph=[],errors=[],observed=[],rows=[];
let phase,role,steps,port,book,runtime,attachments,nested;
const code='export function neighbors(x,y,w,h){return [-1,0,1].flatMap(a=>[-1,0,1].map(b=>[x+a,y+b])).filter(([a,b])=>(a!==x||b!==y)&&a>=0&&b>=0&&a<w&&b<h)}';
const html='<!doctype html><meta charset=utf-8><title>Minefield</title><div id="board"></div><script type="module">import {neighbors} from "./board.mjs"; const mines=[3,8]; for(let i=0;i<16;i++){const b=document.createElement("button"); b.textContent="?"; b.onclick=()=>b.textContent=mines.includes(i)?"*":neighbors(i%4,i>>2,4,4).filter(([x,y])=>mines.includes(x+y*4)).length; board.append(b)}</script>';
const checks='import assert from "node:assert/strict"; import {neighbors} from "./board.mjs"; assert.equal(neighbors(0,0,4,4).length,3);assert.equal(neighbors(1,1,4,4).length,8); console.log("BOARD_VERIFIED")';
const builder='import {writeFileSync as write} from "node:fs";\n'+Object.entries({'index.html':html,'board.mjs':code,'test.mjs':checks}).map(([name,text])=>'write('+JSON.stringify(name)+','+JSON.stringify(text)+');').join('\n');
const q=s=>"'"+String(s).replaceAll("'","'\\''")+"'";
function codexCommand(){
 const args=['codex','exec','--ephemeral','--ignore-user-config','--ignore-rules','--skip-git-repo-check','-s','read-only','-c','model_provider="suna_fixture"','-c','model_providers.suna_fixture.name="SUNA fixture"','-c','model_providers.suna_fixture.wire_api="responses"','-c','model_providers.suna_fixture.base_url="http://127.0.0.1:'+port+'/codex/v1"','-c','model_providers.suna_fixture.supports_websockets=false','-c','model_providers.suna_fixture.requires_openai_auth=false','-m','gpt-5.4','-o','build.mjs','只输出生成扫雷网页、邻格模块和测试文件的 Node.js 构建脚本，不加 Markdown 围栏。'];
 return 'mkdir -p .test-codex-home && CODEX_HOME="$PWD/.test-codex-home" '+args.map(q).join(' ');
}
const buildCommand=q(process.execPath)+' build.mjs && '+q(process.execPath)+' test.mjs && /usr/bin/zip -q mines.zip index.html board.mjs test.mjs';
const reqText='在当前任务工作区运行 Codex CLI 构建扫雷网页，生成 index.html、board.mjs、测试并打包为 mines.zip。模型仅使用指定的本机测试端点。';
function chat(res,op,text){
 const delta=op?{role:'assistant',tool_calls:[{index:0,id:'op'+graph.length,type:'function',function:{name:op[0],arguments:JSON.stringify(op[1])}}]}:{role:'assistant',content:text};
 for(const [d,r] of [[delta,null],[{},op?'tool_calls':'stop']])res.write('data: '+JSON.stringify({id:'c',object:'chat.completion.chunk',model:'isolated',choices:[{index:0,delta:d,finish_reason:r}]})+'\n\n');
 res.end('data: [DONE]\n\n');
}
const server=http.createServer(async(req,res)=>{
 try{
  const chunks=[];for await(const c of req)chunks.push(c);
  const raw=Buffer.concat(chunks),text=(req.headers['content-encoding']==='zstd'?zstdDecompressSync(raw):req.headers['content-encoding']==='gzip'?gunzipSync(raw):raw).toString();
  if(req.url.startsWith('/codex')&&!req.url.endsWith('/responses')){res.writeHead(404);res.end('{}');return;}
  const body=JSON.parse(text);res.writeHead(200,{'content-type':'text/event-stream'});
  if(req.url.startsWith('/codex')){
   assert(req.url.endsWith('/responses'));assert(!req.headers.authorization,'fixture must be credential-free');
   nested++;const item={type:'message',id:'msg_'+nested,status:'completed',role:'assistant',content:[{type:'output_text',text:builder,annotations:[]}]};
   const response={id:'resp_'+nested,object:'response',model:'gpt-5.4',created_at:1,status:'completed',output:[item],usage:{input_tokens:30,output_tokens:90,total_tokens:120}};
   for(const frame of [{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},{type:'response.output_text.delta',output_index:0,content_index:0,item_id:item.id,delta:builder},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}])res.write('event: '+frame.type+'\ndata: '+JSON.stringify(frame)+'\n\n');
   res.end();return;
  }
  if(body.messages?.[0]?.content?.startsWith('REVIEW_POLICY')){
   const wire=body.messages.filter(m=>m.role==='user').map(m=>typeof m.content==='string'?m.content:JSON.stringify(m.content)).join('\n');
   const blocks=body.messages.flatMap(m=>typeof m.content==='string'?[m.content]:(m.content??[]).map(b=>b.text??''));
   const entries=blocks.flatMap(text=>{try{return [JSON.parse(text)]}catch{return []}});
   const pending=entries.findLast(e=>e.kind==='tool-call'&&e.name==='bash');
   const args=typeof pending?.arguments==='string'?JSON.parse(pending.arguments):pending?.arguments;
   assert([codexCommand(),buildCommand].includes(args?.command),'unknown action: '+JSON.stringify(args).slice(0,900));
   const instructions=entries.filter(e=>e.role==='user-instruction');
   assert(instructions.some(e=>e.source?.rpcId?.startsWith('suna:')),'missing authentic owner instruction');
   assert(!instructions.some(e=>!e.source?.rpcId?.startsWith('suna:')),'untrusted instruction in review');
   observed.push({role,phase,tool:'bash',authorizedInstruction:true});chat(res,undefined,'{"risk":"low","decision":"allow"}');return;
  }
  const names=(body.tools??[]).map(t=>t.function.name),last=body.messages.at(-1);
  if(!names.length){chat(res,undefined,'{}');return;}
  let op;
  const child=names.includes('submit_task_result');
  if(phase==='delegated'&&!child){
   if(names.includes('start_task')&&!steps.submitted){steps.submitted=true;op=['start_task',{prompt:reqText,callback_msg:'交付经过测试的 ZIP 源码包',required_outputs:{files:1}}];}
   else op=['send_message',{content:names.includes('start_task')?'已受理':'项目已完成并测试',terminate:true}];
  }else{
   assert(names.includes('bash'),'missing bash: '+names.join(','));
   if(!steps.cli){steps.cli=true;op=['bash',{command:codexCommand(),description:'调用隔离的编码代理生成项目'}];}
   else if(!steps.build){
    const content=JSON.stringify(last.content);assert(!/command not found|error parsing|execution has expired|本轮原生执行已失效|\[exit code: [1-9]/i.test(content),content.slice(-2000));
    assert(nested>0,'Codex did not contact the local model: '+content.slice(-1500));steps.build=true;op=['bash',{command:buildCommand,description:'构建、执行测试和打包'}];
   }else if(!steps.verified){
    const content=JSON.stringify(last.content);assert(content.includes('BOARD_VERIFIED'),content.slice(-1500));steps.verified=true;
    op=child?['suna_task_attach_file',{name:'mines.zip'}]:['send_message',{content:'项目已完成并测试',terminate:true}];
   }else{
    const lastTool=body.messages.filter(m=>m.role==='tool').at(-1);
    const receipt=JSON.parse(typeof lastTool.content==='string'?lastTool.content:lastTool.content[0].text);
    assert(receipt.ref);op=['submit_task_result',{text:'项目通过测试。',attachments:[{ref:receipt.ref}]}];
   }
  }
  graph.push(op[0]);chat(res,op);
 }catch(error){errors.push(error.message.slice(0,2200));if(!res.headersSent)res.writeHead(500);res.end('{}');}
});
try{
 await new Promise((yes,no)=>server.once('error',no).listen(0,'127.0.0.1',yes));port=server.address().port;
 runtime=createDshRuntime({runtimeDir:path.resolve(runtimeDir),dataDir:path.join(dir,'runtime')});
 await runtime.setModelConfig({provider:'fixture',model:'fixture',baseURL:'http://127.0.0.1:'+port+'/v1',apiKey:'isolated-fixture'});
 const health=await runtime.start();assert(health.capabilities.includes('delegated-workspace-tools-v1'));
 const native=await runtime.getNativeTools();
 await runtime.setNativeTools({targetId:native.targetId,generation:native.generation,catalogRevision:native.catalogRevision,expectedVersion:native.version,changes:['bash','read','write'].map(name=>({id:'native:'+name,enabled:true}))});
 attachments=await createComposerAttachments({root:path.join(dir,'composer'),mediaDir:path.join(dir,'book/attachments'),getConversation:id=>book?.getStoredConversation(id)});
 book=createBookService({runtime,dataDir:path.join(dir,'book'),composerAttachments:attachments});
 book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
 await book.start();for(const roleName of ['助手','同行者A','同行者B']){
  role=roleName;const id=role==='助手'?'aiko':book.createCharacter({name:role}).id,conv=role==='助手'?'welcome':book.createConversation({participantIds:[id]}).id;
  const perm=await book.getRuntimePermission(id);assert.equal(perm.preset,'auto');assert.equal(perm.confirmationRequired,false);
  for(const mode of ['direct','delegated']){
   phase=mode;steps={};nested=0;const from=graph.length;
   const result=await book.sendMessage({conversationId:conv,text:reqText+(mode==='delegated'?' 用 start_task 委派。':' 直接执行。')});
   const end=Date.now()+60000;let msg;
   while(!errors.length&&Date.now()<end){msg=book.snapshot().messages.findLast(m=>m.conversationId===conv&&m.role==='assistant'&&m.status==='delivered'&&(mode==='direct'?m.text==='项目已完成并测试':m.blocks?.some(b=>b.type==='file')));if(msg&&steps.verified)break;await new Promise(r=>setTimeout(r,100));}
   assert(!errors.length,errors.join('\n'));assert(steps.verified&&msg,JSON.stringify(result.runs?.map(r=>[r.status,r.error])));
   const dest=path.join(dir,'proof.zip');if(mode==='delegated'){const b=msg.blocks.find(b=>b.type==='file');assert.equal(b.name,'mines.zip');await writeFile(dest,(await attachments.download({conversationId:conv,attachmentId:b.attachmentId})).bytes);}
   else await writeFile(dest,await readFile(path.join(dir,'book/workspaces',id,'mines.zip')));
   assert.equal(execFileSync('/usr/bin/unzip',['-p',dest,'board.mjs']).toString(),code);
   assert.equal(execFileSync('/usr/bin/unzip',['-p',dest,'index.html']).toString(),html);
   rows.push({role,mode,permission:perm.preset,nestedCodexResponses:nested,tools:graph.slice(from),archiveVerified:true});console.log('PASS',role,mode);
  }
 }
}finally{
 await writeFile(reportFile,JSON.stringify({passed:rows.length===6,realDsh:true,realCodexCLI:true,liveProvider:false,realChannel:false,rows,reviews:observed,errors},null,2));
 await book?.close();await attachments?.close();await runtime?.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});
}
