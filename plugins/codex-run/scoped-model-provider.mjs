import http from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';

const failure=code=>Object.assign(new Error(code),{code});
const endpoints={
  'anthropic-messages':{'/v1/messages':'messages','/v1/messages/count_tokens':'messages/count_tokens'},
  'openai-completions':{'/v1/chat/completions':'chat/completions'},
  'openai-responses':{'/v1/responses':'responses'},
};
const googleApi='google-generative-ai';
const protocols={agy:[googleApi],'agy-acp':[googleApi],'claude-code':['anthropic-messages'],opencode:['openai-completions','openai-responses'],dsh:['anthropic-messages']};
const MAX_BODY=8*1024*1024;
const projectFunction='mcp_suna_workspace_bash';
const remoteReferences=new Set(['file_id','file_url','vector_store_ids','prompt_cache_key','previous_response_id',
  'conversation','container','mcp_servers','server_url','external_location','background','response_id','cachedContent','cached_content','fileData','file_data','fileUri','file_uri']);
const remoteTypes=new Set(['mcp','item_reference','server_tool_use','server_tool_result','mcp_tool_use','mcp_tool_result',
  'web_search_tool_result','file_search_call','input_file','document','computer_call','url','file','image_url','input_image','image']);

function localRequest(body,api){
  if(!body||typeof body!=='object'||Array.isArray(body))return false;
  const expected=api===googleApi?'contents':api==='openai-responses'?'input':'messages';
  if(!Array.isArray(body[expected]))return false;
  if(body.tools!==undefined&&(!Array.isArray(body.tools)||body.tools.some(tool=>{
    if(!tool||typeof tool!=='object')return true;
    if(api===googleApi)return Object.keys(tool).length!==1||!Array.isArray(tool.functionDeclarations);
    if(api==='anthropic-messages')return ![undefined,'custom'].includes(tool.type)||typeof tool.name!=='string'||
      !tool.input_schema||typeof tool.input_schema!=='object';
    if(api==='openai-completions')return tool.type!=='function'||typeof tool.function?.name!=='string';
    return !['function','custom'].includes(tool.type)||typeof tool.name!=='string';
  })))return false;
  const choice=body.tool_choice;
  if(choice!==undefined&&(
    typeof choice==='string'?!['auto','none','required'].includes(choice):
    !choice||!(api==='anthropic-messages'?['auto','any','none','tool']:['function','custom']).includes(choice.type)
  ))return false;
  if(body.prompt!==undefined||
    body.include!==undefined&&(!Array.isArray(body.include)||body.include.some(item=>item!=='reasoning.encrypted_content'))||
    body.modalities!==undefined&&(!Array.isArray(body.modalities)||body.modalities.some(item=>item!=='text')))return false;
  const pending=[body];
  while(pending.length){
    for(const [key,value] of Object.entries(pending.pop())){
      if((remoteReferences.has(key)&&value!==undefined&&value!==null&&value!==false)||
        key==='type'&&remoteTypes.has(value))return false;
      if(value&&typeof value==='object')pending.push(value);
    }
  }
  return true;
}

const configuredGoogle=provider=>provider?.kind==='api-key'&&provider.api===googleApi&&!!provider.apiKey;
const label=value=>String(value??'').normalize('NFKC').trim().toLowerCase();
async function selectAgyModel(registry,requested={}){
  if(typeof registry.internalState!=='function')return registry.resolve('conversation');
  const state=await registry.internalState();
  const choices=state.providers.filter(configuredGoogle).flatMap(provider=>provider.models.filter(model=>
    /^(?:models\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/u.test(model.id)).map(model=>({provider,model})));
  if(!choices.length)throw failure('AGY_AUTH_REQUIRED');
  let selected;
  if(requested.provider||requested.model){
    const matching=choices.filter(({provider,model})=>(!requested.provider||[provider.id,provider.name].some(value=>label(value)===label(requested.provider)))&&
      (!requested.model||[model.id,model.name].some(value=>label(value)===label(requested.model))));
    if(matching.length!==1)throw failure('AGY_MODEL_SELECTION_REQUIRED');
    [selected]=matching;
  }else{
    const conversation=state.assignments.conversation;
    selected=choices.find(({provider,model})=>provider.id===conversation?.providerId&&model.id===conversation.modelId);
    if(!selected&&choices.length===1)[selected]=choices;
    if(!selected)throw failure('AGY_MODEL_SELECTION_REQUIRED');
  }
  return {provider:selected.provider,selection:{modelId:selected.model.id}};
}

export function createScopedModelProvider({registry,fetchImpl=fetch}){
  return async function open({backend,signal,assertCurrent,modelSelection}){
    const expected=protocols[backend];
    if(!expected)return null;
    const isAgy=expected[0]===googleApi;
    const authCode=isAgy?'AGY_AUTH_REQUIRED':'DEVELOPMENT_BACKEND_PROVIDER_REQUIRED';
    const {provider,selection}=await (isAgy?selectAgyModel(registry,modelSelection):registry.resolve('conversation')).catch(error=>{
      if(isAgy&&['MODEL_NOT_CONFIGURED','PROVIDER_CONFIG_INVALID'].includes(error?.code))throw failure(authCode);
      throw error;
    });
    if(provider?.kind!=='api-key'||!provider.apiKey||!expected.includes(provider.api)||
      typeof selection?.modelId!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/u.test(selection.modelId))
      throw failure(authCode);
    const api=provider.api,model=isAgy?selection.modelId.replace(/^models\//u,''):selection.modelId;
    if(isAgy&&!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/u.test(model))throw failure(authCode);
    const upstream=new URL(provider.baseURL??(isAgy?'https://generativelanguage.googleapis.com/v1beta':undefined));
    if(!(upstream.protocol==='https:'||upstream.protocol==='http:'&&['127.0.0.1','[::1]','localhost'].includes(upstream.hostname))||
      upstream.username||upstream.password||upstream.search||upstream.hash)
      throw failure(authCode);
    const apiKey=randomBytes(32).toString('base64url'),token=Buffer.from(apiKey),abort=new AbortController();
    const lifetime=AbortSignal.any([signal,abort.signal]);
    let host,closing,busy=false;
    const check=()=>{lifetime.throwIfAborted();if(assertCurrent()===false)throw failure('TASK_PROJECT_DENIED');};
    const server=http.createServer(async(req,res)=>{
      const send=(status,code)=>{
        if(res.headersSent){res.destroy();return;}
        res.writeHead(status,{'content-type':'application/json'});
        res.end(JSON.stringify({error:{type:code,message:code}}));
      };
      const requestPath=req.url?.replace(/\?beta=true$/u,'');
      let key=String(req.headers.authorization??'').replace(/^Bearer /u,'')||String(req.headers['x-api-key']??'');
      let route;
      if(isAgy){
        const [pathname,query]=String(req.url??'').split('?');
        const fields=new URLSearchParams(query);
        key=String(req.headers['x-goog-api-key']??fields.get('key')??'');
        const prefix='/v1beta/models/'+host+'/models/'+model+':';
        // ACP's vendor model selector emits an internal plain Gemini ID.
        // Only the current SUNA provider/model is permitted upstream.
        const acp=/^\/v1beta\/models\/gemini-[a-z0-9._-]{1,160}:(\w+)$/u;
        const action=pathname.startsWith(prefix)?pathname.slice(prefix.length):backend==='agy-acp'?acp.exec(pathname)?.[1]:undefined;
        if((action==='streamGenerateContent'&&fields.get('alt')==='sse')||(action==='generateContent'&&!fields.has('alt')))
          route='models/'+model+':'+action+(action==='streamGenerateContent'?'?alt=sse':'');
      }else route=endpoints[api][requestPath];
      const received=Buffer.from(key);
      if(req.method!=='POST'||req.headers.host!==host||req.headers.origin||typeof route!=='string'||
         received.length!==token.length||!timingSafeEqual(received,token)){req.resume();send(403,'DEVELOPMENT_RELAY_DENIED');return;}
      if(busy){req.resume();send(429,'DEVELOPMENT_RELAY_BUSY');return;}
      busy=true;
      try{
        check();
        let length=0;
        const chunks=[];
        for await(const chunk of req){
          check();
          length+=chunk.length;
          if(length>MAX_BODY){send(413,'DEVELOPMENT_RELAY_INPUT_LIMIT');return;}
          chunks.push(chunk);
        }
        const body=JSON.parse(Buffer.concat(chunks));
        if(!localRequest(body,api)){
          send(400,'DEVELOPMENT_RELAY_INVALID');return;
        }
        if(isAgy&&body.tools){
          body.tools=body.tools.map(tool=>({functionDeclarations:tool.functionDeclarations.filter(item=>item?.name===projectFunction)}))
            .filter(tool=>tool.functionDeclarations.length);
        }
        const base=upstream.href.replace(/\/$/u,'');
        const target=new URL(route,base+(isAgy&&upstream.pathname==='/'?'/v1beta/':'/'));
        const headers={'content-type':'application/json'};
        if(api==='anthropic-messages'){
          headers['x-api-key']=provider.apiKey;
          headers['anthropic-version']='2023-06-01';
        }else if(isAgy)headers['x-goog-api-key']=provider.apiKey;
        else headers.authorization='Bearer '+provider.apiKey;
        const response=await fetchImpl(target,{method:'POST',headers,signal:lifetime,redirect:'error',
          body:JSON.stringify(isAgy?body:{...body,model,...(api==='openai-responses'?{store:false}:{})})});
        check();
        if(!response.ok||!response.body){
          await response.body?.cancel();send(response.status>=400&&response.status<500?response.status:502,'DEVELOPMENT_UPSTREAM_FAILED');return;
        }
        res.writeHead(200,{'content-type':response.headers.get('content-type')??'application/json','cache-control':'no-store'});
        let bytes=0;
        const maximum=new Transform({transform(chunk,_encoding,next){
          try{check();bytes+=chunk.length;if(bytes>32*1024*1024)throw failure('DEVELOPMENT_RELAY_OUTPUT_LIMIT');next(null,chunk);}
          catch(error){next(error);}
        }});
        await pipeline(Readable.fromWeb(response.body),maximum,res,{signal:lifetime});
      }catch{send(502,'DEVELOPMENT_UPSTREAM_FAILED');}
      finally{busy=false;}
    });
    server.on('upgrade',(_req,socket)=>socket.destroy());
    const close=()=>{
      if(closing)return closing;
      abort.abort();signal.removeEventListener('abort',close);
      return closing=new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    };
    try{
      await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
      const port=server.address().port;
      host='127.0.0.1:'+port;
      signal.addEventListener('abort',close,{once:true});check();
      return {origin:'http://'+host,port,api,model,apiKey,close};
    }catch(error){await close();throw error;}
  };
}
