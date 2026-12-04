import test from 'node:test';
import assert from 'node:assert/strict';
import {inputBudgetFromModel,estimateRequestTokens} from '../plugins/suna-dsh/final-context-budget.mjs';
test('model declaration budgets reserve actual output plus safety margin and never claim fallback is catalog',()=>{
 const known=inputBudgetFromModel({contextWindow:10000,maxTokens:2000,imageInput:true});assert.equal(known.text.maxInputTokens,6976);assert.equal(known.images.supported,true);assert.equal(known.text.historyMaxTokens,4096);
 const unknown=inputBudgetFromModel();assert.equal(unknown.text.capacitySource,'conservative-fallback');assert.equal(unknown.text.contextWindowTokens,32768);assert.equal(unknown.images.limitSource,'client-transport');
});
test('full estimate includes system, tools and output framing but image data is visual not base64 tokens',()=>{
 assert(estimateRequestTokens({messages:[{role:'system',content:'守则'}],tools:[{description:'x'.repeat(2000)}]})>2000);
 const first=estimateRequestTokens({type:'input_image',image_url:'data:image/png;base64,'+'A'.repeat(99999)},{resolveImageDimensions:()=>({width:512,height:512})});assert(first<2000);assert(estimateRequestTokens({type:'input_image',image_url:'data:image/png;base64,ABC'})>first);
});
test('shared objects count at every wire position while cycles fail closed',()=>{
 const message={role:'user',content:'x'.repeat(10000)},request={messages:[message,message]};
 assert.equal(estimateRequestTokens(request),estimateRequestTokens(JSON.parse(JSON.stringify(request))));
 assert(estimateRequestTokens(request)>20000);
 const cycle={};cycle.self=cycle;assert.equal(estimateRequestTokens(cycle),Infinity);
});
for(const [name,dimensions,expected] of [
  ['six tool results',[[800,1182],[800,1131],[800,1000],[800,889],[800,1124],[800,1129]],14336],
  ['five tool results',[[800,450],[800,450],[800,450],[800,450],[960,700]],8192],
]){
  test(name+' use the dimensions on each DSH attachment',()=>{
    const content=dimensions.map(([width,height])=>({type:'image',attachment:{id:'asset',width,height}}));
    const metrics={};
    estimateRequestTokens({role:'tool',content},{metrics});
    assert.equal(metrics.visualTokens,expected);
    assert.equal(metrics.unknownImageCount,0);
    assert.equal(metrics.imageCount,content.length);
    const unknown={};
    estimateRequestTokens({type:'image',attachment:{width:800}},{metrics:unknown});
    assert.equal(unknown.visualTokens,17408);
    assert.equal(unknown.unknownImageCount,1);
  });
}
test('known native model text uses its tokenizer, unknown IDs and custom routes keep the fallback',()=>{
  const known=inputBudgetFromModel({}, {provider:'suna-openai',model:'gpt-4o'}).text;
  assert.equal(known.estimation,'o200k_base');
  const text='这是一条中文工具结果。'.repeat(100);
  assert(estimateRequestTokens(text,known)<estimateRequestTokens(text)/2);
  for(const [provider,model] of [['suna-openai','unknown'],['custom','gpt-4o']]){
    assert.equal(inputBudgetFromModel({}, {provider,model}).text.estimation,'utf8-bytes-conservative');
  }
});

