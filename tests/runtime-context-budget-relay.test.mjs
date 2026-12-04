import test from 'node:test';
import assert from 'node:assert/strict';
import {createEphemeralImageRelay} from '../src/runtime/ephemeral-images.mjs';
import {estimatePreparedInput} from '../plugins/suna-dsh/final-context-budget.mjs';
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=';
test('a real credential error survives model budget overestimation',async t=>{
 let upstream=0;const relay=await createEphemeralImageRelay({baseURL:'https://fixture.invalid/v1',fetchImpl:async()=>{upstream++;return new Response(JSON.stringify({error:{code:'INPUT_CONTEXT_TOO_LARGE',message:'SUNA_INPUT_CONTEXT_TOO_LARGE'}}),{status:401,headers:{'content-type':'application/json'}});}});t.after(()=>relay.close());
 const post=(route,body,extra={})=>fetch(relay.endpoint+route,{method:'POST',headers:{authorization:'Bearer '+relay.token,'content-type':'application/json',...extra},body:JSON.stringify(body)});
 const lease=relay.prepare({contextId:'c',provider:'p',model:'m',inputLimits:{text:{maxInputTokens:1000}},imageAccess:{characterId:'a',conversationId:'b',getGrant:()=>({allowed:true,revision:1}),capture:async()=>({mime:'image/png',data:png,width:1,height:1,grantRevision:1})}});
 assert.equal((await post('/control/start',{leaseId:lease.id,contextId:'c',provider:'p',model:'m',runId:'r',sessionId:'s',inputModalities:['text','image']})).status,200);await lease.captureImage();
 const headers={'x-suna-run':'r','x-suna-session':'s','x-suna-purpose':'conversation'};
 const response=await post('/v1/chat/completions',{model:'m',messages:[{role:'user',content:'x'}]},headers);
 assert.equal(response.status,401);
 assert.equal(upstream,1);
 const state=await (await post('/control/budget',{runId:'r',sessionId:'s'})).json();
 assert.equal(state.inputBudgetExceeded,false);
 assert.ok(state.imageTokens>0);
 assert(!JSON.stringify(state).includes(png));
});
test('server metadata does not duplicate text already rendered in inputPrompt',()=>{
 const value={prompt:'system',inputPrompt:'x'.repeat(12000),messages:[{text:'x'.repeat(12000),blocks:[{type:'text',text:'x'.repeat(12000)}]}]};assert.equal(estimatePreparedInput(value,{}),estimatePreparedInput({...value,messages:[]},{}));
});

for(const protocol of ['openai-completions','openai-responses']){
 test(protocol+' passes unknown image dimensions through to the provider',async t=>{
  let dispatched=0;
  const relay=await createEphemeralImageRelay({baseURL:'https://fixture.invalid/v1',protocol,fetchImpl:async()=>{
    dispatched++;return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  t.after(()=>relay.close());
  const native=protocol==='openai-responses',model='test-model',provider='p';
  const headers={'content-type':'application/json',authorization:'Bearer '+relay.token};
  const post=(url,body,more={})=>fetch(relay.endpoint+url,{method:'POST',headers:{...headers,...more},body:JSON.stringify(body)});
  const lease=relay.prepare({contextId:'c',model,provider,inputLimits:{text:{maxInputTokens:6000}},imageAccess:{
    characterId:'a',conversationId:'b',getGrant:()=>({allowed:true,revision:1}),capture:async()=>({mime:'image/png',data:png,width:1,height:1,grantRevision:1})
  }});
  assert.equal((await post('/control/start',{leaseId:lease.id,model,provider,contextId:'c',runId:'r',sessionId:'s',inputModalities:['text','image']})).status,200);
  await lease.captureImage();
  const realGif='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  function wire(url){
    const block=native?{type:'input_image',image_url:url}:{type:'image_url',image_url:{url}};
    const messages=[{role:'user',content:[block]}];
    const body=native?{headers:{authorization:'Bearer fixture'},payload:{model,input:messages}}:{model,messages};
    return post(native?'/v1/responses':'/v1/chat/completions',body,{'x-suna-run':'r','x-suna-session':'s','x-suna-purpose':'conversation'});
  }
  const allowed=await wire(realGif);await allowed.text();assert.equal(allowed.status,200);assert.equal(dispatched,1);
  const forwarded=await wire('https://fixture.invalid/unknown');await forwarded.text();
  assert.equal(forwarded.status,200);assert.equal(dispatched,2);
 });
}

test('an authenticated 25 MiB model request reaches the upstream socket intact',async t=>{
  const {createServer}=await import('node:http');
  const {modelJsonBody,readModelJson}=await import('../plugins/suna-dsh/json-transport.mjs');
  const {crc32}=await import('node:zlib');
  const original=Buffer.from(png,'base64'),extra=Buffer.alloc(7*1024*1024,65),kind=Buffer.from('tEXt'),size=Buffer.alloc(4),checksum=Buffer.alloc(4);
  extra.write('comment\0');size.writeUInt32BE(extra.length);checksum.writeUInt32BE(crc32(extra,crc32(kind)));
  const fullImage='data:image/png;base64,'+Buffer.concat([original.subarray(0,-12),size,kind,extra,checksum,original.subarray(-12)]).toString('base64');
  const provider=createServer(async(req,res)=>{
    try{
      const body=await readModelJson(req),content=body.messages[0].content;
      if(content[0].type==='image_url'){
        assert.deepEqual(content.map(part=>part.image_url.url===fullImage),[true,true,true]);
      }else{
      assert.equal(content[0].text.length,25*1024*1024);
      assert.equal(content[0].text.at(-1),'Z');
      assert.equal(content[1].image_url.url,'data:image/png;base64,'+png);
      }
      res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: [DONE]\n\n');
    }catch{res.writeHead(422);res.end();}
  });
  await new Promise((resolve,reject)=>{provider.once('error',reject);provider.listen(0,'127.0.0.1',resolve);});
  t.after(()=>new Promise(resolve=>{provider.closeAllConnections();provider.close(resolve);}));
  const relay=await createEphemeralImageRelay({baseURL:'http://127.0.0.1:'+provider.address().port+'/v1'});
  t.after(()=>relay.close());
  const headers={'content-type':'application/json',authorization:'Bearer '+relay.token};
  const lease=relay.prepare({contextId:'c',provider:'p',model:'m'});
  const start=await fetch(relay.endpoint+'/control/start',{method:'POST',headers,body:JSON.stringify({leaseId:lease.id,model:'m',provider:'p',contextId:'c',runId:'r',sessionId:'s',inputModalities:['text','image']})});
  assert.equal(start.status,200);
  const content=[{type:'text',text:'a'.repeat(25*1024*1024-1)+'Z'},{type:'image_url',image_url:{url:'data:image/png;base64,'+png}}];
  const response=await fetch(relay.endpoint+'/v1/chat/completions',{method:'POST',headers:{...headers,'x-suna-run':'r','x-suna-session':'s','x-suna-purpose':'conversation'},...modelJsonBody({model:'m',messages:[{role:'user',content}]})});
  assert.equal(response.status,200,await response.text());
  const attachments=Array.from({length:3},()=>({type:'image_url',image_url:{url:fullImage}}));
  const batch=await fetch(relay.endpoint+'/v1/chat/completions',{method:'POST',headers:{...headers,'x-suna-run':'r','x-suna-session':'s','x-suna-purpose':'conversation'},...modelJsonBody({model:'m',messages:[{role:'user',content:attachments}]})});
  assert.equal(batch.status,200,await batch.text());
});
