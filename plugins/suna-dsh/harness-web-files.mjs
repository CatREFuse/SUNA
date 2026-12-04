import {randomUUID} from 'node:crypto';
import {createWebResultFiles,webFileHelp,webFileSchema} from './web-result-files.mjs';

const bindings=new Map();
export const name='suna-harness-web-files';
export const inject=['tools','web','systemPrompt'];

export function createHarnessWebFilesBinding({workspaceRoot,signal,authorize,onSources,toolConfig,officialTool}){
  const bindingId=randomUUID(),files=createWebResultFiles(signal,workspaceRoot);
  let agent;
  const current=exec=>{
    if(!agent||exec.agent!==agent||signal.aborted||exec.signal.aborted||!authorize())
      throw new Error('Native web execution is no longer authorized');
  };
  bindings.set(bindingId,{files,current,toolConfig,officialTool,onSources});
  return {bindingId,bindAgent(value){
    if(!value||agent&&agent!==value)throw new Error('Native web Agent binding changed');
    agent=value;
  },close(){bindings.delete(bindingId);files.dispose();}};
}

export function apply(ctx,{bindingId}){
  const binding=bindings.get(bindingId);
  if(!binding)throw new Error('Native web binding is unavailable');
  const {files,current,officialTool,toolConfig,onSources}=binding;
  const sources=new Map();
  ctx.on('tools/result',(exec,result)=>{
    const urls=sources.get(exec.token);
    if(urls&&!result.isError){current(exec);onSources?.(exec.name,urls);}
    sources.delete(exec.token);
  });
  const tools={get:ctx.tools.get.bind(ctx.tools),register(definition,...options){
    const tool=definition.name;
    if(tool!=='web_fetch')throw new Error('Unexpected native web registration');
    return ctx.tools.register({
      ...definition,description:definition.description+webFileHelp,parameters:webFileSchema(definition.parameters),
      presentCall:undefined,presentResult:undefined,
      output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
      async execute(args,exec){
        current(exec);
        const receipt=await files.call(tool,args,async()=>{
          const value=await definition.execute(args,exec);
          current(exec);
          sources.set(exec.token,[args.url,value.url]);
          return {content:value.body.kind==='text'?value.body.content:definition.output.render(args,value)[0].text};
        });
        current(exec);
        return receipt;
      },
    },...options);
  }};
  // The model receives only the path. The larger rendering budget is for the
  // on-disk HTML-to-text conversion, retaining the official markup sanitizer.
  officialTool.apply({tools,web:ctx.web,systemPrompt:ctx.systemPrompt},{...toolConfig,fetchMaxOutputChars:Math.max(toolConfig.fetchMaxOutputChars,4*1024*1024)});
}
