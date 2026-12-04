import test from 'node:test';
import assert from 'node:assert/strict';
import {safeSelfieFailure} from '../src/client/selfie-failure.mjs';

for(const code of ['IMAGE_CLI_PARAMETER_UNSUPPORTED','IMAGE_CLI_USAGE_LIMIT'])test('native image failure has actionable non-retry selfie receipt: '+code,()=>{
 const receipt=safeSelfieFailure(code);assert.equal(receipt.error.code,code);assert.equal(receipt.ok,false);assert.equal(receipt.imageAvailable,false);assert.equal(receipt.terminate,false);assert.equal(receipt.error.retryable,false);assert.match(receipt.error.recovery.instructions,/不要自动/);
});

const known=['SELFIE_REFERENCES_MISSING','SELFIE_CATALOG_UNAVAILABLE','SELFIE_REFERENCE_FILE_MISSING','SELFIE_REFERENCES_CHANGED','SELFIE_REFERENCE_CHANGED','SELFIE_SELECTION_INVALID','SELFIE_REWRITE_FAILED','SELFIE_REWRITE_UNAVAILABLE','IMAGE_CANCELLED','IMAGE_TIMEOUT','IMAGE_BUSY','IMAGE_CLI_CONFIGURATION_UNSAFE','IMAGE_CLI_OUTPUT_MISSING','IMAGE_OUTPUT_MISSING','IMAGE_CLI_UNAVAILABLE','IMAGE_CLI_IMAGE_UNAVAILABLE','IMAGE_CLI_AUTH_REQUIRED','IMAGE_CLI_CLOSED','IMAGE_CLI_GENERATION_FAILED','IMAGE_CLI_REFERENCE_MISMATCH','IMAGE_REFERENCE_UNAVAILABLE','IMAGE_REFERENCE_INVALID','IMAGE_REFERENCE_LIMIT','IMAGE_PROVIDER_CHANGED','IMAGE_PROVIDER_UNAVAILABLE'];
for(const code of known)test('static actionable failure receipt: '+code,()=>{
 const value=safeSelfieFailure(code);
 assert.deepEqual(Object.keys(value).sort(),['error','imageAvailable','ok','status','terminate']);
 assert.equal(value.ok,false);assert.equal(value.status,'failed');assert.equal(value.imageAvailable,false);assert.equal(value.terminate,false);
 assert.deepEqual(Object.keys(value.error).sort(),['code','message','recovery','retryable']);assert.equal(value.error.code,code);assert.equal(value.error.retryable,false);
 assert.match(value.error.message,/[一-龥]/);assert.match(value.error.recovery.action,/^[a-z]+(?:-[a-z]+)*$/);assert.match(value.error.recovery.instructions,/[一-龥]/);
 assert.deepEqual(safeSelfieFailure(code,{stage:'SECRET /private/path?token=SECRET'}),value);
 const json=JSON.stringify(value);assert(!json.includes('SECRET'));assert(!json.includes('/private'));assert(!json.includes('token='));
});
test('ENOENT mapping is scoped to the exact pre-generation reference phase',()=>{
 for(const [stage,code] of [['identity-reference','SELFIE_REFERENCE_FILE_MISSING'],['chat-reference','IMAGE_REFERENCE_UNAVAILABLE'],['catalog','SELFIE_CATALOG_UNAVAILABLE']])assert.deepEqual(safeSelfieFailure('ENOENT',{stage}),safeSelfieFailure(code));
 for(const stage of [undefined,'archive','persist','output','generated','identity-reference/archive',' identity-reference','IDENTITY-REFERENCE','/private/identity-reference'])assert.equal(safeSelfieFailure('ENOENT',{stage}),undefined);
});
test('unknown errors and serialized text never become an allowlisted code',()=>{
 for(const code of [undefined,null,42,{},new Error('SELFIE_REFERENCES_MISSING'),'UNKNOWN','__proto__','constructor','toString','SELFIE_REFERENCES_MISSING: SECRET','prefix SELFIE_REFERENCES_MISSING','SELFIE_REFERENCES_MISSING\n','ENOENT: /private/SECRET'])assert.equal(safeSelfieFailure(code),undefined);
});
test('receipts are independent mutable DTOs and cannot poison subsequent static guidance',()=>{
 const value=safeSelfieFailure('SELFIE_REFERENCES_MISSING');value.error.message='SECRET';value.error.recovery.instructions='SECRET';value.error.recovery.action='unsafe';
 const next=safeSelfieFailure('SELFIE_REFERENCES_MISSING');assert(!JSON.stringify(next).includes('SECRET'));assert.equal(next.error.recovery.action,'add-selfie-reference');
});
test('missing reference guidance requires the current character and never automatic generation',()=>{
 assert.match(safeSelfieFailure('SELFIE_REFERENCES_MISSING').error.recovery.instructions,/当前角色/);
 assert.match(safeSelfieFailure('SELFIE_REFERENCE_FILE_MISSING').error.recovery.instructions,/重新上传或替换/);
 assert.match(safeSelfieFailure('IMAGE_CANCELLED').error.recovery.instructions,/不要继续或自动重试/);
 assert.match(safeSelfieFailure('IMAGE_CLI_REFERENCE_MISMATCH').error.recovery.instructions,/不要使用其他角色/);
});

test('reference corruption is actionable only in its actual phase, never confused with archive failures',()=>{for(const code of ['MEDIA_PATH_INVALID','MEDIA_STORE_CORRUPT','MEDIA_FILE_CHANGED','MEDIA_INVALID_IMAGE']){assert.equal(safeSelfieFailure(code,{stage:'identity-reference'}).error.code,'SELFIE_REFERENCE_UNAVAILABLE');assert.equal(safeSelfieFailure(code,{stage:'chat-reference'}).error.code,'IMAGE_REFERENCE_UNAVAILABLE');assert.equal(safeSelfieFailure(code,{stage:'archive'}),undefined);}for(const code of ['SELFIE_PATH_INVALID','SELFIE_CATALOG_INVALID','SELFIE_NOTE_INVALID'])assert.equal(safeSelfieFailure(code,{stage:'catalog'}).error.code,'SELFIE_CATALOG_UNAVAILABLE');});
