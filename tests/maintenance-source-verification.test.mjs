import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {verifyMaintenanceSources} from '../scripts/maintenance-source-verification.mjs';
const bytes=Buffer.from('verified source'),hash=createHash('sha256').update(bytes).digest('hex');
test('maintenance rejects missing, wrong-field, empty and malformed manifests before reads',async()=>{
  let reads=0;const read=async()=>{reads++;return bytes;};
  for(const manifest of [null,{}, {hashes:{'a.mjs':hash}},{sourceHashes:{}},{sourceHashes:[]},{sourceHashes:{'a.mjs':'not-sha256'}}])await assert.rejects(verifyMaintenanceSources(manifest,{root:'/project',read}));
  assert.equal(reads,0);
});
test('maintenance requires the exact expected count and rejects mismatches or unsafe paths',async()=>{
  let reads=0;const read=async()=>{reads++;return bytes;};
  await assert.rejects(verifyMaintenanceSources({sourceHashes:{'a.mjs':hash}},{expectedCount:21,root:'/project',read}));assert.equal(reads,0);
  for(const file of ['/outside.mjs','../outside.mjs','nested/../../outside.mjs','nested\\..\\outside.mjs'])await assert.rejects(verifyMaintenanceSources({sourceHashes:{[file]:hash}},{root:'/project',read}));
  assert.equal(reads,0);
  await assert.rejects(verifyMaintenanceSources({sourceHashes:{'a.mjs':'0'.repeat(64)}},{root:'/project',read}),/mismatch/);assert.equal(reads,1);
});
test('maintenance accepts only actual matches from sourceHashes and returns a nonzero count',async()=>{
  const paths=[];const verified=await verifyMaintenanceSources({sourceHashes:{'src/a.mjs':hash}},{expectedCount:1,root:'/project',read:async file=>{paths.push(file);return bytes;}});
  assert.deepEqual(paths,['/project/src/a.mjs']);assert.deepEqual(verified,{sourceHashCount:1,sourceHashesVerified:true});
});
