import test from 'node:test';
import assert from 'node:assert/strict';
import {installModelRecovery,modelFailureCode,safeRecovery,failedToolReceipt,isBridgeFailure} from '../plugins/suna-dsh/model-recovery.mjs';
import {runFailureNotice} from '../src/core/run-failure-notice.mjs';
test('configuration and unsupported model input failures preserve their real cause',async()=>{
 for(const code of ['NO_ADAPTER','UNKNOWN_PROVIDER','UNKNOWN_MODEL','MODEL_NOT_FOUND','UNSUPPORTED_OPTION','UNSUPPORTED_CONTENT']){
  const h=harness();
  await h.hooks.get('agent/request-error')({failure:{code,message:'private-provider-detail'},signal:new AbortController().signal},()=>assert.fail());
  assert.deepEqual(h.recovery.failure({errored:true}),{code});
  assert.ok(isBridgeFailure(code));
  assert.doesNotMatch(runFailureNotice({},code),/尚未连接|private-provider-detail/);
 }
 assert.match(runFailureNotice({},'RUNTIME_UNAVAILABLE'),/尚未连接/);
});
function harness(options={}){const hooks=new Map(),events=[],delays=[],run={};const recovery=installModelRecovery({on:(name,fn,opts)=>{hooks.set(name,fn);if(name==='agent/request-error')assert.equal(opts.prepend,true);}},{run,push:(...value)=>events.push(value),sleep:async ms=>delays.push(ms),...options});return {hooks,events,delays,run,recovery};}
test('one step owns two retries at 1s/3s without delegating default retry',async()=>{const h=harness(),signal=new AbortController().signal,p={turn:1,step:2,signal,failure:{code:'SERVER',status:503}},next=()=>assert.fail('default retry must not run');assert.deepEqual(await h.hooks.get('agent/request-error')(p,next),{kind:'retry'});assert.deepEqual(await h.hooks.get('agent/request-error')(p,next),{kind:'retry'});assert.equal(await h.hooks.get('agent/request-error')(p,next),undefined);assert.deepEqual(h.delays,[1000,3000]);assert.deepEqual(h.recovery.failure({errored:true}),{code:'MODEL_RETRY_EXHAUSTED',recovery:{retryCount:2,maxRetries:2,causeCode:'SERVER'}});assert.deepEqual(await h.hooks.get('agent/request-error')({...p,step:3},next),{kind:'retry'});});
test('auth and balance do not retry; context/image recover through official hook',async()=>{for(const status of [401,403,402]){const h=harness();await h.hooks.get('agent/request-error')({failure:{status},signal:new AbortController().signal},()=>assert.fail());assert.equal(h.delays.length,0);assert.equal(h.recovery.failure({errored:true}).code,status===402?'INSUFFICIENT_BALANCE':'AUTH_REQUIRED');}for(const code of ['CONTEXT_WINDOW_EXCEEDED','IMAGE_OFFLOAD_REQUIRED']){const h=harness();assert.equal(await h.hooks.get('agent/request-error')({failure:{code},signal:new AbortController().signal},()=>17),17);}});
test('aborted user signal does not retry or supplement',async()=>{const h=harness(),c=new AbortController();c.abort();await h.hooks.get('agent/request-error')({failure:{code:'SERVER'},signal:c.signal},()=>assert.fail());h.hooks.get('agent/turn-stopping')({signal:c.signal,agent:{steer:()=>assert.fail()}});assert.equal(h.events.length,0);});
test('missing final send gets exactly one steer; silence and terminal send get none',()=>{for(const name of ['send_message','no_reply',null]){const h=harness();let n=0;const payload={signal:new AbortController().signal,agent:{steer:()=>n++}};if(name)h.recovery.receipt(name,{ok:true},true);h.hooks.get('agent/turn-stopping')(payload);h.hooks.get('agent/turn-stopping')(payload);assert.equal(n,name?0:1);assert.equal(h.recovery.failure()?.code,name?undefined:'NO_VISIBLE_OUTPUT');}});
test('nonreply probe is never steered and tool errors do not include exception text',()=>{const h=harness({canReply:false});h.hooks.get('agent/turn-stopping')({signal:new AbortController().signal,agent:{steer:()=>assert.fail()}});assert.equal(h.recovery.failure(),undefined);assert.deepEqual(failedToolReceipt(Object.assign(Error('Bearer private/path'),{code:'denied'})),{ok:false,error:{code:'TOOL_EXECUTION_FAILED',message:'工具执行失败。'},terminate:false});assert.equal(failedToolReceipt({code:'secret/query?token'}).error.code,'TOOL_EXECUTION_FAILED');});
test('structured metadata rejects forged or out of bound recovery',()=>{assert.equal(modelFailureCode({code:'private key'}),'MODEL_ERROR');assert.equal(safeRecovery({retryCount:3,maxRetries:2,causeCode:'SERVER'}),undefined);assert.equal(safeRecovery({retryCount:0,maxRetries:2,causeCode:'secret'}),undefined);assert.deepEqual(safeRecovery({retryCount:1,maxRetries:2,causeCode:'TIMEOUT',secret:'never'}),{retryCount:1,maxRetries:2,causeCode:'TIMEOUT'});});

test('402 classification only uses verified leading transport status, and unknown codes stay unknown',()=>{for(const message of ['402: {"message":"fixture"}','402 fixture','OpenAI API error (402): fixture'])assert.equal(modelFailureCode({code:'INVALID_REQUEST',message}),'INSUFFICIENT_BALANCE');for(const message of ['error includes 402 somewhere','query OpenAI API error (402): fixture','4020 wrong status'])assert.equal(modelFailureCode({message}),'MODEL_ERROR');});
test('explicit progress leaves a final reply outstanding, while omitted termination retains legacy behavior',()=>{
  const h=harness(),steers=[];
  const stop=()=>h.hooks.get('agent/turn-stopping')({signal:new AbortController().signal,agent:{steer:input=>steers.push(input)}});
  h.recovery.receipt('send_message',{status:'accepted',terminate:false},false);
  h.recovery.receipt('suna_webserach',{results:[{content:'fixture result'}]},false);
  stop();
  assert.equal(steers.length,1);
  h.recovery.receipt('send_message',{status:'accepted',terminate:true},true);
  stop();
  assert.equal(steers.length,1);
  assert.equal(h.recovery.failure(),undefined);
  const legacy=harness();
  legacy.recovery.receipt('send_message',{status:'accepted'},false);
  assert.equal(legacy.recovery.failure(),undefined);
});
test('uncertain send receipt blocks a second send',()=>{
  for(const value of [{status:'pending'},{ok:false,error:{code:'DELIVERY_UNCERTAIN'}}]){
    const h=harness();h.recovery.receipt('send_message',value,false);
    h.hooks.get('agent/turn-stopping')({signal:new AbortController().signal,agent:{steer:()=>assert.fail()}});
    assert.equal(h.recovery.failure().code,'DELIVERY_UNCERTAIN');
  }
});


test('known image/selfie failures retain only allowlisted codes and fixed Chinese explanations',()=>{
 for(const code of ['SELFIE_REFERENCES_MISSING','SELFIE_REWRITE_FAILED','IMAGE_CLI_CONFIGURATION_UNSAFE','IMAGE_CLI_OUTPUT_MISSING','IMAGE_BUSY','IMAGE_CANCELLED','IMAGE_TIMEOUT','IMAGE_CLI_AUTH_REQUIRED','IMAGE_CLI_PARAMETER_UNSUPPORTED','IMAGE_CLI_USAGE_LIMIT']){
  const structured=failedToolReceipt(Object.assign(Error('SECRET https://private/path?token=SECRET'),{code}));
  assert.equal(structured.error.code,code);assert.notEqual(structured.error.message,'工具执行失败。');assert.match(structured.error.message,/[一-龥]/);assert.equal(structured.terminate,false);
  for(const message of [code,code+': SECRET https://private/path?token=SECRET',code+':\nSECRET']){
   const serialized=failedToolReceipt(Error(message));assert.deepEqual(serialized,structured);assert(!JSON.stringify(serialized).includes('SECRET'));assert(!JSON.stringify(serialized).includes('/private'));
  }
 }
});
test('serialized failure recognition rejects middle codes, extended tokens and unsafe delimiters',()=>{
 const generic={ok:false,error:{code:'TOOL_EXECUTION_FAILED',message:'工具执行失败。'},terminate:false};
 for(const message of ['prefix SELFIE_REFERENCES_MISSING: SECRET','Error: SELFIE_REFERENCES_MISSING: SECRET',' SELFIE_REFERENCES_MISSING','SELFIE_REFERENCES_MISSING_SUFFIX: SECRET','SELFIE_REFERENCES_MISSING\n','SELFIE_REFERENCES_MISSING\r','SELFIE_REFERENCES_MISSING\0: SECRET','SELFIE_REFERENCES_MISSING：SECRET','SELFIE_REFERENCES_MISSING /private/secret','UNKNOWN_IMAGE_ERROR: SECRET','__proto__: SECRET','constructor: SECRET','toString: SECRET'])assert.deepEqual(failedToolReceipt(Error(message)),generic,message);
 for(const code of ['SELFIE_REFERENCES_MISSING: SECRET','IMAGE_BUSY_SUFFIX','__proto__','UNKNOWN_IMAGE_ERROR',null,123])assert.deepEqual(failedToolReceipt({code,message:'SECRET'}),generic);
 for(const value of [null,undefined,'SELFIE_REFERENCES_MISSING',Object.defineProperty({},'code',{get(){throw Error('SECRET')}})])assert.deepEqual(failedToolReceipt(value),generic);
});
test('an exact structured error code takes priority over a conflicting serialized message',()=>{
 assert.deepEqual(failedToolReceipt({code:'IMAGE_CANCELLED',message:'IMAGE_BUSY: SECRET'}),failedToolReceipt({code:'IMAGE_CANCELLED'}));
});

test('exception fields are snapshotted once so changing accessors cannot leak arbitrary codes',()=>{
 let reads=0;const error={get code(){return ++reads===1?'IMAGE_BUSY':'SECRET'}};
 assert.deepEqual(failedToolReceipt(error),failedToolReceipt({code:'IMAGE_BUSY'}));assert.equal(reads,1);
 let messageReads=0;assert.deepEqual(failedToolReceipt({get message(){return ++messageReads===1?'IMAGE_BUSY: SECRET':'SECRET'}}),failedToolReceipt({code:'IMAGE_BUSY'}));assert.equal(messageReads,1);
});

test('local character capture failures retain fixed cause and next step without exception details',()=>{for(const code of ['SELFIE_UNAVAILABLE','SELFIE_RENDER_REQUIRED','SELFIE_SOURCE_MISMATCH']){const receipt=failedToolReceipt(Error(code+': PRIVATE /local/file token=SECRET'));assert.equal(receipt.error.code,code);assert.match(receipt.error.message,/形象|截图/);assert(!JSON.stringify(receipt).includes('PRIVATE'));assert(!JSON.stringify(receipt).includes('SECRET'));assert.equal(receipt.terminate,false);}});

test('Client permission, availability and toolchain receipts keep exact codes without exception fields',()=>{
 const copies={
  'permission.denied':'当前角色或会话无权使用此工具。',
  'tool.disabled':'此工具已停用或当前不可用。',
  TOOLCHAIN_INVALID:'本机工具配置未通过安全校验。请检查已安装的工具组件。',
  DEVELOPMENT_BACKEND_UNAVAILABLE:'本机找不到指定的开发工具。',
  AGY_AUTH_REQUIRED:'没有可用的 Antigravity 登录或已配置的 Gemini 模型服务。请在模型服务里配置 Google Generative AI。',
  AGY_MODEL_SELECTION_REQUIRED:'请为本次 agy 任务指定已配置的 Gemini 模型。若名称重复，请同时指定供应商。',
  DEVELOPMENT_COMMAND_FAILED:'指定开发工具的项目命令失败，请检查命令退出码。',
  DEVELOPMENT_BACKEND_LOCAL_SERVICE_REQUIRED:'指定开发工具所需的本机服务未能在当前隔离环境中启动。',
  DEVELOPMENT_BACKEND_PROVIDER_REQUIRED:'指定开发工具需要兼容的已配置模型服务。',
  DEVELOPMENT_SANDBOX_UNAVAILABLE:'指定开发工具的隔离运行环境未能启动。',
  DEVELOPMENT_TOOLCHAIN_UNAVAILABLE:'指定开发工具缺少可用的 Node 或工具链。',
  DEVELOPMENT_PROTOCOL_FAILED:'指定开发工具未返回可确认的执行回执。',
 };
 for(const [code,message] of Object.entries(copies)){
  const expected={ok:false,error:{code,message},terminate:false};
  const structured=Object.assign(new Error('PRIVATE_DETAIL'),{code,detail:'PRIVATE_DETAIL'});
  assert.deepEqual(failedToolReceipt(structured),expected);
  assert.deepEqual(failedToolReceipt(new Error(code)),expected);
  assert.deepEqual(failedToolReceipt(new Error(code+': PRIVATE_DETAIL')),expected);
  assert.deepEqual(failedToolReceipt(new Error('prefix '+code+': PRIVATE_DETAIL')),failedToolReceipt());
 }
 assert.deepEqual(failedToolReceipt({code:'PRIVATE_DETAIL',message:'PRIVATE_DETAIL'}),failedToolReceipt());
});

test('accepted background image receipts satisfy the original reply obligation',()=>{
  for(const name of ['suna_generate_image','suna_selfie']){
    for(const [value,terminate,silent] of [[{status:'accepted',taskId:'t'},true,true],[{ok:true},false,false],[{status:'failed',taskId:'t'},true,false]]){
      const h=harness();h.recovery.receipt(name,value,terminate);
      assert.equal(h.recovery.failure()?.code,silent?undefined:'NO_VISIBLE_OUTPUT');
    }
  }
});

test('QQ source failures keep actionable public codes across RPC without leaking a signed URL',()=>{
 for(const code of ['CHANNEL_SOURCE_UNAVAILABLE','CHANNEL_SOURCE_NOT_FOUND','CHANNEL_SOURCE_INCOMPLETE','CHANNEL_SOURCE_DENIED','CHANNEL_SOURCE_BUSY','CHANNEL_SOURCE_HTTP','CHANNEL_SOURCE_INVALID']){
  const receipt=failedToolReceipt(new Error(code+': https://private.test/file?ticket=PRIVATE'));
  assert.equal(receipt.error.code,code);
  assert.equal(receipt.terminate,false);
  assert(!JSON.stringify(receipt).includes('PRIVATE'));
 }
 assert.match(failedToolReceipt({code:'CHANNEL_SOURCE_UNAVAILABLE'}).error.message,/重新列出/);
});

test('invalid reply XML is a nonterminal format failure with no delivery uncertainty',()=>{
  const logical=harness();
  const receipt=failedToolReceipt(Object.assign(new Error('PRIVATE_REPLY_TEXT'),{code:'INVALID_MESSAGE_XML'}));
  assert.equal(receipt.error.code,'INVALID_MESSAGE_XML');
  assert.match(receipt.error.message,/&lt; 与 &gt;/);
  assert.doesNotMatch(JSON.stringify(receipt),/PRIVATE_REPLY_TEXT/);
  assert.equal(receipt.terminate,false);
  logical.recovery.receipt('send_message',receipt,false);
  assert.equal(logical.run.deliveryUncertain,undefined);
  logical.recovery.receipt('send_message',{status:'accepted',terminate:true},true);
  assert.equal(logical.recovery.failure(),undefined);
});


test('known SSH failures preserve only the exact public code and fixed text across Client and Bridge',()=>{
  const publicErrors={
    DEVELOPMENT_SSH_NOT_CONFIGURED:'尚未登记开发 SSH 目标，请由本机操作者选择该 SSH 别名。',
    DEVELOPMENT_SSH_TARGET_UNKNOWN:'此 SSH 别名尚未登记，请由本机操作者选择该别名。',
    DEVELOPMENT_SSH_CONFIG_INVALID:'本机 SSH 配置或身份文件未通过归属、位置或权限校验。',
    DEVELOPMENT_SSH_COMMAND_DENIED:'此命令不在该 SSH 目标的允许命令内。',
    DEVELOPMENT_SSH_HOST_ALIAS_UNAVAILABLE:'本机未能解析已选择的 SSH 别名或读取其配置。',
    DEVELOPMENT_SSH_HOST_ALIAS_UNSUPPORTED:'此 SSH 别名使用了当前无法转接的本机选项。',
    DEVELOPMENT_SSH_HOST_ALIAS_UNPINNED:'此 SSH 别名没有可复用的已核验主机公钥。',
  };
  const detail='SSH_PRIVATE_FIXTURE /private/key token=SECRET';
  for(const [code,message] of Object.entries(publicErrors)){
    const expected={ok:false,error:{code,message},terminate:false};
    const thrown=Object.assign(new Error(detail),{code,detail});
    const clientReceipt=failedToolReceipt(thrown);
    assert.deepEqual(clientReceipt,expected);
    const wire=JSON.parse(JSON.stringify({error:clientReceipt.error.code}));
    assert.deepEqual(failedToolReceipt(new Error(wire.error)),expected);
    assert.deepEqual(failedToolReceipt(new Error(code+': '+detail)),expected);
    assert.doesNotMatch(JSON.stringify(clientReceipt),/SSH_PRIVATE_FIXTURE|\/private\/key|SECRET/);
  }
  for(const code of ['DEVELOPMENT_SSH_UNKNOWN','DEVELOPMENT_SSH_NOT_CONFIGURED_DETAIL']){
    const generic=failedToolReceipt();
    assert.deepEqual(failedToolReceipt({code,message:detail}),generic);
    assert.deepEqual(failedToolReceipt(new Error(code+': '+detail)),generic);
  }
});
