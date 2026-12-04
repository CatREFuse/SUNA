import {createHash} from 'node:crypto';

const open='<work_memory_updated>';
const close='</work_memory_updated>';
const timeHeader=/^<system_time>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/system_time>\s*/;

function jsonElement(text,offset,name){
  const startTag='<'+name+'>',endTag='</'+name+'>';
  if(!text.startsWith(startTag,offset))return;
  const start=offset+startTag.length;
  if(text[start]!=='{')return;
  let depth=0,quoted=false;
  for(let i=start;i<text.length;i++){
    const c=text[i];
    if(quoted){if(c==='\\')i++;else if(c==='"')quoted=false;continue;}
    if(c==='"'){quoted=true;continue;}
    if(c==='{')depth++;
    if(c==='}'&&--depth===0){
      if(!text.startsWith(endTag,i+1))return;
      try{return {value:JSON.parse(text.slice(start,i+1)),end:i+1+endTag.length};}catch{return;}
    }
  }
}

// Old Client versions used a canonical header before recalled memories,
// message context and human input. Never scan human text for XML tags.
function legacySpan(text){
  const header=timeHeader.exec(text);
  if(!header)return;
  let start=header[0].length;
  if(text.startsWith('<state_updated>',start)){
    const state=jsonElement(text,start,'state_updated');
    if(!state)return;
    start=state.end;
    while(start<text.length&&/\s/.test(text[start]))start++;
  }
  const memory=jsonElement(text,start,'work_memory_updated');
  if(!memory||!Object.hasOwn(memory.value,'convolution')||!Array.isArray(memory.value.in_time))return;
  if(!/^\s*<(?:message_context|recalled_memories)>/.test(text.slice(memory.end)))return;
  return {start,end:memory.end};
}

function spansFor(message){
  const source=message?.source;
  if(message?.role!=='user'||!source||Object.hasOwn(source,'principal')||Object.hasOwn(source,'rpcId'))return;
  const notice=source.form==='notice'&&(source.kind==='suna-context'&&source.summary==='Client conversation context'
    ||source.kind==='suna-ttuf'&&source.summary==='TTUF plugin message'&&typeof source.pluginId==='string'&&!message.id?.startsWith('ttuf-'));
  const proof=source.sunaMemorySpan;
  if(!notice&&!(source.kind==='user'&&typeof proof==='string'))return;
  const block=message.content?.[0];
  if(block?.type!=='text'||typeof block.text!=='string')return;
  if(proof===undefined){const span=legacySpan(block.text);return span?[span]:[];}
  if(typeof proof!=='string'||!proof)return;
  const spans=[];
  for(const part of proof.split(',')){
    const match=/^(\d+):(\d+):([a-f0-9]{64})$/.exec(part);
    if(!match)return;
    const start=Number(match[1]),end=Number(match[2]);
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<(spans.at(-1)?.end??0)||end>block.text.length||end<=start||!block.text.startsWith(open,start)||!block.text.slice(0,end).endsWith(close))return;
    if(createHash('sha256').update(block.text.slice(start,end)).digest('hex')!==match[3])return;
    spans.push({start,end});
  }
  return spans;
}

export function projectLatestWorkMemory(input,cache){
  let messages=input;
  const changes=[];
  const metrics={version:1,before:0,after:0,removedBytes:0};
  for(let index=input.length-1;index>=0;index--){
    const message=input[index];
    let spans=cache?.get(message);
    if(!spans){spans=spansFor(message)??[];if(Object.isFrozen(message))cache?.set(message,spans);}
    if(!spans.length)continue;
    const count=metrics.before?spans.length:spans.length-1;
    metrics.before+=spans.length;
    metrics.after=1;
    if(!count)continue;
    const [block,...rest]=message.content;
    let text=block.text;
    for(let n=count-1;n>=0;n--){
      const {start,end}=spans[n];
      metrics.removedBytes+=Buffer.byteLength(text.slice(start,end));
      text=text.slice(0,start)+text.slice(end);
    }
    if(messages===input)messages=input.slice();
    messages[index]={...message,content:[{...block,text},...rest]};
    changes.push(index);
  }
  return {messages,changes,metrics};
}

// Both supported AgentLoop versions read this session-local public projection
// after admission and before freezing the request and its provider budget.
export function installLatestWorkMemory(session,onProjection,projectImages=messages=>messages){
  const own=Object.getOwnPropertyDescriptor(session,'deriveMessages'),original=session.deriveMessages;
  const cache=new WeakMap();
  const derived=function(...args){
    const projected=projectLatestWorkMemory(Reflect.apply(original,this,args),cache);
    const messages=projectImages(projected.messages);
    onProjection?.(projected.metrics,messages);
    return messages;
  };
  Object.defineProperty(session,'deriveMessages',{configurable:true,writable:true,value:derived});
  return ()=>{
    if(session.deriveMessages!==derived)return;
    if(own)Object.defineProperty(session,'deriveMessages',own);
    else delete session.deriveMessages;
  };
}
