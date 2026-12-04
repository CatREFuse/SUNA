import test from 'node:test';
import assert from 'node:assert/strict';
import {parseOpenAIModelCatalog} from '../plugins/suna-dsh/model-providers.mjs';

test('ChatGPT OAuth catalog uses visible slugs and display names in server order',()=>{
 const result=parseOpenAIModelCatalog({models:[
  {slug:'gpt-6.1-sol',display_name:'GPT-6.1-Sol',visibility:'list',priority:9},
  {slug:'gpt-reserve',display_name:'Reserved',visibility:'hide'},
  {slug:'gpt-6-astra',display_name:'GPT-6-Astra',visibility:'list',priority:0},
  {slug:'future-model',display_name:'Future model',visibility:'list'},
  {slug:'codex-auto-review',visibility:'hide'},
  {slug:'missing-visibility'},
 ]});
 assert.deepEqual(result,[{id:'gpt-6.1-sol',name:'GPT-6.1-Sol'},{id:'gpt-6-astra',name:'GPT-6-Astra'},{id:'future-model',name:'Future model'}]);
});
test('OAuth catalog omits invalid records and duplicates without inventing choices',()=>{
 assert.deepEqual(parseOpenAIModelCatalog({models:[null,{},
  {slug:'',visibility:'list'},{slug:'unsafe\nmodel',visibility:'list'},
  {slug:'valid-model',display_name:' ',visibility:'list'},
  {slug:'valid-model',display_name:'Duplicate',visibility:'list'},
 ]}),[{id:'valid-model',name:'valid-model'}]);
 assert.deepEqual(parseOpenAIModelCatalog({models:[]}),[]);
 assert.deepEqual(parseOpenAIModelCatalog({models:[{slug:'internal',visibility:'hide'}]}),[]);
});
test('standard API catalog remains compatible and excludes non-chat models',()=>{
 assert.deepEqual(parseOpenAIModelCatalog({data:[null,{id:'gpt-old',created:1},{id:'gpt-new',created:2},{id:'gpt-new',created:2},{id:'gpt-image-1',created:9},{id:'text-embedding-3-small'}]}),[{id:'gpt-new',name:'gpt-new'},{id:'gpt-old',name:'gpt-old'}]);
});
test('malformed catalogs fail explicitly instead of falling back to static models',()=>{
 for(const value of [null,[],{}, {models:{}},{models:null,data:[]},{data:{}}])assert.throws(()=>parseOpenAIModelCatalog(value),/模型列表格式无效/);
});

test('catalog capabilities preserve native supported reasoning levels and exact DSH route metadata',async()=>{
 const {nativeModelCapabilities,describeDshModel}=await import('../plugins/suna-dsh/model-providers.mjs');
 assert.deepEqual(nativeModelCapabilities(undefined),{});
 assert.deepEqual(nativeModelCapabilities({reasoning:true,thinkingLevelMap:{off:'none',minimal:null,xhigh:'xhigh',max:null},input:['text','image'],contextWindow:1000,maxTokens:200}),{reasoningEfforts:['off','low','medium','high','xhigh'],input:['text','image'],contextWindow:1000,maxTokens:200});
 assert.deepEqual(nativeModelCapabilities({reasoning:false}).reasoningEfforts,[]);
 const ctx={llm:{resolveModelInfo:async(provider,model)=>{assert.equal(provider,'native');assert.equal(model,'shared');return {inputModalities:['text'],context:{contextWindow:8000},defaultMaxTokens:2000,reasoning:{efforts:[{id:'off'},{id:'vendor-deep'}]}};}}};
 assert.deepEqual(await describeDshModel(ctx,'native',{id:'shared',name:'Shared'}),{id:'shared',name:'Shared',input:['text'],contextWindow:8000,maxTokens:2000,reasoningEfforts:['off','vendor-deep']});
});
