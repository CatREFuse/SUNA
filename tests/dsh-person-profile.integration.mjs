// Manual integration: complete official DSH + real SUNA plugin/Host/SQLite.
// The model endpoint and visible-send receipt are deterministic localhost test
// fixtures. This is not a paid-model, Book outbox, QQ or real-account acceptance.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,realpath,readFile,mkdir,writeFile,rm,stat} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createPersonProfileStore} from '../src/core/person-profile-store.mjs';
import {createRunPersonProfile,projectPersonProfile,withPersonProfileContext} from '../src/core/person-profile-host.mjs';
import {ADD_USER_PROFILE_DESCRIPTION,ADD_USER_PROFILE_PARAMETERS} from '../src/core/person-profile-tool.mjs';
import {toolSchemas} from '../plugins/suna-dsh/index.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
function argumentsFor(values){
  const options={checkOnly:false},positionals=[];
  for(let index=0;index<values.length;index++){
    const value=values[index];
    if(value==='--check')options.checkOnly=true;
    else if(value==='--runtime-dir'||value==='--report'){
      const next=values[++index];if(!next||next.startsWith('--'))throw new Error(`${value} requires a path`);
      options[value==='--runtime-dir'?'runtimeDir':'reportPath']=next;
    }else if(value.startsWith('--'))throw new Error(`Unknown option: ${value}`);
    else positionals.push(value);
  }
  if(positionals.length>2)throw new Error('Expected optional runtime directory and report path');
  options.runtimeDir=path.resolve(options.runtimeDir||positionals[0]||process.env.SAND_SMOKE_RUNTIME_DIR||path.join(root,'runtime/dsh'));
  options.reportPath=path.resolve(options.reportPath||positionals[1]||process.env.SAND_SMOKE_REPORT_PATH||path.join(root,`artifacts/dsh-person-profile${options.checkOnly?'.check':''}.json`));
  return options;
}
const options=argumentsFor(process.argv.slice(2));
const observer='profile-fixture-observer',speaker='profile-fixture-contact';
const fixtureKey='local-profile-fixture-not-a-real-key';
const profileText='Synthetic profile fixture: prefers concise technical responses.';
const profileNames=['Fixture teacher','Fixture contact'];
const visibleTexts={one:'Synthetic profile recorded.',two:'Synthetic stored profile read in a new run.'};
const sourceFiles=['tests/dsh-person-profile.integration.mjs','src/runtime/dsh-runtime.mjs','src/core/person-profile-store.mjs','src/core/person-profile-tool.mjs','src/core/person-profile-host.mjs','src/core/person-profile-recall.mjs','plugins/suna-dsh/index.mjs','plugins/suna-dsh/package.json'];
const hash=value=>createHash('sha256').update(value).digest('hex');
const textContent=value=>typeof value==='string'?value:Array.isArray(value)?value.map(item=>item?.text??'').join(''):JSON.stringify(value??'');
const report={checkedAt:new Date().toISOString(),mode:options.checkOnly?'check-only':'integration',status:'not-completed',passed:false,preflightPassed:false,integrationPassed:null,
  runtimeStartAttempted:false,runtimeProcessStarted:false,actualDshRunExecuted:false,realDshPluginExecution:false,
  modelProtocolFixture:true,fixtureEndpointLoopbackOnly:true,realProviderAccountsTested:false,paidModelCredentialsUsed:false,realQqTested:false,
  sendReceiptKind:'local-test-callback',bookOutboxTested:false,productionDataAccessed:false,currentTestApplicationTouched:false,dshSourceModified:false,
  checks:[],sourceHashes:{},sourceHashesAfter:{},fixtureRequests:{one:0,two:0,auxiliary:0},wireReceipts:[],toolReceipts:[],visibleReceipts:[],cleanupErrors:[],
  evidence:'Official DSH process and real SUNA plugin tool RPC into production Host/Store modules. Only model outputs and visible-send receipts are local fixtures; no real LLM account, QQ, Book outbox or production profile acceptance.'};
const pass=(name,details={})=>{report.checks.push({name,passed:true,...details});console.log('PASS '+name);};
let temporary,db,store,runtime,model,health,officialCli,officialCliHash,interrupted;
const controllers=new Set(),fixtureErrors=[],events=[],callbackNames=[];
const clean=error=>String(error?.message??error).replaceAll(fixtureKey,'[fixture-key]').replaceAll(temporary??'\0','[temporary]').replaceAll(root,'[project]').replace(/(Bearer\s+|api[_-]?key[=:]\s*)[^\s,]+/ig,'$1[redacted]').slice(0,1500);
const bounded=async(promise,ms,label)=>{
  let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(new Error(`${label} timed out`),{code:'SMOKE_TIMEOUT'})),ms);timer.unref?.();})]);}finally{clearTimeout(timer);}
};
function interrupt(signal){
  interrupted=signal;
  for(const controller of controllers)controller.abort(Object.assign(new Error('Smoke interrupted'),{code:'SMOKE_CANCELLED'}));
  void runtime?.stop().catch(()=>{});model?.closeAllConnections();
}
const onInterrupt=()=>interrupt('SIGINT'),onTerminate=()=>interrupt('SIGTERM');
process.once('SIGINT',onInterrupt);process.once('SIGTERM',onTerminate);

function hostRun(phase){
  const controller=new AbortController();controllers.add(controller);let active=true;
  const conversation={id:`profile-conversation-${phase}`,channel:'onebot',kind:'group',participantIds:[observer],channelTarget:{platform:'qq',accountId:`fixture-account-${phase}`}};
  const trigger={id:`profile-message-${phase}`,conversationId:conversation.id,role:'user',createdAt:'2026-11-02T00:00:00.000Z',sender:{type:'human',id:speaker,name:'Fixture contact'},text:`PROFILE_FIXTURE_RUN_${phase.toUpperCase()}`};
  const assertCurrent=()=>{if(!active||controller.signal.aborted)throw Object.assign(new Error('Fixture Host run expired'),{code:'RUN_CANCELLED'});};
  const port=createRunPersonProfile({store,characterId:observer,trigger,conversation,runId:`profile-host-run-${phase}`,signal:controller.signal,assertCurrent,findCharacter:id=>id===observer?{id}:null});
  assert(port,'real Host must admit the trusted fixture speaker');
  return {port,projection:projectPersonProfile(port),trigger,conversation,controller,assertCurrent,retire(){active=false;controllers.delete(controller);controller.abort();}};
}

function createFixture(){
  return http.createServer(async(req,res)=>{
    try{
      assert.equal(req.method,'POST');assert.match(new URL(req.url,'http://127.0.0.1').pathname,/\/chat\/completions$/);
      const chunks=[];let bytes=0;for await(const chunk of req){bytes+=chunk.length;assert(bytes<=2*1024*1024,'fixture body limit exceeded');chunks.push(chunk);}
      const body=JSON.parse(Buffer.concat(chunks).toString());
      const names=body.tools?.map(tool=>tool.function?.name)??[];
      let call;
      if(names.includes('send_message')){
        assert.deepEqual([...names].sort(),['add_user_profile','send_message']);
        const profileSchema=body.tools.find(tool=>tool.function.name==='add_user_profile').function.parameters;
        assert.deepEqual(profileSchema,ADD_USER_PROFILE_PARAMETERS,'actual SDK wire profile schema must match Core');
        assert.equal(profileSchema.additionalProperties,false);assert.deepEqual(Object.keys(profileSchema.properties).sort(),['action','profile','addressNames'].sort());
        const userInput=(body.messages??[]).filter(message=>message.role==='user').map(message=>textContent(message.content)).reverse().find(value=>/PROFILE_FIXTURE_RUN_(ONE|TWO)/.test(value));
        const phase=userInput?.includes('PROFILE_FIXTURE_RUN_TWO')?'two':userInput?.includes('PROFILE_FIXTURE_RUN_ONE')?'one':null;
        assert(phase,'fixture only serves explicit synthetic Host runs');
        const step=++report.fixtureRequests[phase],receipts=(body.messages??[]).filter(message=>message.role==='tool');
        report.wireReceipts.push({phase,step,receiptCount:receipts.length});
        if(phase==='one'){
          assert(step<=3,'terminal send must finish this run without another model request');
          if(step===1){
            assert.equal(store.list({characterId:observer}).total,0);
            call=['add_user_profile',{action:'record',profile:'Foreign subject must never be saved.',subject:{kind:'human',platform:'qq',id:'foreign-contact'},characterId:'foreign-observer'}];
          }else if(step===2){
            assert(receipts.length>=1,'invalid identity selection must produce an actual tool result');
            assert.equal(store.list({characterId:observer}).total,0,'invalid identity selector must not write any profile');
            call=['add_user_profile',{action:'record',profile:profileText,addressNames:profileNames}];
          }else{
            assert(receipts.some(message=>{const value=textContent(message.content);return /"action"\s*:\s*"record"/.test(value)&&/"recorded"\s*:\s*true/.test(value);}),'next SDK step must see the successful nonterminal Host profile receipt');
            const items=store.list({characterId:observer}).items;assert.equal(items.length,1);assert.equal(items[0].subject.id,speaker);assert.equal(items[0].profile,profileText);
            call=['send_message',{content:visibleTexts.one,terminate:true}];
          }
        }else{
          assert.equal(step,1,'the second optional-profile run needs only its final send');
          const system=(body.messages??[]).filter(message=>['system','developer'].includes(message.role)).map(message=>textContent(message.content)).join('\n');
          assert.doesNotMatch(system,/<suna_person_profile>/);
          const match=userInput.match(/<suna_person_profile>\s*(.*?)\s*<\/suna_person_profile>/s);assert(match,'new independent DSH context must receive the Host profile block');
          const projection=JSON.parse(match[1]);assert.equal(projection.subject.id,speaker);assert.equal(projection.subject.platform,'qq');assert.equal(projection.profile,profileText);assert.deepEqual(projection.addressNames,profileNames);
          call=['send_message',{content:visibleTexts.two,terminate:true}];
        }
      }else report.fixtureRequests.auxiliary++;
      res.writeHead(200,{'content-type':'text/event-stream'});
      const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:`profile-fixture-${report.fixtureRequests.one}-${report.fixtureRequests.two}`,object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
      if(call){frame({role:'assistant',tool_calls:[{index:0,id:`profile-call-${report.fixtureRequests.one}-${report.fixtureRequests.two}`,type:'function',function:{name:call[0],arguments:JSON.stringify(call[1])}}]});frame({},'tool_calls');}
      else{frame({role:'assistant',content:'Synthetic profile fixture title'});frame({},'stop');}
      res.end('data: [DONE]\n\n');
    }catch(error){fixtureErrors.push(clean(error));if(!res.headersSent)res.writeHead(500,{'content-type':'application/json'});if(!res.writableEnded)res.end(JSON.stringify({error:{message:'Synthetic profile fixture assertion failed'}}));}
  });
}

async function runThroughDsh(phase){
  const context=hostRun(phase);
  try{
    const initial=JSON.parse(context.projection);assert.equal(initial.subject.id,speaker);assert.equal(initial.profile,phase==='one'?null:profileText);
    const result=await bounded(runtime.run({
      contextId:`profile-fixture:${observer}:${phase}`,character:{id:observer,name:'Fixture observer'},conversation:context.conversation,
      prompt:'Synthetic integration only. Use the declared tools. Profile decisions are optional and nonterminal; send_message is the visible final reply.',
      inputPrompt:withPersonProfileContext(context.trigger.text,context.projection),messages:[context.trigger],testMode:true,workspace:path.join(temporary,'workspaces',phase),signal:context.controller.signal,authority:{isOwner:false},maxSteps:8,
      terminalTools:['send_message'],toolDefinitions:[{name:'add_user_profile',parameters:ADD_USER_PROFILE_PARAMETERS,description:ADD_USER_PROFILE_DESCRIPTION,terminate:false},{name:'send_message',parameters:toolSchemas.send_message.parameters,description:toolSchemas.send_message.description,terminate:true}],
      tools:{
        add_user_profile:async(args,execution)=>{context.assertCurrent();assert.equal(execution.authorityRestricted,false);callbackNames.push({phase,name:'add_user_profile',fields:Object.keys(args)});return context.port.execute(args);},
        send_message:async(args,execution)=>{
          context.assertCurrent();assert.equal(execution.authorityRestricted,false);assert.equal(args.content,visibleTexts[phase]);assert.equal(context.port.current().profile,profileText);
          assert.equal(context.port.decisionResolved(),phase==='one','a missing optional profile decision cannot prevent the second reply');
          const receipt={ok:true,status:'completed',messageId:`local-test-visible-${phase}`,terminate:true};report.visibleReceipts.push({phase,messageId:receipt.messageId,contentSha256:hash(args.content),receiptKind:'local-test-callback'});callbackNames.push({phase,name:'send_message'});return receipt;
        },
      },onEvent:event=>{if(['tool-receipt','tool-result','started','input-admitted'].includes(event.type))events.push({phase,type:event.type,name:event.name,terminate:event.terminate,isError:event.isError});},
    }),45000,`DSH ${phase} run`);
    assert.equal(result.status,'completed');return {status:result.status,sessionId:result.sessionId};
  }finally{context.retire();}
}

try{
  assert(Number(process.versions.node.split('.')[0])>=24,'Node 24+ required');
  for(const file of sourceFiles)report.sourceHashes[file]=hash(await readFile(path.join(root,file)));
  const pluginMetadata=JSON.parse(await readFile(path.join(root,'plugins/suna-dsh/package.json'),'utf8'));
  assert.ok(pluginMetadata.version);assert.deepEqual(toolSchemas.add_user_profile.parameters,ADD_USER_PROFILE_PARAMETERS);
  report.declaredPluginVersion=pluginMetadata.version;pass('Core and real plugin add_user_profile schemas agree and expose no identity selectors');
  const manifest=JSON.parse(await readFile(path.join(options.runtimeDir,'manifest.json'),'utf8'));
  assert.equal(manifest.name,'@deepseek-ai/dsh');assert.equal(manifest.completeOfficialDistribution,true);assert.equal(manifest.platform,process.platform);assert.equal(manifest.arch,process.arch);
  officialCli=path.join(options.runtimeDir,'node_modules/@deepseek-ai/dsh/lib/bin.js');assert((await stat(path.join(options.runtimeDir,'bin',process.platform==='win32'?'node.exe':'node'))).isFile());officialCliHash=hash(await readFile(officialCli));
  if(manifest.cliSha256)assert.equal(officialCliHash,manifest.cliSha256);
  report.distributionVersion=manifest.version;report.officialCliSha256=officialCliHash;pass('complete official distribution, own Node runtime and unmodified CLI available');
  temporary=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-person-profile-dsh-')));db=new DatabaseSync(path.join(temporary,'profiles.sqlite'));
  store=createPersonProfileStore({db,requireCharacter:id=>assert.equal(id,observer)});report.preflightPassed=true;
  if(options.checkOnly){
    const context=hostRun('check');try{
      assert.equal(JSON.parse(context.projection).profile,null);
      await assert.rejects(context.port.execute({action:'record',profile:'not permitted',subject:{kind:'human',platform:'qq',id:'foreign-contact'}}),{code:'PROFILE_TOOL_INVALID'});
      assert.equal(store.list({characterId:observer}).total,0);assert.equal((await context.port.execute({action:'record',profile:profileText,addressNames:profileNames})).ok,true);
      assert.equal(store.list({characterId:observer}).items[0].subject.id,speaker);
      pass('check-only temporary Host/Store path; no socket, DSH process or real model executed');
    }finally{context.retire();}
    report.status='check-passed-integration-not-run';report.passed=true;
  }else{
    model=createFixture();await new Promise((resolve,reject)=>{model.once('error',reject);model.listen(0,'127.0.0.1',resolve);});
    runtime=createDshRuntime({projectRoot:root,dataDir:path.join(temporary,'runtime'),runtimeDir:options.runtimeDir,pluginDir:path.join(root,'plugins/suna-dsh')});
    await runtime.setModelConfig({provider:'profile-fixture',model:'profile-fixture',baseURL:`http://127.0.0.1:${model.address().port}/v1`,api:'openai-completions',apiKey:fixtureKey});
    report.runtimeStartAttempted=true;health=await bounded(runtime.start(),100000,'official DSH startup');report.runtimeProcessStarted=true;
    assert.equal(health.mode,'bundled');assert.equal(health.pluginVersion,pluginMetadata.version);assert.match(health.version,/^0\.2\./);
    pass('actual isolated official DSH started with real SUNA plugin',{pluginVersion:health.pluginVersion,runtimeVersion:health.version});
    const first=await runThroughDsh('one'),second=await runThroughDsh('two');report.actualDshRunExecuted=true;
    assert.notEqual(first.sessionId,second.sessionId,'independent conversations must not prove storage by reusing old session text');
    assert.equal(report.fixtureRequests.one,3);assert.equal(report.fixtureRequests.two,1);assert.equal(fixtureErrors.length,0,fixtureErrors.join('; '));
    const profileReceipt=events.find(event=>event.phase==='one'&&event.type==='tool-receipt'&&event.name==='add_user_profile'&&event.terminate===false);
    assert(profileReceipt,'actual plugin must report a nonterminal profile receipt');
    for(const phase of ['one','two'])assert(events.some(event=>event.phase===phase&&event.type==='tool-receipt'&&event.name==='send_message'&&event.terminate===true));
    assert.equal(report.visibleReceipts.length,2);assert(!callbackNames.some(value=>value.phase==='two'&&value.name==='add_user_profile'));
    pass('real plugin and Host reject identity selection, persist a bound profile, then perform the final send in the same SDK run',{modelSteps:3,profileNonterminal:true});
    pass('another independent DSH run receives the stored profile across account/conversation boundaries and replies without another profile decision',{modelSteps:1,separateSession:true});
    const items=store.list({characterId:observer}).items;assert.equal(items.length,1);assert.equal(items[0].subject.id,speaker);assert.equal(items[0].source.messageId,'profile-message-one');assert.deepEqual(items[0].addressNames,profileNames);
    assert.equal(store.hasDecision({characterId:observer,subject:items[0].subject,sourceDecisionKey:'profile-host-run-one'}),true);
    db.close();db=undefined;const persisted=new DatabaseSync(path.join(temporary,'profiles.sqlite'),{readOnly:true});
    try{const rows=persisted.prepare('SELECT payload FROM person_profiles').all();assert.equal(rows.length,1);assert.equal(JSON.parse(rows[0].payload).profile,profileText);assert.equal(persisted.prepare('SELECT count(*) n FROM person_profile_decisions').get().n,1);report.persisted={profiles:1,decisions:1,profileSha256:hash(profileText)};}finally{persisted.close();}
    pass('only the intended subject and one successful decision persist after SQLite close');
    report.realDshPluginExecution=true;report.integrationPassed=true;report.passed=true;report.status='passed';
  }
  if(interrupted)throw Object.assign(new Error(`Smoke interrupted by ${interrupted}`),{code:'SMOKE_CANCELLED'});
}catch(error){report.status=options.checkOnly?'check-failed':'failed';report.passed=false;if(!options.checkOnly)report.integrationPassed=false;report.error={code:error.code??error.name,message:clean(error)};process.exitCode=1;console.error(report.error);}
finally{
  for(const controller of controllers)controller.abort();controllers.clear();
  if(runtime){try{await bounded(runtime.close(),20000,'owned runtime cleanup');report.ownedRuntimeClosed=true;}catch(error){report.cleanupErrors.push(clean(error));try{await bounded(runtime.stop(),15000,'owned runtime stop');}catch(stopError){report.cleanupErrors.push(clean(stopError));}}}
  if(model){model.closeAllConnections();if(model.listening)try{await bounded(new Promise(resolve=>model.close(resolve)),5000,'fixture close');}catch(error){report.cleanupErrors.push(clean(error));}report.fixtureClosed=!model.listening;}
  try{db?.close();}catch(error){report.cleanupErrors.push(clean(error));}
  if(temporary)try{await rm(temporary,{recursive:true,force:true});report.temporaryDataRemoved=true;}catch(error){report.cleanupErrors.push(clean(error));}
  report.pluginVersion=health?.pluginVersion??null;report.runtimeVersion=health?.version??null;report.fixtureErrors=fixtureErrors;report.toolReceipts=events.filter(event=>event.type==='tool-receipt');report.callbackNames=callbackNames;
  for(const file of sourceFiles)try{report.sourceHashesAfter[file]=hash(await readFile(path.join(root,file)));}catch(error){report.cleanupErrors.push(clean(error));}
  report.sourceUnchangedDuringRun=JSON.stringify(report.sourceHashes)===JSON.stringify(report.sourceHashesAfter);
  if(officialCli)try{report.officialCliSha256After=hash(await readFile(officialCli));report.officialCliUnchanged=report.officialCliSha256After===officialCliHash;}catch(error){report.cleanupErrors.push(clean(error));}
  if(report.cleanupErrors.length||!report.sourceUnchangedDuringRun||report.officialCliUnchanged===false){report.passed=false;report.status=options.checkOnly?'check-failed':'failed';if(!options.checkOnly)report.integrationPassed=false;process.exitCode=1;}
  process.removeListener('SIGINT',onInterrupt);process.removeListener('SIGTERM',onTerminate);
  await mkdir(path.dirname(options.reportPath),{recursive:true});await writeFile(options.reportPath,JSON.stringify(report,null,2)+'\n',{mode:0o600});
  console.log(`${report.passed?'PASS':'FAIL'} ${report.mode}: ${path.relative(root,options.reportPath)}`);
  if(options.checkOnly)console.log('CHECK ONLY: real DSH/plugin execution was not run.');
}
