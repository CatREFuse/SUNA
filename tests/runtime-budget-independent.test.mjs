import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {estimateRequestTokens} from '../plugins/suna-dsh/final-context-budget.mjs';

test('independent runtime budget: repeated object references cost the same as their actual serialized wire',()=>{
  const schema={type:'string',description:'described '.repeat(50)},message={role:'user',content:'repeat '.repeat(1400)};
  const input={messages:[message,message],tools:[{parameters:{properties:{one:schema,two:schema}}}]};
  assert.equal(estimateRequestTokens(input),estimateRequestTokens(JSON.parse(JSON.stringify(input))));
});

test('independent runtime budget: queued TTUF current input is protected without requiring a nonexistent chat-message row',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'budget-ttuf-independent-'));let requests=0,prepared;
  const book=createBookService({dataDir,runtime:{run:async request=>{
    requests++;
    prepared=await request.prepareInput({limits:{text:{maxInputTokens:1000000,historyMaxMessages:0,historyMaxTokens:0},images:{supported:false}},measure:()=>1,signal:request.signal});
    assert.ok(prepared.inputPrompt.includes('isolated queued task'));
    await request.tools.no_reply({reason:'isolated fixture'});return {};
  }}});
  book.setSettings({developerMode:true,background:{enabled:false},toneEnabled:false});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  const original=book.snapshot().messages;
  await book.sendPluginTTM({pluginId:'suna-independent',characterId:'aiko',conversationId:'welcome',content:'isolated queued task',deliveryId:'one',mode:'queue'});
  for(let i=0;i<100;i++){if(book.snapshot().runs.some(run=>!['queued','running'].includes(run.status)))break;await new Promise(resolve=>setTimeout(resolve,5));}
  const run=book.snapshot().runs[0];assert.equal(requests,1);assert.equal(run.status,'silent',run.code);
  assert.deepEqual(book.snapshot().messages,original);
  assert.ok(prepared);
});
