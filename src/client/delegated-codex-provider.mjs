import http from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {Transform,Readable} from 'node:stream';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {resolveRuntimeModelDependencies} from '../runtime/runtime-dependencies.mjs';
import {createClientCredentials} from '../../plugins/suna-dsh/client-credentials.mjs';

const error=code=>Object.assign(new Error(code),{code});
const openAIResponses='https://api.openai.com/v1/responses';
// The bundled CLI marks this model code_mode_only and exposes no exec tools
// on a custom Responses provider. Use a known local coding profile while
// retaining the separately selected and pinned model on every upstream call.
const localCodingProfile=model=>model==='gpt-6.1-sol'?'gpt-5.5':model;

export function createDelegatedCodexProvider({registry,runtimeDir,credentialDir,fetchImpl=fetch}){
  let loadOAuth;
  async function authorization(signal){
    const {provider,selection}=await registry.resolve('conversation');
    if(provider.kind==='api-key'&&provider.api==='openai-responses'&&
      provider.baseURL?.replace(/\/$/u,'')==='https://api.openai.com/v1'&&provider.apiKey){
      return {endpoint:openAIResponses,model:selection.modelId,headers:{authorization:'Bearer '+provider.apiKey}};
    }
    if(provider.kind!=='openai-auth')throw error('CODEX_PROVIDER_UNSUPPORTED');
    loadOAuth??=resolveRuntimeModelDependencies(runtimeDir).then(async({piDist})=>{
      const {openaiProvider}=await import(pathToFileURL(path.join(piDist,'providers/openai.js')).href);
      return openaiProvider().auth.oauth;
    });
    const oauth=await loadOAuth;
    const credentials=createClientCredentials({root:credentialDir});
    const record=await credentials.modifyRecord('',async current=>{
      signal.throwIfAborted();
      if(current?.kind!=='grant'||!current.payload)throw error('CODEX_AUTH_REQUIRED');
      if(current.payload.expires>Date.now()+60000)return current;
      return {...current,payload:await oauth.refresh(current.payload,signal)};
    },{signal});
    signal.throwIfAborted();
    const auth=await oauth.toAuth(record.payload);
    if(typeof auth.apiKey!=='string'||!auth.apiKey||!record.payload.scopes?.includes('chatgpt.tokens.use.direct'))
      throw error('CODEX_AUTH_REQUIRED');
    return {endpoint:openAIResponses,model:selection.modelId,chatGptSignIn:true,headers:{authorization:'Bearer '+auth.apiKey}};
  }
  return async function openModelSession(scope){
    const resolved=await authorization(scope.signal);
    scope.signal.throwIfAborted();
    return createDelegatedCodexRelay({scope,...resolved,clientModel:localCodingProfile(resolved.model),fetchImpl});
  };
}

// The Client ChatGPT authorization route can return a complete SSE stream
// without a content-type. Validate its opening event before emitting headers.
async function oauthSseBody(body){
  const reader=body.getReader(),decoder=new TextDecoder();
  const prefix=[];
  let buffer='',bytes=0,inspected=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)throw error('CODEX_PROVIDER_STREAM_INVALID');
      prefix.push(value);bytes+=value.length;
      if(bytes>16*1024*1024)throw error('CODEX_PROVIDER_STREAM_INVALID');
      buffer+=decoder.decode(value,{stream:true});
      for(let end;(end=buffer.indexOf('\n'))>=0;){
        const line=buffer.slice(0,end).trimEnd();
        buffer=buffer.slice(end+1);
        inspected+=Buffer.byteLength(line)+1;
        if(inspected>65536)throw error('CODEX_PROVIDER_STREAM_INVALID');
        if(!line||line.startsWith(':')||line.startsWith('event:'))continue;
        if(!line.startsWith('data:'))throw error('CODEX_PROVIDER_STREAM_INVALID');
        const event=JSON.parse(line.slice(5));
        if(event?.type!=='response.created'||typeof event.response?.id!=='string'||!event.response.id)
          throw error('CODEX_PROVIDER_STREAM_INVALID');
        return Readable.from((async function*(){
          try{
            yield* prefix;
            for(;;){
              const next=await reader.read();
              if(next.done)return;
              yield next.value;
            }
          }finally{await reader.cancel().catch(()=>{});}
        })(),{objectMode:false});
      }
      if(bytes>65536)throw error('CODEX_PROVIDER_STREAM_INVALID');
    }
  }catch(cause){await reader.cancel().catch(()=>{});throw cause;}
}

export async function createDelegatedCodexRelay({scope,endpoint,model,clientModel=model,headers,chatGptSignIn=false,fetchImpl}){
  const apiKey=randomBytes(32).toString('base64url'),secret=Buffer.from('Bearer '+apiKey);
  const abort=new AbortController(),signal=AbortSignal.any([abort.signal,scope.signal]);
  let inFlight,closing;
  const sendError=(res,status,code)=>{if(res.headersSent){res.destroy();return;}res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify({error:{code,message:code}}));};
  const server=http.createServer(async(req,res)=>{
    const check=()=>{signal.throwIfAborted();if(scope.assertCurrent()===false)throw error('TASK_PROJECT_DENIED');};
    const received=Buffer.from(req.headers.authorization??'');
    if(req.method!=='POST'||req.url!=='/v1/responses'||req.headers.host!==host||req.headers.origin||
      received.length!==secret.length||!timingSafeEqual(received,secret)){
      req.resume();sendError(res,403,'CODEX_RELAY_DENIED');return;
    }
    if(inFlight){req.resume();sendError(res,429,'CODEX_RELAY_LIMIT');return;}
    const ticket=Symbol();
    const release=()=>{if(inFlight===ticket)inFlight=undefined;};
    try{
      check();inFlight=ticket;
      let size=0;const chunks=[];
      for await(const bytes of req){check();size+=bytes.length;if(size>8*1024*1024)throw error('CODEX_RELAY_REQUEST_TOO_LARGE');chunks.push(bytes);}
      const body=JSON.parse(Buffer.concat(chunks));
      if(body?.model!==clientModel||!Array.isArray(body.input)||body.stream!==true||body.previous_response_id||
        body.tools?.some(tool=>!['function','custom'].includes(tool?.type)))throw error('CODEX_RELAY_REQUEST_INVALID');
      if(chatGptSignIn){
        for(const field of ['max_output_tokens','temperature','prompt_cache_options','prompt_cache_retention'])delete body[field];
      }
      check();
      const response=await fetchImpl(endpoint,{method:'POST',redirect:'error',signal,
        headers:{'content-type':'application/json',accept:'text/event-stream',...headers},
        body:JSON.stringify({...body,model,store:false})});
      check();
      const format=response.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
      if(!response.ok||!response.body||format!=='text/event-stream'&&!(chatGptSignIn&&!format)){
        await response.body?.cancel();sendError(res,response.status===401||response.status===403?401:502,'CODEX_PROVIDER_REQUEST_FAILED');return;
      }
      const stream=format==='text/event-stream'?Readable.fromWeb(response.body):await oauthSseBody(response.body);
      check();
      let total=0,eventBuffer='';
      const decoder=new TextDecoder();
      const observeTerminal=chunk=>{
        if(inFlight!==ticket)return;
        eventBuffer+=decoder.decode(chunk,{stream:true});
        for(let index;(index=eventBuffer.indexOf('\n'))>=0;){
          const line=eventBuffer.slice(0,index);
          eventBuffer=eventBuffer.slice(index+1);
          if(!line.startsWith('data:'))continue;
          try{
            if(JSON.parse(line.slice(5))?.type==='response.completed'){release();eventBuffer='';return;}
          }catch{}
        }
      };
      const limited=new Transform({transform(chunk,_encoding,callback){
        total+=chunk.length;
        try{
          check();
          if(total>16*1024*1024)throw error('CODEX_RELAY_RESPONSE_TOO_LARGE');
          // Codex may submit its next step as soon as the terminal frame arrives,
          // while the upstream transport is still closing.
          observeTerminal(chunk);
          callback(null,chunk);
        }catch(cause){callback(cause);}
      }});
      res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
      await pipeline(stream,limited,res,{signal});
    }catch{sendError(res,502,'CODEX_RELAY_FAILED');}
    finally{release();}
  });
  server.on('upgrade',(_request,socket)=>socket.destroy());
  let host;
  const close=()=>{
    if(closing)return closing;
    abort.abort();
    scope.signal.removeEventListener('abort',close);
    closing=new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    return closing;
  };
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    host='127.0.0.1:'+server.address().port;
    scope.signal.addEventListener('abort',close,{once:true});
    scope.signal.throwIfAborted();
    return {baseURL:'http://'+host+'/v1',apiKey,model:clientModel,close};
  }catch(cause){await close();throw cause;}
}
