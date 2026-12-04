import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {TOOL_PERMISSION_DEFAULTS,evaluateToolPermission,permissionChange,resolveToolPolicy} from '../src/core/tool-permissions.mjs';
const complete= request=>Object.keys(request.tools).includes('no_reply')?request.tools.no_reply({}):request.tools.send_message({text:'Isolated permission check completed'});
const policy=(input={})=>permissionChange({expectedVersion:0,characterId:'aiko',tool:'screenshot',scope:'role',field:'local',value:'allow',...input});
async function fixture(t,options={}){
 const dataDir=await mkdtemp(path.join(tmpdir(),'tool-permission-')),status={ready:true,admin:'7'},calls=[];
 const book=createBookService({dataDir,channels:{send:async()=>({ok:true,messageId:'isolated-permission-reply'}),permissionStatus:()=>({ready:status.ready}),isAdministrator:({sender})=>sender.id===status.admin},runtime:{run:async request=>{calls.push(request);await complete(request);}},...options,...(options.channels?{channels:{send:async()=>({ok:true,messageId:'isolated-permission-reply'}),...options.channels}}:{})});
 book.setSettings({toneEnabled:false});
 const direct=book.createConversation({channel:'onebot',kind:'direct',channelTarget:{accountId:'account',platform:'qq',kind:'private',targetId:'private:peer'}}),group=book.createConversation({channel:'onebot',kind:'group',channelTarget:{accountId:'account',platform:'qq',kind:'group',targetId:'group:g'}});
 const set=change=>book.setPermission({characterId:'aiko',tool:'recall_memory',scope:'role',field:'direct',value:'admins',expectedVersion:book.getPermissions().version,...change});
 const incoming=async(conv=direct,id='7',extra={})=>{const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:Math.random().toString(),sender:{id,name:'user',...extra},text:'test',mentionIds:['aiko']});for(const run of result.runs)assert.equal(run.status,conv.kind==='direct'?'completed':'silent',run.error);return result;};
 t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});return {book,dataDir,direct,group,status,calls,set,incoming};
}
test('policy enum and scope validation excludes direct deny and foundation outputs',()=>{
 assert.deepEqual(TOOL_PERMISSION_DEFAULTS,{local:'allow',group:'admins',direct:'admins'});
 for(const change of [{field:'direct',value:'deny'},{tool:'send_message'},{tool:'no_reply'},{scope:'account',accountId:'x',field:'local'},{scope:'conversation'},{scope:'role',accountId:'x'},{value:'enabled'},{expectedVersion:-1},{foo:true},{characterId:'__proto__'}])assert.throws(()=>policy(change),{code:'PERMISSION_INVALID'});
 assert.equal(policy({field:'group',value:'deny'}).value,'deny');assert.equal(policy({value:null}).value,null);
});
test('default decisions use real sender, not owner name, group role, or character administrator role',()=>{
 const base={characterId:'aiko',tool:'screenshot',conversation:{id:'c',channel:'onebot',kind:'group'},sender:{type:'human',id:'7',name:'主人',role:'owner'}};
 assert.equal(evaluateToolPermission(base),false);assert.equal(evaluateToolPermission({...base,isAdministrator:true}),true);
 assert.equal(evaluateToolPermission({...base,isAdministrator:true,internal:true}),false);assert.equal(evaluateToolPermission({...base,isAdministrator:true,restricted:true}),false);
 assert.equal(evaluateToolPermission({...base,sender:{type:'character',id:'7'},isAdministrator:true}),false);
 const local={...base,conversation:{id:'c',channel:'desktop'},sender:{type:'human',id:'local-owner',source:'desktop'}};assert.equal(evaluateToolPermission(local),true);
 assert.equal(evaluateToolPermission({...local,sender:{type:'human',id:'fake',source:'desktop'}}),false);
});
test('managed functional tools default to everyone without granting native or screenshot access',async t=>{
 const image={id:'suna-codex-image',status:'running',enabled:true,tools:[{name:'suna_generate_image'}]};
 const generic={id:'suna-fixture-tools',status:'running',enabled:true,tools:[{name:'suna_formatter'}]};
 const both=[image,generic],imageTool='plugin:suna-codex-image:suna_generate_image';
 const definitions=both.flatMap(plugin=>plugin.tools.map(tool=>({...tool,permissionId:`plugin:${plugin.id}:${tool.name}`})));
 const toolPlugins={
  listPlugins:()=>both,
  createBindings({allowed}){
   const exposed=definitions.filter(tool=>allowed(tool.permissionId));
   return {definitions:exposed,handlers:Object.fromEntries(exposed.map(tool=>[tool.name,async()=>({ok:true})])),async dispose(){}};
  }
 };
 let imageExpected=true;
 const {book,group,direct,incoming,set}=await fixture(t,{
  toolServices:{toolPlugins,screenAccess:{capture:async()=>assert.fail('ordinary member must not capture the host screen')}},
  runtime:{getModelCapabilities:async()=>({imageInput:true,ephemeralTransport:true}),run:async request=>{
   assert.equal(request.imageAccess,undefined);
   assert.equal(request.tools.request_credentials,undefined);
   assert.equal(request.tools.preview_workspace,undefined);
   assert.equal(request.tools.bash,undefined);
   await assert.rejects(request.tools.screenshot({}),{code:'permission.denied'});
   assert.equal(Boolean(request.tools.suna_generate_image),imageExpected);
   if(imageExpected)assert.deepEqual(await request.tools.suna_generate_image({}),{ok:true});
   assert.deepEqual(await request.tools.suna_formatter({}),{ok:true});
   await complete(request);
  }}
 });
 book.setSettings({channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
 const defaults={local:'allow',group:'everyone',direct:'everyone'};
 const state=book.getPermissions();
 for(const tool of state.tools)assert.deepEqual(tool.defaultPolicy,tool.id==='screenshot'?TOOL_PERMISSION_DEFAULTS:defaults,tool.id);
 assert.deepEqual(state.records,[]);
 await incoming(group,'ordinary');await incoming(direct,'ordinary');
 set({tool:'image_gen',field:'group',value:'admins'});
 imageExpected=false;await incoming(group,'ordinary');
 set({tool:'image_gen',field:'group',value:null});
 set({tool:imageTool,scope:'conversation',conversationId:group.id,field:'group',value:'deny'});
 await incoming(group,'ordinary');
 set({tool:imageTool,scope:'conversation',conversationId:group.id,field:'group',value:null});
 imageExpected=true;await incoming(group,'ordinary');
});
test('role account and conversation inheritance is independent by tool and field',()=>{
 const records=[{characterId:'aiko',tool:'screenshot',scope:'role',policy:{group:'everyone',direct:'everyone'}},{characterId:'aiko',tool:'screenshot',scope:'account',accountId:'a',policy:{group:'admins'}},{characterId:'aiko',tool:'screenshot',scope:'conversation',conversationId:'g',policy:{group:'deny'}}];
 const base={records,characterId:'aiko',tool:'screenshot',conversation:{id:'g',channel:'onebot',channelTarget:{accountId:'a'}}};
 assert.deepEqual(resolveToolPolicy(base),{local:'allow',group:'deny',direct:'everyone'});assert.equal(resolveToolPolicy({...base,conversation:{...base.conversation,id:'other'}}).group,'admins');assert.equal(resolveToolPolicy({...base,tool:'bash'}).group,'admins');
});
test('writes persist versioned explicit overrides, validate membership/readiness, and reset one field',async t=>{
 const {book,set,direct,group,status,dataDir}=await fixture(t);
 let state=set({field:'group',value:'everyone'});assert.equal(state.version,1);assert.equal(set({field:'group',value:'everyone'}).version,1);
 assert.throws(()=>set({expectedVersion:0}),{code:'VERSION_CONFLICT'});
 set({scope:'account',accountId:'account',field:'group',value:'deny'});set({scope:'conversation',conversationId:group.id,field:'group',value:'everyone'});set({scope:'conversation',conversationId:group.id,field:'group',value:null});
 assert.equal(book.getPermissions().records.length,2);assert.throws(()=>set({scope:'conversation',conversationId:direct.id,field:'group'}),{code:'PERMISSION_INVALID'});
 status.ready=false;assert.throws(()=>set({scope:'account',accountId:'account'}),{code:'CHANNEL_PERMISSION_UNAVAILABLE'});assert.throws(()=>set({scope:'conversation',conversationId:direct.id}),{code:'CHANNEL_PERMISSION_UNAVAILABLE'});
 set({field:'direct',value:'everyone'});await book.close();const restored=createBookService({dataDir});t.after(()=>restored.close());assert.equal(restored.getPermissions().records.find(r=>r.scope==='role').policy.direct,'everyone');
});
test('execution gates tools on current real administrator while output tools remain available',async t=>{
 let allowed=false;const {book,incoming,status,set,direct}=await fixture(t,{runtime:{run:async request=>{assert.equal(Object.keys(request.tools).includes('no_reply'),false);assert.equal(typeof request.tools.send_message,'function');if(allowed)await request.tools.recall_memory({query:'test'});else await assert.rejects(request.tools.recall_memory({query:'test',isOwner:true,administratorUid:'7'}),{code:'permission.denied'});await complete(request);}}});
 set({value:'admins'});
 await incoming(direct,'stranger',{role:'owner',source:'desktop'});allowed=true;await incoming();status.admin='8';allowed=false;await incoming();
 set({value:'everyone'});allowed=true;await incoming(direct,'stranger');status.ready=false;allowed=false;await incoming(direct,'stranger');
});
test('ordinary Channel members can create cron tasks by default, subject to explicit overrides',async t=>{
 let allowed=true;
 const {book,group,direct,incoming,set,status}=await fixture(t,{runtime:{run:async request=>{
  const result=request.tools.cron({mode:'add',content:'Reminder fixture',cron:'8 18 * * *'});
  if(allowed){
   const receipt=await result;
   assert.equal(receipt.code,'CREATED');
   assert.equal(receipt.data.task.conversationId,request.conversation.id);
  }else await assert.rejects(result,{code:'permission.denied'});
  await complete(request);
 }}});
 book.setSettings({channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
 const permissions=book.getPermissions();
 assert.deepEqual(permissions.tools.find(tool=>tool.id==='cron').defaultPolicy,{local:'allow',group:'everyone',direct:'everyone'});
 assert.deepEqual(permissions.records,[]);
 await incoming(group,'ordinary');
 await incoming(direct,'ordinary');
 assert.equal(book.listSchedule('aiko').items.filter(item=>item.kind==='cron').length,2);
 assert.equal(book.listGroupSchedule(group.id).items.length,1);

 set({tool:'cron',field:'group',value:'admins'});
 allowed=false;
 await incoming(group,'ordinary');
 set({tool:'cron',scope:'account',accountId:'account',field:'group',value:'everyone'});
 allowed=true;
 await incoming(group,'ordinary');
 set({tool:'cron',scope:'conversation',conversationId:group.id,field:'group',value:'deny'});
 allowed=false;
 await incoming(group,status.admin);
 set({tool:'cron',field:'direct',value:'admins'});
 await incoming(direct,'ordinary');
 set({tool:'cron',field:'direct',value:null});
 status.ready=false;
 await incoming(direct,'ordinary');
 assert.equal(book.listGroupSchedule(group.id).items.length,2);
});
test('local default enables tools but role deny takes effect without disabling send_message/no_reply',async t=>{
 let denied=false;const {book,set}=await fixture(t,{runtime:{run:async request=>{if(denied)await assert.rejects(request.tools.recall_memory({query:'test'}),{code:'permission.denied'});else await request.tools.recall_memory({query:'test'});await complete(request);}}});
 await book.sendMessage({conversationId:'welcome',text:'before'});set({field:'local',value:'deny'});denied=true;await book.sendMessage({conversationId:'welcome',text:'after'});
});
test('TTUF and restricted steer cannot inherit human administrator authority',async t=>{
 let runs=0;const {book,incoming}=await fixture(t,{runtime:{run:async request=>{runs++;await assert.rejects(request.tools.recall_memory({query:'test'},{authorityRestricted:true}),{code:'permission.denied'});await assert.rejects(request.tools.recall_memory({query:'test'}),{code:'permission.denied'});await complete(request);}}});
 await incoming();await book.sendPluginTTM({pluginId:'suna-test',characterId:'aiko',conversationId:'welcome',deliveryId:'x',content:'internal',mode:'queue'});for(let i=0;i<50&&runs<2;i++)await new Promise(r=>setTimeout(r,5));assert.equal(runs,2);
});
test('configured unavailable tools stay unavailable and never gain an executor',async t=>{
 const {book,set}=await fixture(t);assert.throws(()=>set({tool:'bash',field:'local',value:'allow'}),{code:'PERMISSION_INVALID'});assert.equal(book.getPermissions().tools.some(tool=>tool.id==='bash'),false);for(const tool of ['image_gen']){set({tool,field:'local',value:'allow'});assert.equal(book.getPermissions().tools.find(t=>t.id===tool).available,false);assert.equal(book.snapshot().capabilities.tools.includes(tool),false);}
});
test('legacy screenshot revocation survives migration and unrelated edits until explicit adoption',async t=>{
 const {book,set}=await fixture(t);book.migrateScreenPermissions([{characterId:'aiko',conversationId:'welcome',enabled:false},{characterId:'aiko',conversationId:'other',enabled:true}]);
 assert.deepEqual(book.getPermissions().legacyScreenDenials,[{characterId:'aiko',conversationId:'welcome'}]);set({tool:'screenshot',field:'local',value:'allow'});assert.equal(book.getPermissions().legacyScreenDenials.length,1);
 assert.throws(()=>book.adoptScreenPolicy({characterId:'aiko',conversationId:'welcome',expectedVersion:0}),{code:'VERSION_CONFLICT'});
 book.adoptScreenPolicy({characterId:'aiko',conversationId:'welcome',expectedVersion:book.getPermissions().version});assert.deepEqual(book.getPermissions().legacyScreenDenials,[]);
 book.migrateScreenPermissions([{characterId:'aiko',conversationId:'welcome',enabled:false}]);assert.deepEqual(book.getPermissions().legacyScreenDenials,[]);
});
test('Client permission change revokes Client capabilities without cancelling Runtime',async t=>{
 let started,release;const waiting=new Promise(r=>started=r),hold=new Promise(r=>release=r),revoked=[];
 const {book,set}=await fixture(t,{toolServices:{screenAccess:{capture:async()=>{},revoke:pair=>revoked.push(pair)}},runtime:{restrictImages:pair=>revoked.push(pair),run:async request=>{started();await hold;await assert.rejects(request.tools.recall_memory({query:'test'}),{code:'permission.denied'});await complete(request);}}});
 const pending=book.sendMessage({conversationId:'welcome',text:'waiting'});await waiting;set({field:'local',value:'deny'});release();const revokedRun=(await pending).runs[0];assert.equal(revokedRun.status,'silent');assert(revoked.some(pair=>pair.conversationId==='welcome'));
});

test('shared group resolves each role account administrator and account override independently',async t=>{
 let second,expected={},observed=[];
 const {book,group,set}=await fixture(t,{channels:{permissionStatus:({characterId,character,conversation,accountId})=>({ready:true,supported:true,characterId:characterId??character?.id,accountId:conversation?(character?.id==='aiko'?'account-a':'account-b'):accountId}),isAdministrator:({character,sender})=>sender.id===(character.id==='aiko'?'7':'8')},runtime:{run:async request=>{observed.push(request.character.id);if(expected[request.character.id])await request.tools.recall_memory({query:'memory'});else await assert.rejects(request.tools.recall_memory({query:'memory'}),{code:'permission.denied'});await complete(request);}}});
 second=book.createCharacter({name:'Second'});book.addParticipants(group.id,[second.id]);
 set({field:'group',value:'admins'});
 set({characterId:second.id,field:'group',value:'admins'});
 set({characterId:second.id,scope:'account',accountId:'account-b',field:'group',value:'everyone'});
 expected={aiko:true,[second.id]:true};await book.ingestChannelEvent({conversationId:group.id,messageId:'multi-1',sender:{id:'7'},text:'both',mentionIds:['aiko',second.id]});assert.equal(observed.length,2);
 const projection=book.getPermissions().conversationReadiness.find(row=>row.characterId===second.id&&row.conversationId===group.id);assert.equal(projection.accountId,'account-b');
 set({characterId:second.id,scope:'conversation',conversationId:group.id,field:'group',value:'deny'});expected[second.id]=false;
 await book.ingestChannelEvent({conversationId:group.id,messageId:'multi-2',sender:{id:'7'},text:'both',mentionIds:['aiko',second.id]});
 set({characterId:second.id,scope:'conversation',conversationId:group.id,field:'group',value:null});set({characterId:second.id,scope:'account',accountId:'account-b',field:'group',value:null});expected={aiko:false,[second.id]:true};
 await book.ingestChannelEvent({conversationId:group.id,messageId:'multi-3',sender:{id:'8'},text:'both',mentionIds:['aiko',second.id]});assert.equal(observed.length,6);
});

test('role-specific disabled tools are projected unavailable and stay disabled at execution',async t=>{
 const {book}=await fixture(t);book.publishPrompt({characterId:'aiko',scope:'tool',name:'recall_memory',content:'查询记忆',metadata:{enabled:false}});
 const role=book.getPermissions().roleTools.find(row=>row.characterId==='aiko');assert.equal(role.tools.find(tool=>tool.id==='recall_memory').available,false);
});

test('permission withdrawal suppresses an in-flight web result and cancels environment commit',async t=>{
 for(const tool of ['websearch','interact_env']){
  let enter,release;const entered=new Promise(r=>enter=r),held=new Promise(r=>release=r);
  const {book,set}=await fixture(t,{toolServices:{websearch:async()=>{enter();await held;return {text:'late web result'};}},workerClient:{request:async()=>{enter();await held;return {result:{description:'late environment',terminate:false}};}},runtime:{run:async request=>{
   await assert.rejects(request.tools[tool==='websearch'?'suna_webserach':tool](tool==='websearch'?{query:'test'}:{des:'change environment'}));await complete(request);
  }}});
  const before=book.snapshot().characters.find(c=>c.id==='aiko').state.environment,pending=book.sendMessage({conversationId:'welcome',text:'start'});await entered;
  set({tool,field:'local',value:'deny'});release();const result=await pending;assert.equal(result.runs[0].status,'silent');assert.equal(book.snapshot().characters.find(c=>c.id==='aiko').state.environment,before);
 }
});

test('channel administrator can use screenshot without owner impersonation and rechecks before release',async t=>{
 let allowed=true,captured=0,book;const setup=await fixture(t,{toolServices:{screenAccess:{capture:async binding=>{captured++;const {signal,...nativeBinding}=binding;assert.equal(book.checkScreenCapture(nativeBinding).allowed,true);allowed=false;return {data:'private-pixels'};}}},channels:{permissionStatus:()=>({ready:true,accountId:'account'}),isAdministrator:()=>allowed},runtime:{getModelCapabilities:async()=>({imageInput:true,ephemeralTransport:true}),run:async request=>{
  assert.equal(request.authority.isOwner,false);assert.equal(request.authority.screenPermissionGranted,true);const grant=request.imageAccess.getGrant();
  await assert.rejects(request.tools.screenshot({}, {captureImage:()=>request.imageAccess.capture({runId:'native-channel',provider:'p',model:'m',grantRevision:grant.revision})}),{code:'permission.denied'});await complete(request);
 }}});book=setup.book;book.setSettings({developerMode:true});await setup.incoming();assert.equal(captured,1);assert.equal(book.getLogs({limit:100}).some(log=>JSON.stringify(log).includes('private-pixels')),false);
});

test('TTUF steer aborts privileged in-flight work before delivery, before Worker can commit',async t=>{
 for(const tool of ['websearch','interact_env']){
  let enter,release,active,toolSignal,restricted=false;const entered=new Promise(r=>enter=r),held=new Promise(r=>release=r);
  const {book}=await fixture(t,{toolServices:{websearch:async(_args,{signal})=>{toolSignal=signal;enter();await held;return {text:'must not reach model'};}},workerClient:{request:async({signal})=>{toolSignal=signal;enter();await held;return {result:{description:'must not commit',terminate:false}};}},runtime:{
   run:async request=>{active=request;await assert.rejects(request.tools[tool==='websearch'?'suna_webserach':tool](tool==='websearch'?{query:'x'}:{des:'x'},{get authorityRestricted(){return restricted;}}));await complete(request);},
   deliverTTM:async()=>{assert.equal(toolSignal.aborted,true,'must abort before crossing the runtime delivery boundary');restricted=true;active.onAuthorityRestricted();return {accepted:true,runId:'running'};}
  }});
  const before=book.snapshot().characters.find(person=>person.id==='aiko').state.environment,pending=book.sendMessage({conversationId:'welcome',text:'human'});await entered;
  const delivery=await book.sendPluginTTM({pluginId:'suna-test',characterId:'aiko',conversationId:'welcome',deliveryId:'steer-'+tool,content:'untrusted steer',mode:'steer'});assert.equal(delivery.appliedMode,'steer');release();
  assert.equal((await pending).runs[0].status,'silent');assert.equal(book.snapshot().characters.find(person=>person.id==='aiko').state.environment,before);assert.equal(active.authority.screenPermissionGranted,false);
 }
});

test('post-await authority getter changes suppress already-returning privileged results',async t=>{
 let enter,release,restricted=false;const entered=new Promise(r=>enter=r),held=new Promise(r=>release=r);
 const {book}=await fixture(t,{toolServices:{websearch:async()=>{enter();await held;return {text:'late result'};}},runtime:{run:async request=>{await assert.rejects(request.tools.suna_webserach({query:'x'},{get authorityRestricted(){return restricted;}}),{code:'permission.denied'});await complete(request);}}});
 const pending=book.sendMessage({conversationId:'welcome',text:'human'});await entered;restricted=true;release();assert.equal((await pending).runs[0].status,'silent');
});

test('steer during image capability lookup cannot restore screenshot authority afterward',async t=>{
 let enter,release,seen;const entered=new Promise(r=>enter=r),held=new Promise(r=>release=r);
 const {book}=await fixture(t,{toolServices:{screenAccess:{capture:()=>assert.fail('must not capture')}},runtime:{getModelCapabilities:async()=>{enter();await held;return {imageInput:true,ephemeralTransport:true};},deliverTTM:async()=>({accepted:true,runId:'starting'}),run:async request=>{seen=request;await complete(request);}}});
 const pending=book.sendMessage({conversationId:'welcome',text:'before runtime'});await entered;await book.sendPluginTTM({pluginId:'suna-test',characterId:'aiko',conversationId:'welcome',deliveryId:'starting',content:'steer',mode:'steer'});release();await pending;
 assert.equal(seen.imageAccess,undefined);assert.equal(seen.authority.screenPermissionGranted,false);
});

test('captured screen followed by steer clears image access without cancelling basic send_message',async t=>{
 let enter,release,active,restricted=0,nativeRevokes=0;const entered=new Promise(r=>enter=r),held=new Promise(r=>release=r);
 const {book}=await fixture(t,{toolServices:{screenAccess:{capture:async binding=>({data:'pixels',grantRevision:binding.grantRevision}),revoke:()=>nativeRevokes++}},runtime:{
  getModelCapabilities:async()=>({imageInput:true,ephemeralTransport:true}),restrictImages:()=>restricted++,revokeImages:()=>assert.fail('steer must not cancel the model run'),
  deliverTTM:async()=>{active.onAuthorityRestricted();return {accepted:true,runId:'screen-run'};},
  run:async request=>{active=request;const grant=request.imageAccess.getGrant();await request.tools.screenshot({}, {captureImage:async()=>{await request.imageAccess.capture({runId:'screen-run',provider:'p',model:'m',grantRevision:grant.revision});return {ephemeral:true};}});enter();await held;assert.equal(request.signal.aborted,false);assert.equal(request.imageAccess.getGrant().allowed,false);await request.tools.send_message({text:'继续回复'});}
 }});
 book.setSettings({toneEnabled:false});const pending=book.sendMessage({conversationId:'welcome',text:'capture then steer'});await entered;
 await book.sendPluginTTM({pluginId:'suna-test',characterId:'aiko',conversationId:'welcome',deliveryId:'after-screen',content:'steer',mode:'steer'});release();
 assert.equal((await pending).runs[0].status,'completed');assert.equal(book.snapshot().messages.at(-1).text,'继续回复');assert(restricted>=1);assert(nativeRevokes>=1);
});
