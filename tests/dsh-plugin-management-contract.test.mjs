import test from'node:test';import assert from'node:assert/strict';import{parseDshPluginManagement as parse,isDshPluginManagementRead as read}from'../src/runtime/dsh-plugin-management-contract.mjs';
const binding={targetId:'fixture-target',generation:'fixture-generation',expectedRevision:'fixture-revision',requestId:'fixture-request'};
test('fixed management methods keep reads separate from inspect and mutation',()=>{for(const method of['context','dsh.snapshot'])assert.deepEqual(parse({method,params:{}}),{method,params:{}});assert(read('dsh.configuration'));assert(!read('dsh.inspect'));assert(!read('dsh.cancel'));assert.throws(()=>parse({method:'eval',params:{}}),{code:'DSH_PLUGIN_METHOD_UNSUPPORTED'});assert.deepEqual(parse({method:'dsh.install',params:{...binding,inspectionId:'fixture-inspection'}}).params,binding&&{...binding,inspectionId:'fixture-inspection'})});
test('IPC payload rejects arbitrary headers, commands and selectors; does not run getters',()=>{for(const field of['nativeHeaders','url','command','executable','env','cwd'])assert.throws(()=>parse({method:'dsh.install',params:{...binding,inspectionId:'fixture-inspection',[field]:'forged'}}),{code:'DSH_PLUGIN_INPUT_INVALID'});let called=false;const input={method:'dsh.snapshot'};Object.defineProperty(input,'params',{enumerable:true,get(){called=true;return{}}});assert.throws(()=>parse(input));assert.equal(called,false)});
test('mutation bindings are mandatory, exact booleans are not coerced and inspect rejects URL credentials',()=>{for(const field of Object.keys(binding)){const p={...binding,entryId:'fixture-entry',enabled:true};delete p[field];assert.throws(()=>parse({method:'dsh.plugin-enabled',params:p}),{code:'DSH_PLUGIN_INPUT_INVALID'})}assert.throws(()=>parse({method:'dsh.plugin-enabled',params:{...binding,entryId:'fixture-entry',enabled:'true'}}));for(const spec of['https://user:secret@example.test/plugin.tgz','https://example.test/plugin.tgz?token=secret','plugin; touch /tmp/not-a-command'])assert.throws(()=>parse({method:'dsh.inspect',params:{...binding,spec}}));});
test('config changes preserve typed values, reject prototype paths, duplicate paths, cycles and over-budget data',()=>{const input={method:'dsh.configure',params:{...binding,entryId:'entry',changes:[{op:'set',path:['nested','enabled'],value:false},{op:'unset',path:['token']}]}};assert.deepEqual(parse(input),input);for(const changes of[[{op:'set',path:['__proto__','x'],value:1}],[{op:'set',path:['x'],value:1},{op:'unset',path:['x']}],[{op:'unset',path:['token'],value:'leak'}],[{op:'set',path:['x'],value:'a'.repeat(70000)}]])assert.throws(()=>parse({...input,params:{...input.params,changes}}));const cycle={};cycle.self=cycle;assert.throws(()=>parse({...input,params:{...input.params,changes:[{op:'set',path:['x'],value:cycle}]}}))});

test('array accessors, sparse arrays and custom JSON hooks reject without evaluating user code',()=>{
 let invoked=0;
 const input=changes=>({method:'dsh.configure',params:{targetId:'fixture-target',generation:'fixture-generation',requestId:'fixture-request',expectedRevision:'revision-1',entryId:'entry',changes}});
 const getter=[];Object.defineProperty(getter,'0',{get(){invoked++;return {}},enumerable:true});
 const sparse=new Array(1),custom=[{path:['label'],op:'set',value:'value'}];custom.toJSON=()=>{invoked++;return []};
 for(const changes of [getter,sparse,custom])assert.throws(()=>parse(input(changes)),{code:'DSH_PLUGIN_INPUT_INVALID'});
 const values=[];Object.defineProperty(values,'0',{get(){invoked++;return 'private'},enumerable:true});
 assert.throws(()=>parse(input([{path:['list'],op:'set',value:values}])),{code:'DSH_PLUGIN_INPUT_INVALID'});
 const segments=[];Object.defineProperty(segments,'0',{get(){invoked++;return 'label'},enumerable:true});
 assert.throws(()=>parse(input([{path:segments,op:'set',value:'value'}])),{code:'DSH_PLUGIN_INPUT_INVALID'});
 assert.equal(invoked,0);
});


test('HTTPS Git references preserve their explicit commit or branch while tarball fragments remain invalid',()=>{
 for(const spec of ['https://github.com/owner/repository#main','https://example.invalid/repository.git#0123456789abcdef'])assert.equal(parse({method:'dsh.inspect',params:{...binding,spec}}).params.spec,spec);
 assert.throws(()=>parse({method:'dsh.inspect',params:{...binding,spec:'https://example.invalid/plugin.tgz#token'}}),{code:'DSH_PLUGIN_INPUT_INVALID'});
});
