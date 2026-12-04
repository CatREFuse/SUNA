import {createHash} from 'node:crypto';
import {restrictWorkspacePrompt} from '../../plugins/suna-dsh/workspace-access-policy.mjs';
import {wrapClientDeveloperPrompt} from '../../plugins/suna-dsh/client-prompt-xml.mjs';
import {systemMetricsInstructions} from '../../plugins/suna-dsh/system-metrics.mjs';

const fail=()=>{throw Object.assign(new Error('本轮开发提示词未完整到达模型请求'),{code:'CLIENT_DEVELOPER_WIRE_MISSING'});};
const texts=content=>typeof content==='string'?[content]:Array.isArray(content)?content.filter(block=>['text','input_text'].includes(block?.type)).map(block=>block.text):[];

/** Owned final-provider projection, using only trusted lease content. Never
 * identify instructions from a user message or from arbitrary XML alone. */
export function projectClientDeveloperWire(body,{developerPrompt='',protocol='openai-completions',restricted=false,originalProof}={}){
  if(typeof developerPrompt!=='string')throw new TypeError('本轮开发提示词必须为文本');
  const prompts=new Set([developerPrompt,restrictWorkspacePrompt(developerPrompt)]);
  const wrappers=new Set([...prompts].flatMap(prompt=>[wrapClientDeveloperPrompt(prompt),wrapClientDeveloperPrompt([prompt,systemMetricsInstructions].filter(Boolean).join('\n\n'))]).filter(Boolean));
  const native=protocol==='openai-responses';
  if(restricted){
    const key=native?'input':'messages',source=body[key];
    const restrictContent=content=>typeof content==='string'?restrictWorkspacePrompt(content):
      Array.isArray(content)?content.map(part=>['text','input_text'].includes(part?.type)&&typeof part.text==='string'?{...part,text:restrictWorkspacePrompt(part.text)}:part):content;
    body={...body,...(native&&typeof body.instructions==='string'?{instructions:restrictWorkspacePrompt(body.instructions)}:{}),
      ...(Array.isArray(source)?{[key]:source.map(item=>['developer','system'].includes(item?.role)?{...item,content:restrictContent(item.content)}:item)}:{})};
  }
  const candidates=[];
  const add=(container,field,role,content)=>{
    if(originalProof){
      if(typeof originalProof!=='string'||!/^[a-f0-9]{64},[a-f0-9]{64}$/.test(originalProof))fail();
      for(const value of texts(content)){
        if(typeof value!=='string'||!value.endsWith('\n</dev-prompt>'))continue;
        const index=value.lastIndexOf('<dev-prompt>\n');
        if(index<0||index>0&&!value.slice(0,index).endsWith('\n\n'))continue;
        const wrapped=value.slice(index),digest=createHash('sha256').update(wrapped).digest('hex');
        if(originalProof.split(',').includes(digest))candidates.push({container,field,role,value,wrapped,main:value.slice(0,index).replace(/\n\n$/,'')});
      }
      return;
    }
    for(const value of texts(content))for(const wrapped of wrappers){
      if(value===wrapped||value.endsWith('\n\n'+wrapped))candidates.push({container,field,role,value,wrapped,main:value.slice(0,value.length-wrapped.length).replace(/\n\n$/,'')});
    }
  };
  if(native&&typeof body.instructions==='string')add(body,'instructions','instructions',body.instructions);
  const list=native?body.input:body.messages;
  if(Array.isArray(list))for(const item of list)if(['system','developer'].includes(item?.role))add(item,'content',item.role,item.content);
  if(!candidates.length){if(developerPrompt||originalProof)fail();return {body,mode:'none'};}
  if(candidates.length!==1)fail();
  const target=candidates[0];
  // Responses has a native developer slot. For Completions use the SDK's
  // actual selected instruction role, rather than guessing from a display name.
  const compatible=native||target.role==='developer';
  if(!compatible)return {body,mode:'system'};
  const output=structuredClone(body),messages=native?output.input:output.messages;
  const developer={role:'developer',content:target.wrapped};
  if(target.field==='instructions'){
    if(target.main)output.instructions=target.main;else delete output.instructions;
    if(!Array.isArray(output.input))fail();output.input.unshift(developer);
  }else{
    const originalIndex=list.indexOf(target.container),entry=messages[originalIndex];
    if(typeof entry.content==='string')entry.content=target.main;
    else entry.content=entry.content.map(block=>['text','input_text'].includes(block?.type)&&block.text===target.value?{...block,text:target.main}:block).filter(block=>!['text','input_text'].includes(block?.type)||block.text);
    const remaining=texts(entry.content).some(Boolean)||(Array.isArray(entry.content)&&entry.content.some(block=>!['text','input_text'].includes(block?.type)));
    if(remaining)messages.splice(originalIndex+1,0,developer);else messages.splice(originalIndex,1,developer);
  }
  return {body:output,mode:'developer'};
}
