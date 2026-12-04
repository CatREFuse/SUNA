import test from 'node:test';
import sharp from 'sharp';
const pixels=await sharp({create:{width:2,height:2,channels:3,background:'#123456'}}).png().toBuffer();
import assert from 'node:assert/strict';
import {prepareRunInput} from '../src/core/run-input-budget.mjs';
import {MESSAGE_IMAGE_LIMITS} from '../src/core/message-image-access.mjs';
import {MESSAGE_IMAGE_LIMITS as TRANSPORT_LIMITS} from '../src/runtime/message-image-contract.mjs';
const url='/media-local/'+ 'a'.repeat(64)+'.png';
const message=(sequence,blocks=[],text='text')=>({id:'m'+sequence,sequence,conversationId:'c',sender:{type:'human',id:'u',name:'user'},text,blocks});
const image=()=>({type:'image',url});
const limits={text:{maxInputTokens:100000,historyMaxTokens:4096,historyMaxMessages:32},images:{...MESSAGE_IMAGE_LIMITS,supported:true,historyCount:2}};
const render=messages=>({prompt:'required rules',inputPrompt:JSON.stringify(messages)});
const measure=({prompt,inputPrompt})=>Buffer.byteLength(prompt+inputPrompt);
function input(messages,overrides={}){const buffers=[];return {buffers,options:{messages,protectedMessageIds:[messages.at(-1).id],limits,render,measure,images:{characterId:'a',conversationId:'c',readStored:async()=>{const data=Buffer.from(pixels);buffers.push(data);return {data,descriptor:{mime:'image/png',width:2,height:2}};}},...overrides}};}

test('18 old images plus a current text trigger prepares only two newest historical images, without changing originals',async()=>{
 const messages=Array.from({length:18},(_,i)=>message(i+1,[image()]));messages.push(message(19));const original=structuredClone(messages),f=input(messages);
 const result=await prepareRunInput(f.options),loaded=await result.messageImageAccess.load();
 assert.equal(loaded.images.length,2);assert.deepEqual(loaded.images.map(x=>x.messageId),['m17','m18']);assert.deepEqual(messages,original);
 assert.ok(result.messages.some(m=>m.blocks.some(b=>b.text==='[历史图片本轮未提供]')));assert.equal(result.messages.at(-1).id,'m19');loaded.images.forEach(x=>x.bytes.fill(0));result.dispose();
});
test('unresolvable image overflow fails and releases partially prepared buffers',async()=>{
 const f=input([message(1,Array.from({length:17},image))]);await assert.rejects(prepareRunInput(f.options),{code:'MESSAGE_IMAGES_TOO_LARGE'});assert.ok(f.buffers.every(buffer=>buffer.every(byte=>byte===0)));
});
test('all claimed sources are protected including old messages beyond historical count cap',async()=>{
 const messages=Array.from({length:40},(_,i)=>message(i+1));const f=input(messages,{protectedMessageIds:['m1','m40'],limits:{...limits,text:{...limits.text,historyMaxMessages:2}}});
 const result=await prepareRunInput(f.options);assert.deepEqual(result.retainedMessageIds,['m1','m38','m39','m40']);result.dispose();
});
test('protected text and mandatory rules reach the runtime even above estimate',async()=>{
 const f=input([message(1,[],'x'.repeat(500))],{limits:{...limits,text:{...limits.text,maxInputTokens:20}}});const result=await prepareRunInput(f.options);assert.ok(result.inputPrompt.includes('x'.repeat(500)));assert.equal(result.prompt,'required rules');result.dispose();
});
test('history text is oldest first and renderer sees exactly the retained collection',async()=>{
 const messages=[message(1,[],'a'.repeat(600)),message(2,[],'b'.repeat(600)),message(3,[],'current')];
 const f=input(messages,{limits:{...limits,text:{...limits.text,maxInputTokens:1100}}});const result=await prepareRunInput(f.options);
 assert.deepEqual(result.retainedMessageIds,['m2','m3']);assert.equal(result.inputPrompt,JSON.stringify(result.messages));assert.ok(!result.inputPrompt.includes('a'.repeat(100)));result.dispose();
});
test('optional context follows retained history and drops oldest summaries one at a time', async () => {
 const messages = [message(1), message(2)];
 const summaries = [['m1', 'A'], ['m2', 'B'], ['m2', 'C'], ['m2', 'D']];
 const attempts = [];
 const {options} = input(messages, {
  images: undefined,
  limits: {...limits, text: {...limits.text, maxInputTokens: 4}},
  projectOptionalContext: retained => summaries
   .filter(([id]) => retained.some(message => message.id === id))
   .map(([, summary]) => summary),
  render: (retained, context) => ({inputPrompt: `${retained.map(message => message.id).join(',')}:${context.join('')}`}),
  measure: ({inputPrompt}) => {
   attempts.push(inputPrompt);
   return Buffer.byteLength(inputPrompt);
  },
 });
 const result = await prepareRunInput(options);
 assert.deepEqual(attempts, ['m1,m2:ABCD', 'm2:BCD', 'm2:CD', 'm2:D']);
 assert.deepEqual(result.retainedMessageIds, ['m2']);
 assert.equal(result.inputPrompt, 'm2:D');
 result.dispose();
});
test('no image model omits old image only and rejects current image honestly',async()=>{
 const low={...limits,images:{...limits.images,supported:false}};
 const f=input([message(1,[image()],'old text'),message(2)],{limits:low});const result=await prepareRunInput(f.options);assert.equal(result.messageImageAccess,undefined);assert.equal(result.messages[0].text,'old text');assert.equal(result.messages[0].blocks[0].type,'text');assert.equal(f.buffers.length,0);result.dispose();
 await assert.rejects(prepareRunInput(input([message(1,[image()])],{limits:low}).options),{code:'model.images.unsupported'});
});
test('invalid or over-side old images are omitted while current-image errors remain failures',async()=>{
 for(const current of [false,true]){let bytes;const f=input(current?[message(1,[image()])]:[message(1,[image()]),message(2)],{images:{characterId:'a',conversationId:'c',readStored:async()=>({data:bytes=Buffer.alloc(4,12),descriptor:{mime:'image/png',width:4097,height:1}})}});
 if(current)await assert.rejects(prepareRunInput(f.options),{code:'MESSAGE_IMAGE_PROCESSING_FAILED'});else{const result=await prepareRunInput(f.options);assert.equal(result.messageImageAccess,undefined);result.dispose();}assert.ok(bytes.every(x=>x===0));}
});
test('image budget protects entire current batch and only spends remaining capacity on history',async()=>{
 const f=input([message(1,[image()]),message(2,[image()]),message(3,[image()])],{protectedMessageIds:['m2','m3'],limits:{...limits,images:{...limits.images,count:2}}});const result=await prepareRunInput(f.options);const loaded=await result.messageImageAccess.load();assert.deepEqual(loaded.images.map(x=>x.messageId),['m2','m3']);loaded.images.forEach(x=>x.bytes.fill(0));result.dispose();
});
test('disposal and abort erase retained bytes; transfer is once and has no JSON pixels',async()=>{
 const f=input([message(1,[image()])]),result=await prepareRunInput(f.options);assert.equal(JSON.stringify(result.messageImageAccess).includes('bytes'),false);result.dispose();assert.ok(f.buffers.every(b=>b.every(x=>x===0)));await assert.rejects(result.messageImageAccess.load());
 const controller=new AbortController(),g=input([message(1,[image()])],{signal:controller.signal}),r=await prepareRunInput(g.options);controller.abort();assert.ok(g.buffers.every(b=>b.every(x=>x===0)));await assert.rejects(r.messageImageAccess.load());
 const h=input([message(1,[image()])]),s=await prepareRunInput(h.options),loaded=await s.messageImageAccess.load();await assert.rejects(s.messageImageAccess.load());assert.ok(loaded.images[0].bytes.some(x=>x));loaded.images[0].bytes.fill(0);s.dispose();
});
test('cancellation during verification wipes successful and late buffers',async()=>{
 const controller=new AbortController();let bytes;const f=input([message(1,[image()])],{signal:controller.signal,images:{characterId:'a',conversationId:'c',readStored:async()=>{controller.abort();return {data:bytes=Buffer.alloc(4,1),descriptor:{mime:'image/png',width:2,height:2}};}}});await assert.rejects(prepareRunInput(f.options));assert.ok(bytes.every(x=>x===0));
});
test('dynamic limits only tighten transport caps and partial current load failure wipes every byte',async()=>{
 const f=input([message(1,[image(),image()])],{limits:{...limits,images:{...limits.images,totalBytes:7}}});await assert.rejects(prepareRunInput(f.options),{code:'MESSAGE_IMAGES_TOO_LARGE'});assert.ok(f.buffers.every(b=>b.every(x=>x===0)));
 const g=input([message(1,Array.from({length:17},image))],{limits:{...limits,images:{...limits.images,count:999}}});await assert.rejects(prepareRunInput(g.options),{code:'MESSAGE_IMAGES_TOO_LARGE'});
 assert.equal(MESSAGE_IMAGE_LIMITS.bytes,TRANSPORT_LIMITS.perImageBytes);for(const k of ['count','totalBytes','side'])assert.equal(MESSAGE_IMAGE_LIMITS[k],TRANSPORT_LIMITS[k]);
});
test('missing claimed sources cannot be marked presented',async()=>{await assert.rejects(prepareRunInput(input([message(1)],{protectedMessageIds:['m1','absent']}).options),{code:'RUN_INPUT_SOURCE_MISSING'});});

test('final measured budget removes the last old image without leaving an empty image lease',async()=>{
 const f=input([message(1,[image()]),message(2)],{measure:({messages})=>messages.length===2?100001:1});const result=await prepareRunInput(f.options);
 assert.deepEqual(result.retainedMessageIds,['m2']);assert.equal(result.messageImageAccess,undefined);assert.ok(f.buffers.every(b=>b.every(x=>x===0)));result.dispose();
});

test('input limit notices use fixed precise text and never echo provider input',async()=>{
 const {runFailureNotice}=await import('../src/core/run-failure-notice.mjs');
 for(const code of ['RUN_INPUT_TOO_LARGE','INPUT_CONTEXT_TOO_LARGE','MESSAGE_IMAGES_TOO_LARGE','MESSAGE_IMAGE_UNAVAILABLE','model.images.unsupported']){const notice=runFailureNotice(new Error('secret fixture input'),code);assert.ok(!notice.includes('secret'));assert.ok(!notice.includes('请稍后重试'));}
});

test('relay-specific cancellation before ownership transfer immediately erases preloaded bytes',async()=>{
 const f=input([message(1,[image()])]),result=await prepareRunInput(f.options),controller=new AbortController();controller.abort();
 await assert.rejects(result.messageImageAccess.load({signal:controller.signal}));assert.ok(f.buffers.every(b=>b.every(x=>x===0)));result.dispose();
});

test('protected image identities are immutable server-only access metadata',async()=>{
 const f=input([message(1,[image()]),message(2,[image()])]),result=await prepareRunInput(f.options),access=result.messageImageAccess;
 assert.deepEqual(access.protectedMessageIds,['m2']);assert.ok(Object.isFrozen(access.protectedMessageIds));assert.throws(()=>access.protectedMessageIds.push('m1'));assert.equal(JSON.stringify(access).includes('protectedMessageIds'),false);result.dispose();
});

test('known model tokens retain exact plain-text mirrors once while a divergent block still costs budget',async()=>{
 const {countTextTokens}=await import('../src/core/text-token-count.mjs');
 const text='杭州天气和周末行程'.repeat(10),cost=countTextTokens(text);
 const run=async block=>prepareRunInput({messages:[{id:'old',text,blocks:[block]},{id:'anchor',text:'新问题'}],protectedMessageIds:['anchor'],
   limits:{text:{maxInputTokens:10000,historyMaxMessages:10,historyMaxTokens:cost,estimation:'o200k_base'}},measure:async()=>1,render:()=>({})});
 assert.deepEqual((await run({type:'text',text})).retainedMessageIds,['old','anchor']);
 assert.deepEqual((await run({type:'text',text:'另一份历史内容'})).retainedMessageIds,['anchor']);
});

test('mixed history charges one exact text mirror and each image, mention and quote block',async()=>{
 const {countTextTokens}=await import('../src/core/text-token-count.mjs');
 const text='杭州天气'.repeat(60),extra=[{type:'image',imageId:'image-1'},{type:'mention',userId:'person-1'},{type:'quote',text:'其他消息'}];
 const total=countTextTokens(text)+countTextTokens(JSON.stringify(extra));
 const run=async (blocks,historyMaxTokens)=>prepareRunInput({messages:[{id:'old',text,blocks},{id:'anchor',text:'问题'}],protectedMessageIds:['anchor'],
  limits:{text:{maxInputTokens:10000,historyMaxMessages:10,historyMaxTokens,estimation:'o200k_base'}},measure:async()=>1,render:()=>({})});
 const mixed=[{type:'text',text:text.slice(0,40)},extra[0],{type:'text',text:text.slice(40)},...extra.slice(1)];
 const retained=await run(mixed,total);
 assert.deepEqual(retained.retainedMessageIds,['old','anchor']);
 assert.deepEqual(retained.messages[0].blocks,mixed);
 assert.deepEqual((await run(mixed,total-1)).retainedMessageIds,['anchor']);
 assert.deepEqual((await run([{type:'text',text:text+'另文'},...extra],total)).retainedMessageIds,['anchor']);
});
