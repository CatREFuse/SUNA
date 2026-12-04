// Execute the production route block without opening any socket or real account.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source=await readFile(new URL('../src/server.mjs',import.meta.url),'utf8');
const start=source.indexOf('    const characterDreamRun='),end=source.indexOf('    if(await characterResourceRoutes',start);
assert.ok(start>0&&end>start);
const route=source.slice(start,end);
const error=(status,code,message)=>Object.assign(new Error(message),{status,code});
async function invoke({pathname='/characters/plana/dreams/run',method='POST',body={},closing=false}={}){
  const calls=[],headers={},parses=[];
  const context=vm.createContext({pathname,method,req:{},res:{setHeader:(key,value)=>headers[key]=value},closing,httpError:error,readJson:async(_req,limit)=>{parses.push(limit);return body;},book:{runCharacterDream:async input=>{calls.push(JSON.parse(JSON.stringify(input)));return {status:'accepted',characterId:input.characterId,task_id:'fixture-dream',conversationId:'role-direct',type:'dream_cycle',duplicate:false};}},writeJson:(_res,status,value)=>({status,value})});
  try{return {result:await vm.runInContext('(async()=>{'+route+'return false;})()',context),calls,headers,parses};}catch(cause){return {error:cause,calls,headers,parses};}
}

test('manual dream route is behind CSRF and before the read-only resource router, with no caller conversation or identity override',async()=>{
  assert.ok(source.indexOf("throw httpError(403,'CSRF_REQUIRED'")<start);
  const f=await invoke({body:{taskId:'dream-ui:plana:isolated'}});
  assert.deepEqual(f.calls,[{characterId:'plana',taskId:'dream-ui:plana:isolated'}]);assert.deepEqual(f.parses,[2048]);assert.equal(f.result.status,200);assert.equal(f.result.value.status,'accepted');assert.equal(f.result.value.type,'dream_cycle');
  assert.deepEqual((await invoke()).calls,[{characterId:'plana'}]);
  for(const body of [{characterId:'aiko'},{conversationId:'foreign'},{provider:'external'},[],null]){const rejected=await invoke({body});assert.equal(rejected.error.status,400);assert.equal(rejected.calls.length,0);}
});

test('read-only methods, shutdown and malformed role encoding cannot dispatch a dream',async()=>{
  for(const method of ['GET','HEAD','PATCH','DELETE']){const f=await invoke({method});assert.equal(f.error.status,405);assert.equal(f.headers.allow,'POST');assert.equal(f.calls.length,0);assert.equal(f.parses.length,0);}
  const closed=await invoke({closing:true});assert.equal(closed.error.status,503);assert.equal(closed.calls.length,0);assert.equal(closed.parses.length,0);
  const malformed=await invoke({pathname:'/characters/%E0%A4%A/dreams/run'});assert.equal(malformed.error.status,400);assert.equal(malformed.calls.length,0);
});
