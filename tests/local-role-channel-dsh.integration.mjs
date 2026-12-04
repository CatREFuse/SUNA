// Synthetic Channel ingress, real Book/stdio/DSH; no external transport.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,rm,writeFile,mkdir,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const root=process.cwd(),runtimeDir=path.resolve(process.argv[2]),out=path.resolve(process.argv[3]);
const dir=await mkdtemp(path.join(os.tmpdir(),'channel-a2a-sdk-')),checks=[],events=[],errors=[];let book,runtime,target,third,current,held=false,externalSends=0;
const sources=['src/core/book-service.mjs','src/core/local-role-peer.mjs','src/core/local-role-service.mjs','src/core/local-role-schema.mjs','src/runtime/dsh-runtime.mjs','plugins/suna-dsh/index.mjs','plugins/suna-dsh/a2a-sessions.mjs'];
const hashes=async()=>Object.fromEntries(await Promise.all(sources.map(async n=>[n,createHash('sha256').update(await readFile(path.join(root,n))).digest('hex')]))),sourceHashes=await hashes();
const report={passed:false,sourceHashes,kind:'actual fixture Channel ingress -> Book -> stdio -> official DSH A2A; local model only, zero QQ/provider/production calls'};
const until=async fn=>{const end=Date.now()+20000;while(!fn()){if(Date.now()>end)throw Error('Channel A2A timeout');await new Promise(r=>setTimeout(r,15));}};
const server=http.createServer(async(req,res)=>{try{
 const chunks=[];for await(const b of req)chunks.push(b);const body=JSON.parse(Buffer.concat(chunks)),tools=body.tools?.map(t=>t.function.name)??[],peer=tools.includes('end_a2a_session');
 res.writeHead(200,{'content-type':'text/event-stream'});const frame=(delta,finish_reason)=>res.write('data: '+JSON.stringify({id:'channel-fixture',object:'chat.completion.chunk',created:1,model:'channel-fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
 if(!tools.includes('suna_self')){frame({role:'assistant',content:'synthetic title'},'stop');res.end('data: [DONE]\n\n');return;}
 assert(!tools.some(n=>['bash','read','write','screenshot'].includes(n)));let name,args;
 if(peer){assert(!JSON.stringify(body).includes('CHANNEL_PRIVATE_SENTINEL'));if(current.cancel){held=true;res.write(': held synthetic response\n\n');return;}
  const isB=JSON.stringify(body.messages.filter(m=>m.role==='system'||m.role==='developer')).includes('ROLE_B');
  const done=body.messages.some(m=>m.role==='tool'&&m.tool_call_id==='channel-peer');
  if(isB&&!done){name='suna_peer_message';args={requestId:'same-chain-'+current.index,targetId:third.id,content:'CHILD_FACT_CONTINUATION'};}else{name='end_a2a_session';args={};}
 }else if(!tools.includes('suna_peer_message')){name='no_reply';args={};}else{const done=body.messages.some(m=>m.role==='tool'&&m.tool_call_id==='channel-peer');if(done){name='no_reply';args={};}else{name='suna_peer_message';args={requestId:'from-channel-'+current.index,targetId:target.id,content:'CHANNEL_TO_PEER_FACT'};}}
 frame({role:'assistant',tool_calls:[{index:0,id:'channel-peer',type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');res.end('data: [DONE]\n\n');
}catch(e){errors.push(String(e));res.end();}});
try{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));runtime=createDshRuntime({projectRoot:root,dataDir:path.join(dir,'runtime'),runtimeDir});await runtime.setModelConfig({provider:'channel-fixture',model:'channel-fixture',api:'openai-completions',apiKey:'fixture-only',baseURL:'http://127.0.0.1:'+server.address().port+'/v1'});const h=await runtime.start();report.version=h.version;assert(h.capabilities.includes('a2a-intrinsic-tools-v1'));
 const run=runtime.run;runtime.run=r=>{assert.equal(r.authority.isOwner,false);assert.equal(r.runtimeReviewInstruction,undefined);if(r.a2a){assert.equal(r.runtimeNative,undefined);assert.equal(r.messages.length,0);}const onEvent=r.onEvent;return run({...r,onEvent:e=>{if(e.type==='context-provenance')events.push(e);onEvent?.(e);}});};
 book=createBookService({dataDir:path.join(dir,'book'),runtime,channels:{canReply:()=>true,permissionStatus:()=>({ready:true,accountId:'fixture',administratorUid:'admin'}),isAdministrator:()=>false,send:async()=>{externalSends++;throw Error('external transport must never be called');}}});book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});book.updateCharacter('aiko',{name:'ROLE_A',accounts:[{channel:'onebot',platform:'fixture',accountId:'fixture',userId:'bot'}]});target=book.createCharacter({name:'ROLE_B'});third=book.createCharacter({name:'ROLE_C'});book.publishPrompt({scope:'runtime',name:'system',content:'You are {{character_name}}. Use supplied tools.'});
 const rows=kind=>{const db=new DatabaseSync(path.join(dir,'book/book.sqlite'),{readOnly:true});try{return db.prepare('SELECT payload FROM entities WHERE kind=?').all(kind).map(r=>JSON.parse(r.payload));}finally{db.close();}};
 book.createConversation({participantIds:[target.id]});book.createConversation({participantIds:[third.id]});
 const beforeConversations=book.snapshot().conversations.length;
 for(const [i,kind] of ['direct','group','direct'].entries()){
  current={cancel:i===2,index:i};held=false;const conv=book.createConversation({kind,channel:'onebot',participantIds:['aiko'],replyEnabled:true,channelTarget:{kind:kind==='group'?'group':'private',accountId:'fixture',platform:'fixture',targetId:'fixture-'+i,externalTargetId:'fixture-'+i}});
  const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:'channel-'+i,sender:{id:'peer'},text:'CHANNEL_PRIVATE_SENTINEL',mentionIds:['aiko']});(report.ingress??=[]).push({kind,runs:result.runs.map(r=>({status:r.status,error:r.error})),scheduler:book.snapshot().channelScheduler});assert(result.runs.every(r=>['silent','completed'].includes(r.status)));
  if(current.cancel){await until(()=>held);book.cancelConversation(conv.id);}
  await until(()=>rows('local-role-chain').filter(c=>c.originConversationId===conv.id).some(c=>c.status==='ended'));
  const chain=rows('local-role-chain').find(c=>c.originConversationId===conv.id),marker=book.snapshot().messages.find(m=>m.id===chain.anchorId);assert.equal(chain.closedCount,1);assert.equal(marker.conversationId,conv.id);assert.equal(marker.role,'system');assert.equal(marker.source.sourceKind,'agent');assert.equal(marker.dispatchEligible,false);
  const markerSequence=marker.sequence;assert.equal(book.snapshot().messages.filter(m=>m.id===marker.id).length,1);assert.equal(rows('local-role-root-budget').filter(b=>b.originConversationId===conv.id).length,1);
  if(!current.cancel){await until(()=>rows('local-role-reaction').some(row=>row.id===chain.id&&row.status==='silent'));assert.equal(chain.used,2);assert.equal(rows('local-role-delivery').filter(d=>d.chainId===chain.id).length,2);}else assert.equal(chain.endReason,'cancelled');
  assert.equal(book.snapshot().messages.find(m=>m.id===marker.id).sequence,markerSequence);checks.push({kind,cancel:current.cancel,originBound:true,markerFact:true,closedOnce:true,sameChain:true});
 }
 assert.equal(book.snapshot().conversations.length,beforeConversations+3,'no fake desktop conversation was created');assert.equal(externalSends,0);assert.deepEqual(errors,[]);
 const peerSources=events.filter(e=>e.contextId?.startsWith('suna-a2a-'));assert(peerSources.length>=3);assert(peerSources.filter(e=>e.source.kind==='agent-message').length>=3);assert(peerSources.every(e=>e.hasPrincipal===false&&!e.source.rpcId&&(e.source.kind==='agent-message'&&e.source.form==='relay'&&typeof e.source.senderSessionId==='string'||e.source.kind==='runtime-context'&&e.source.form==='snapshot')));assert.deepEqual(await hashes(),sourceHashes);report.passed=true;
}catch(e){report.error=String(e.stack??e);report.fixtureErrors=errors;if(book)report.runs=book.snapshot().runs;report.state=book.snapshot().channelScheduler;report.logs=book.getLogs({limit:30});process.exitCode=1;}
finally{await book?.close();await runtime?.close();server.closeAllConnections();if(server.listening)await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});await mkdir(path.dirname(out),{recursive:true});await writeFile(out,JSON.stringify({...report,checks,externalSends,peerSources:events.filter(e=>e.contextId?.startsWith('suna-a2a-')).map(e=>e.source),temporaryDataRemoved:true},null,2));console.log(JSON.stringify({passed:report.passed,error:report.error}));}
