// Actual official SDK; deterministic local model. Never production/model billing.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {mkdtemp,rm,readdir,readFile,mkdir,writeFile,realpath,cp} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {decodeSessionJournal} from './session-journal.mjs';
import {estimateRequestTokens} from '../plugins/suna-dsh/final-context-budget.mjs';
const runtimeDir=path.resolve(process.argv[2]||'runtime/dsh'),temporary=await mkdtemp(path.join(os.tmpdir(),'suna-input-budget-'));let requests=0,sends=0;
const wires=[],checks=[],events=[];const pass=name=>{checks.push({name,passed:true});console.log('PASS '+name);};
const model=http.createServer(async(req,res)=>{const parts=[];for await(const p of req)parts.push(p);const body=JSON.parse(Buffer.concat(parts).toString());if(!body.tools?.some(t=>t.function.name==='send_message')){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{index:0,delta:{content:'auxiliary'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');return;}
 requests++;wires.push(body);res.writeHead(200,{'content-type':'text/event-stream'});for(const [delta,finish_reason] of [[{role:'assistant',tool_calls:[{index:0,id:'send-'+requests,type:'function',function:{name:'send_message',arguments:'{"text":"fixture answer"}'}}]},null],[{},'tool_calls']])res.write('data: '+JSON.stringify({id:'budget-'+requests,object:'chat.completion.chunk',model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');res.end('data: [DONE]\n\n');});
await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));const runtime=createDshRuntime({projectRoot:path.resolve('.'),runtimeDir,dataDir:temporary});let version,passed=false;
try{
 await runtime.setModelConfig({model:'fixture',provider:'suna-budget-fixture',baseURL:`http://127.0.0.1:${model.address().port}/v1`,apiKey:'local-only'});version=(await runtime.health()).version;
 const base={contextId:'history',prompt:'Use send_message. Keep original user history in the transcript.',testMode:true,workspace:path.join(temporary,'workspace'),tools:{send_message:async()=>{sends++;return {ok:true};}},terminalTools:['send_message'],onEvent:event=>events.push(event)};
 for(let n=0;n<8;n++){console.log('SEED',n);try{await runtime.run({...base,input:`historical-turn-${n}:`+'a'.repeat(20000)});}catch(error){console.log('BUDGET_EVENTS',JSON.stringify(events.filter(e=>['context-budget','context-pruned'].includes(e.type))));await runtime.stop();const rows=await journals(temporary);console.log('SYNTHETIC_DSH_ERROR',JSON.stringify(rows.filter(e=>e.type==='turn/end'&&e.data?.reason?.kind==='error').map(e=>e.data.reason.error)));throw error;}}
 assert(events.some(e=>e.type==='context-pruned'),'No historical turn was projected out');assert.equal(sends,8);assert.equal(requests,8);pass('old closed turns pruned before dispatch; one request and one tool per admitted input');
 const visible=wires.at(-1).messages.map(m=>JSON.stringify(m)).join('');assert.match(visible,/historical-turn-7/);assert.doesNotMatch(visible,/historical-turn-0/);pass('newest input retained and oldest input excluded from final provider wire');
 const before=requests;let error;try{await runtime.run({...base,input:'protected-current-input:'+'x'.repeat(150000)});}catch(e){error=e;}assert.equal(error?.code,'INPUT_CONTEXT_TOO_LARGE');assert.equal(requests,before);pass('current request alone too large fails without any provider dispatch or tool side effect');
 let prepared=0;await runtime.run({...base,contextId:'callback',input:'original',prepareInput:async({limits,measure})=>{prepared++;assert(limits.text.maxInputTokens>0);assert(measure({prompt:'p',inputPrompt:'i',messages:[]})>0);return {prompt:'Use send_message',inputPrompt:'prepared-input',messages:[]};}});assert.equal(prepared,1);assert.match(JSON.stringify(wires.at(-1).messages),/prepared-input/);pass('server-only prepareInput executes once before admission and supplies actual wire input');
 async function journals(dir,result=[]){for(const item of await readdir(dir,{withFileTypes:true})){const file=path.join(dir,item.name);if(item.isDirectory())await journals(file,result);else if(file.endsWith('.jsonl.zstd')||file.endsWith('.jsonl'))result.push(...(file.endsWith('.zstd')?decodeSessionJournal(await readFile(file)):await readFile(file)).toString().trim().split('\n').map(JSON.parse));}return result;}
 const rows=await journals(temporary);assert(rows.some(e=>e.type==='user/message'&&JSON.stringify(e).includes('historical-turn-0')));assert(rows.some(e=>e.type==='system/message'&&e.surfaceOp?.op==='replace'));pass('original journal text remains intact alongside append-only model-surface replacements');
 const dshPackage=await realpath(path.join(runtimeDir,'node_modules/@deepseek-ai/dsh/package.json'));const require=createRequire(dshPackage);const official=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href);assert.equal(typeof official.isAppendSurfaceEvent,'function');
 assert(rows.some(e=>e.type==='user/message'&&official.isAppendSurfaceEvent(e)&&JSON.stringify(e).includes('historical-turn-0')));pass('official human-transcript predicate retains the oldest original user message');
 passed=true;
}finally{await runtime.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));await rm(temporary,{recursive:true,force:true});await mkdir('artifacts',{recursive:true});await writeFile(`artifacts/runtime-context-budget-${version||path.basename(runtimeDir)}.json`,JSON.stringify({passed,runtimeVersion:version,checks,requests,sends,temporaryDataRemoved:true,evidence:'Official SDK with localhost deterministic model; no actual provider, QQ or production mutations.'},null,2));}
