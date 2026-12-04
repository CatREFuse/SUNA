import test from 'node:test';
import assert from 'node:assert/strict';
import {cleanupDiagnostic,postRunControl} from '../plugins/suna-dsh/ephemeral-control.mjs';

for(const [reason,fetchImpl,extra] of [
  ['http', async()=>new Response('sensitive body', {status:503}), {status:503}],
  ['timeout', async()=>{throw new DOMException('sensitive URL','TimeoutError');}, {}],
  ['transport', async()=>{throw new TypeError('sensitive URL');}, {}]
])test('end control reports only allowlisted '+reason+' metadata',async()=>{
  await assert.rejects(postRunControl(fetchImpl,'http://127.0.0.1:1','private token','end',{}),error=>{
    assert.deepEqual(cleanupDiagnostic(error),{operation:'end',reason,...extra});
    assert.doesNotMatch(error.message,/sensitive|private/);
    return true;
  });
});
