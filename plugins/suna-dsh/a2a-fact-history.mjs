import {createHash} from 'node:crypto';

const hash=text=>createHash('sha256').update(text).digest('hex');
const span=(row,min,max)=>row&&Number.isSafeInteger(row.start)&&Number.isSafeInteger(row.end)&&
  row.start>=min&&row.start<row.end&&row.end<=max;

function verified(message){
  const source=message.source,proof=source?.sunaA2aFacts;
  if(!proof||message.role!=='user'||source.form!=='notice'||!['suna-context','suna-ttuf'].includes(source.kind)||
    Object.hasOwn(source,'rpcId')||Object.hasOwn(source,'principal'))return;
  const block=message.content?.[0],text=block?.text;
  if(block?.type!=='text'||typeof text!=='string'||!span(proof,0,text.length)||
    !Array.isArray(proof.rows)||!proof.rows.length||proof.rows.length>4||
    hash(text.slice(proof.start,proof.end))!==proof.hash)return;
  let previous=proof.start;
  for(const row of proof.rows){
    if(!span(row,previous,proof.end)||typeof row.id!=='string'||!row.id||row.id.length>300||
      hash(text.slice(row.start,row.end))!==row.hash)return;
    previous=row.end;
  }
  return proof;
}

/** A cursor local to this exact projected provider input. No speculative read
 * advances durable state. Compaction and context replacement make the first
 * surviving copy visible again. Raw chat, tool returns and journal stay intact. */
export function projectA2aFactHistory(messages,cache){
  const seen=new Set();
  let output=messages;
  for(const [index,message] of messages.entries()){
    if(!message.source?.sunaA2aFacts)continue;
    let proof=cache?.get(message);
    if(proof===undefined){
      proof=verified(message)??null;
      if(Object.isFrozen(message))cache?.set(message,proof);
    }
    if(!proof)continue;
    const duplicates=proof.rows.filter(row=>seen.has(row.id));
    for(const row of proof.rows)seen.add(row.id);
    if(!duplicates.length)continue;
    const [block,...rest]=message.content;
    let text=block.text;
    if(duplicates.length===proof.rows.length){
      const start=text.slice(proof.start-2,proof.start)==='\n\n'?proof.start-2:proof.start;
      text=text.slice(0,start)+text.slice(proof.end);
    }
    else for(const row of duplicates.reverse())text=text.slice(0,row.start)+text.slice(row.end);
    if(output===messages)output=messages.slice();
    output[index]={...message,content:[{...block,text},...rest]};
  }
  return output;
}

export function installA2aFactHistory(session){
  const own=Object.getOwnPropertyDescriptor(session,'deriveMessages'),original=session.deriveMessages;
  const cache=new WeakMap();
  const derive=function(...args){return projectA2aFactHistory(Reflect.apply(original,this,args),cache);};
  Object.defineProperty(session,'deriveMessages',{configurable:true,writable:true,value:derive});
  return ()=>{if(session.deriveMessages!==derive)return;if(own)Object.defineProperty(session,'deriveMessages',own);else delete session.deriveMessages;};
}
