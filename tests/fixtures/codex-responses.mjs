import assert from 'node:assert/strict';
import {gunzipSync,zstdDecompressSync} from 'node:zlib';

export async function readFixtureRequest(request){
  const chunks=[];
  for await(const chunk of request)chunks.push(chunk);
  const raw=Buffer.concat(chunks),encoding=request.headers['content-encoding'];
  return JSON.parse(encoding==='zstd'?zstdDecompressSync(raw):encoding==='gzip'?gunzipSync(raw):raw);
}

export function sendFixtureResponse(res,item,index){
  const text=item.type==='message'?item.content[0].text:undefined;
  const response={id:'resp_'+index,object:'response',model:'gpt-5.4',created_at:1,status:'completed',
    output:[item],usage:{input_tokens:30,output_tokens:50,total_tokens:80}};
  const emit=frame=>res.write('event: '+frame.type+'\ndata: '+JSON.stringify(frame)+'\n\n');
  emit({type:'response.created',response:{...response,status:'in_progress',output:[]}});
  emit({type:'response.output_item.added',output_index:0,item:{...item,...(text===undefined?{arguments:''}:{content:[]}),status:'in_progress'}});
  if(text===undefined)emit({type:'response.function_call_arguments.delta',output_index:0,item_id:item.id,delta:item.arguments});
  else emit({type:'response.output_text.delta',output_index:0,content_index:0,item_id:item.id,delta:text});
  emit({type:'response.output_item.done',output_index:0,item});
  emit({type:'response.completed',response});
  res.end();
}

export function commandCall(tools,command,workdir,id){
  const tool=tools.find(definition=>definition.name==='exec_command'||definition.name==='shell_command');
  assert(tool,'Codex did not publish a shell tool');
  return {type:'function_call',id:'fc_'+id,call_id:'call_'+id,name:tool.name,
    arguments:JSON.stringify(tool.name==='exec_command'?{cmd:command,workdir}:{command,workdir}),status:'completed'};
}

export function fixtureMessage(text,id){
  return {type:'message',id:'msg_'+id,status:'completed',role:'assistant',content:[{type:'output_text',text,annotations:[]}]};
}
