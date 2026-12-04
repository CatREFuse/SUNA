// Isolated Client Core admission/dispatch proof; no real QQ account or model.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {MIN_BRIDGE_VERSION} from '../src/runtime/bridge-version.mjs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';

const directInputTimers={now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};
async function fixture(t,runner){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-qq-private-no-reply-')),deliveries=[],requests=[];
  const book=createBookService({directInputTimers,dataDir,runtime:{run:async request=>{requests.push(request);return runner(request);}},channels:{send:async request=>{deliveries.push(request);return {ok:true,messageId:`fixture-${deliveries.length}`};}}});
  book.setSettings({toneEnabled:false,developerMode:true,background:{diaryEnabled:false}});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  const conversation=(platform='qq',kind='private',extra={})=>book.createConversation({channel:'onebot',kind:kind==='group'?'group':'direct',replyEnabled:true,channelTarget:{platform,accountId:'fixture-only',...(kind==='legacy'?{}:{kind}),targetId:'fixture-target'},...extra});
  const incoming=conv=>book.ingestChannelEvent({conversationId:conv.id,messageId:`fixture-${requests.length}`,sender:{id:'fixture-human',name:'User'},text:'同行者A 杭州明天下雨吗',mentionIds:['aiko']});
  return {book,requests,deliveries,conversation,incoming};
}

for(const legacy of [false,true])test(`QQ private ${legacy?'legacy target':'explicit target'} excludes no_reply and rejects stale callbacks while send_message works`,async t=>{
  const f=await fixture(t,async request=>{
    assert.equal(Object.keys(request.tools).includes('no_reply'),false,'DSH admission names must exclude no_reply');
    assert.equal(request.toolDefinitions.some(tool=>tool.name==='no_reply'),false);
    assert.equal(request.terminalTools.includes('no_reply'),false);
    await assert.rejects(request.tools.no_reply({reason:'asked another role',terminate:true}),{code:'tool.disabled'});
    await request.tools.send_message({text:'这是隔离测试回复',terminate:true});return {sessionId:'isolated-qq-private'};
  });
  // Role overrides and historical terminal metadata cannot re-enable admission.
  f.book.publishPrompt({scope:'tool',name:'no_reply',metadata:{enabled:true,terminate:true}});
  f.book.publishPrompt({characterId:'aiko',scope:'tool',name:'no_reply',metadata:{enabled:true,terminate:true}});
  const conv=f.conversation('qq',legacy?'legacy':'private');
  assert.equal(conv.channelTarget.kind,legacy?undefined:'private');
  const result=await f.incoming(conv);assert.equal(result.runs[0].status,'completed',result.runs[0].error);
  assert.equal(f.deliveries.length,1);assert.equal(f.book.snapshot().messages.filter(message=>message.role==='assistant').length,1);
  assert.equal(f.book.getLogs({limit:500}).some(row=>row.type==='run.no_reply'),false);
});

test('QQ private run without send_message is an observable failure rather than silent success',async t=>{
  const f=await fixture(t,async request=>{await assert.rejects(request.tools.no_reply({}),{code:'tool.disabled'});return {};});
  const result=await f.incoming(f.conversation());assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'NO_VISIBLE_OUTPUT');assert.equal(f.deliveries.length,1);const notice=f.deliveries[0].message;assert.equal(notice.source.type,'system-error');assert.equal(notice.source.code,'NO_VISIBLE_OUTPUT');assert.match(notice.text,/^系统错误：/);assert.equal(f.book.getLogs({limit:500}).some(row=>row.type==='run.no_reply'),false);
});

test('QQ groups, local direct chats and non-QQ private chats retain no_reply semantics',async t=>{
  const f=await fixture(t,async request=>{assert(Object.keys(request.tools).includes('no_reply'));assert(request.toolDefinitions.some(tool=>tool.name==='no_reply'));await request.tools.no_reply({reason:'fixture decline'});return {};});
  const group=await f.incoming(f.conversation('qq','group'));assert.equal(group.runs[0].status,'silent',group.runs[0].error);
  const wechat=await f.incoming(f.conversation('wechat','private'));assert.equal(wechat.runs[0].status,'silent',wechat.runs[0].error);
  const desktop=await f.book.sendMessage({conversationId:'welcome',text:'Local private chat'});assert.equal(desktop.runs[0].status,'silent');assert.equal(f.deliveries.length,0);
});

test('real DSH transport omits QQ-private admission and rejects a forged historical callback',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'suna-qq-private-transport-')),admissions=[],receipts=[];
  let permissionProtocol=true;
  const server=http.createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    const body=async()=>{let text='';for await(const chunk of req)text+=chunk;return text?JSON.parse(text):{};};
    if(req.url==='/health'){res.end(JSON.stringify({ok:true,pluginVersion:MIN_BRIDGE_VERSION,apiVersion:1,...(permissionProtocol?{capabilities:['dsh-native-policy-v1','client-prompt-layers-v1','original-system-prompt-v1']}:{})}));return;}
    if(req.url==='/permission-presets'){res.end(JSON.stringify({protocol:'SUNA_RUNTIME_PERMISSIONS_V1',status:'connected',revision:'fixture-preset',options:[{value:'auto'}]}));return;}
    if(req.url.startsWith('/model-info?')){res.end(JSON.stringify({known:true,contextWindow:128000,defaultMaxTokens:4096,inputModalities:['text'],imageInput:false}));return;}
    if(req.url==='/runs'){admissions.push(await body());res.end('{"id":"qq-private-run"}');return;}
    if(req.url==='/runs/qq-private-run/tools/claim'){await body();res.end('{"authorityRestricted":false}');return;}
    if(req.url==='/runs/qq-private-run/tools'){receipts.push(await body());res.end('{}');return;}
    if(req.url.startsWith('/runs/qq-private-run?')){res.end(JSON.stringify({status:'completed',settled:true,sessionId:'historical-qq-private',events:[{sequence:1,type:'tool-call',callId:'forged-old-no-reply',name:'no_reply',args:{reason:'historical tool snapshot'}},{sequence:2,type:'tool-call',callId:'visible-reply',name:'send_message',args:{text:'隔离传输测试回复',terminate:true}}]}));return;}
    res.statusCode=404;res.end('{}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const discovery=path.join(root,'connection.json');await writeFile(discovery,JSON.stringify({endpoint:`http://127.0.0.1:${server.address().port}`,token:'isolated-transport-token-only',pid:process.pid}));
  const runtime=createDshRuntime({dataDir:path.join(root,'runtime')}),deliveries=[];
  const book=createBookService({directInputTimers,dataDir:path.join(root,'book'),runtime,channels:{send:async request=>{deliveries.push(request);return {ok:true,messageId:'isolated-delivery'};}}});
  t.after(async()=>{await book.close();await runtime.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});});
  await runtime.connectExternal({discoveryFile:discovery});book.setSettings({toneEnabled:false,background:{diaryEnabled:false}});
  book.publishPrompt({scope:'tool',name:'no_reply',metadata:{enabled:true,terminate:true}});
  const conv=book.createConversation({channel:'onebot',kind:'direct',replyEnabled:true,channelTarget:{platform:'qq',kind:'private',accountId:'isolated',targetId:'isolated'}});
  const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:'isolated',sender:{id:'isolated-human'},text:'isolated transport'});
  assert.equal(result.runs[0].status,'completed',result.runs[0].error);assert.equal(admissions.length,1);
  assert(!admissions[0].tools.includes('no_reply'));assert(!admissions[0].terminalTools.includes('no_reply'));
  for(const field of ['toolSchemas','toolDescriptions','toolTerminations'])assert(!Object.hasOwn(admissions[0][field],'no_reply'));
  assert.equal(receipts.find(row=>row.callId==='forged-old-no-reply').error,'tool.disabled');
  assert.equal(receipts.find(row=>row.callId==='visible-reply').value.status,'accepted');assert.equal(deliveries.length,1);
  permissionProtocol=false;
  await runtime.run({contextId:'unsupported-bridge',conversation:conv,inputPrompt:'fixture text',runtimePermissionPreset:'auto',runtimeNative:{confirmed:true}});
  assert.equal(admissions.length,2);
  assert.equal(admissions.at(-1).nativeTools,undefined);
  assert.equal(admissions.at(-1).runtimePermission,undefined);
  assert.equal(deliveries.length,1);
});
