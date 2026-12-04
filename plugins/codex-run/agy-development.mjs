import http from 'node:http';
import {randomBytes} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {runtimeProcessResult} from './runtime-process-handle.mjs';

const failure=code=>Object.assign(new Error(code),{code});
export const agyProjectTool='suna_workspace';
export const agyProjectBash='mcp_suna_workspace_bash';
const shellTool={name:'bash',description:'Run Bash in the one approved project. Returns the actual exit code, stdout, and stderr.',
  inputSchema:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:false}};

export async function openAgyProjectTools({project,signal,assertCurrent,runtimeProcess}){
  if(typeof runtimeProcess?.launch!=='function')throw failure('RUNTIME_PERMISSION_UNAVAILABLE');
  const endpoint='/'+randomBytes(32).toString('base64url');
  const lifetime=new AbortController(),life=AbortSignal.any([signal,lifetime.signal]);
  let host,closing,busy=false,resolveReady;
  const ready=new Promise(resolve=>{resolveReady=resolve;});
  const exitCodes=[];
  const current=()=>{life.throwIfAborted();if(assertCurrent()===false)throw failure('TASK_PROJECT_DENIED');};
  const server=http.createServer(async(req,res)=>{
    const response=(status,value)=>res.writeHead(status,value?{'content-type':'application/json','cache-control':'no-store'}:{}).end(value?JSON.stringify(value):undefined);
    if(req.url!==endpoint||req.headers.host!==host||req.headers.origin||life.aborted){response(403);return;}
    if(req.method!=='POST'){response(405);return;}
    try{current();}catch{response(403);return;}
    let id;
    try{
      let body='';
      for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>128*1024){response(413);return;}}
      const message=JSON.parse(body),params=message.params;
      id=message.id;
      if(message.jsonrpc!=='2.0'||typeof message.method!=='string'){response(400);return;}
      if(id===undefined){response(202);return;}
      let result;
      if(message.method==='initialize'){
        const version=params?.protocolVersion;
        if(typeof version!=='string'||!/^20\d\d-\d\d-\d\d$/u.test(version)){response(400);return;}
        result={protocolVersion:version,capabilities:{tools:{}},serverInfo:{name:agyProjectTool,version:'1'}};
      }else if(message.method==='tools/list'){
        resolveReady();result={tools:[shellTool]};
      }
      else if(message.method==='tools/call'&&params?.name===shellTool.name){
        const args=params.arguments;
        if(!args||Object.keys(args).length!==1||typeof args.command!=='string'||!args.command.trim()||args.command.includes('\0')||Buffer.byteLength(args.command)>65536){
          response(200,{jsonrpc:'2.0',id,error:{code:-32602,message:'Invalid Bash command'}});return;
        }
        if(busy){response(200,{jsonrpc:'2.0',id,error:{code:-32000,message:'The project command is still running'}});return;}
        busy=true;
        const connection=new AbortController(),abort=()=>connection.abort();
        res.once('close',abort);
        try{
          const signal=AbortSignal.any([life,connection.signal]);
          const child=await runtimeProcess.launch({executable:'/bin/bash',argv:['-c',args.command],cwd:project,env:{},signal:life});
          child.stdin.end();
          const collect=async stream=>{
            let text='';
            for await(const bytes of stream)text=(text+bytes.toString()).slice(-65536);
            return {text};
          };
          const [{code:exitCode},stdout,stderr]=await Promise.all([runtimeProcessResult(child).exited,collect(child.stdout),collect(child.stderr)]);
          current();
          const exit=Number.isInteger(exitCode)?exitCode:null;
          exitCodes.push(exit);
          const data={exitCode:exit,stdout:stdout.text,stderr:stderr.text};
          result={content:[{type:'text',text:JSON.stringify(data)}],isError:exit!==0};
        }finally{res.removeListener('close',abort);busy=false;}
      }
      current();
      response(200,{jsonrpc:'2.0',id,...(result?{result}:{error:{code:-32601,message:'Unsupported project capability'}})});
    }catch(error){
      if(res.destroyed)return;
      const runtimeCode=typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{1,100}$/u.test(error.code)?error.code:undefined;
      if(id!==undefined)response(200,{jsonrpc:'2.0',id,error:{code:-32000,
        message:runtimeCode??'Project command unavailable or authorization expired'}});
      else response(400);
    }
  });
  server.on('upgrade',(_request,socket)=>socket.destroy());
  const stop=()=>{void close().catch(()=>{});};
  async function close(){
    if(closing)return closing;
    lifetime.abort();signal.removeEventListener('abort',stop);
    closing=Promise.allSettled([
      new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}),
    ]).then(outcomes=>{const failed=outcomes.find(item=>item.status==='rejected');if(failed)throw failed.reason;});
    return closing;
  }
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const port=server.address().port;
    host='127.0.0.1:'+port;
    signal.addEventListener('abort',stop,{once:true});current();
    return {port,url:'http://'+host+endpoint,exitCodes,ready,close};
  }catch(error){await close();throw error;}
}

export async function prepareAgyDevelopment({state,home,session,workspace}){
  const validPort=port=>Number.isInteger(port)&&port>0&&port<65536;
  if(session?.api!=='google-generative-ai'||!validPort(session.port)||session.origin!==`http://127.0.0.1:${session.port}`||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/u.test(session.model??'')||!validPort(workspace.port))throw failure('AGY_AUTH_REQUIRED');
  const data=path.join(home,'.gemini','antigravity-cli'),config=path.join(home,'.gemini','config');
  await Promise.all([mkdir(data,{recursive:true,mode:0o700}),mkdir(config,{recursive:true,mode:0o700})]);
  const model='suna-scoped';
  const settings={modelProvider:'gemini',model,
    customModelsConfig:{customModels:{[model]:{modelName:`gemini-api://127.0.0.1:${session.port}/models/${session.model}`,label:model,toolFormatterType:'TOOL_FORMATTER_TYPE_NONE'}}},
    };
  await writeFile(path.join(data,'settings.json'),JSON.stringify(settings),{mode:0o600});
  await writeFile(path.join(config,'mcp_config.json'),JSON.stringify({mcpServers:{[agyProjectTool]:{
    serverUrl:workspace.url,enabledTools:[shellTool.name],timeoutSeconds:-1,tools:{[shellTool.name]:{eager:true}},
  }}}),{mode:0o600});
  return {model,settings,
    env:{HOME:home,TMPDIR:path.join(state,'tmp'),GODEBUG:'netdns=go',LANG:'C.UTF-8',GEMINI_API_KEY:session.apiKey,GOOGLE_GEMINI_BASE_URL:session.origin}};
}
