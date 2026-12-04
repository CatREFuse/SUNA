import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {readModelJson,modelJsonBody} from '../plugins/suna-dsh/json-transport.mjs';

test('streaming JSON handles split escapes, unicode, duplicate keys and sparse arrays',async()=>{
  const array=Array(4);array[2]='test';
  const value={s:'a'.repeat(65535)+'😀\\\"\n文\ud800',array,nested:[{},false,3e-5,null]};
  const body=modelJsonBody(value);
  assert.equal(body.duplex,'half');
  assert.deepEqual(await readModelJson(body.body),JSON.parse(JSON.stringify(value)));
  const bytes=Buffer.from('{"__proto__":{"a":true},"x":false,"x":[{"文":"a\\u1234\\\"😀"}]}');
  assert.deepEqual(await readModelJson(Readable.from(Array.from(bytes,n=>Buffer.from([n])))),JSON.parse(bytes));
  assert.equal({}.a,undefined);
});
test('malformed streamed input is rejected without echoing private values',async()=>{
  for(const sample of ['{"secret":"private\\z"}','{"a":}', '[1,]','{}{}','[1e]','[truefalse]','{"x":"\\u32','{}"x"']){
    await assert.rejects(readModelJson(Readable.from([sample])),{message:'Invalid JSON request',status:400});
  }
});
