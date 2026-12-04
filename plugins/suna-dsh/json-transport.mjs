// Model RPCs can exceed a normal control frame. Stream JSON into the actual
// message tree instead of retaining a second full wire buffer or JSON string.
import {getHeapStatistics} from 'node:v8';
import {Readable} from 'node:stream';

const frameBytes=64*1024;
const invalid=()=>Object.assign(new Error('Invalid JSON request'),{status:400});
function checkHeap(){
  const heap=getHeapStatistics();
  if(heap.total_available_size<Math.min(heap.heap_size_limit/16,64*1024*1024))
    throw Object.assign(new Error('Insufficient memory for model request'),{status:503,code:'MODEL_REQUEST_MEMORY_UNAVAILABLE'});
}

export async function readModelJson(source){
  const stack=[],decoder=new TextDecoder('utf-8',{fatal:true});
  let root,complete=false,quoted=false,parts=[],escapeCarry='',primitive='';
  function value(v){
    const p=stack.at(-1);
    if(!p){if(complete)throw invalid();root=v;complete=true;return;}
    if(p.stage!=='value'&&p.stage!=='first')throw invalid();
    if(Array.isArray(p.node))p.node.push(v);
    else{
      if(p.key===undefined)throw invalid();
      Object.defineProperty(p.node,p.key,{value:v,writable:true,enumerable:true,configurable:true});
      p.key=undefined;
    }
    p.stage='end';
  }
  function token(c){
    const p=stack.at(-1);
    if(c==='{'||c==='['){
      const node=c==='{'?{}:[];value(node);
      stack.push({node,stage:'first'});return;
    }
    if(!p)throw invalid();
    if(c==='}'||c===']'){
      if(Array.isArray(p.node)!==(c===']')||(p.stage!=='first'&&p.stage!=='end'))throw invalid();
      stack.pop();return;
    }
    if(c===':'&&p.stage==='colon'){p.stage='value';return;}
    if(c===','&&p.stage==='end'){p.stage=Array.isArray(p.node)?'value':'key';return;}
    throw invalid();
  }
  function endPrimitive(){
    if(!primitive)return;
    if(!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?)$/.test(primitive))throw invalid();
    value(JSON.parse(primitive));primitive='';
  }
  // Decode complete JSON escapes within this chunk. A trailing partial escape
  // (at most five ASCII bytes) carries over into the next transport chunk.
  function parseChunk(piece){
    const text=escapeCarry+piece;escapeCarry='';
    let i=0;
    while(i<text.length){
      if(quoted){
        const start=i;let escaped=false;
        for(;i<text.length;i++){
          const code=text.charCodeAt(i);
          if(code<32)throw invalid();
          if(code===34)break;
          if(code!==92)continue;
          const size=text[i+1]==='u'?6:2;
          if(i+size>text.length){escapeCarry=text.slice(i);break;}
          i+=size-1;escaped=true;
        }
        const span=text.slice(start,i);
        if(span){try{parts.push(escaped?JSON.parse('"'+span+'"'):span);}catch{throw invalid();}}
        if(escapeCarry||i===text.length)return;
        const s=parts.length===1?parts[0]:parts.join('');
        parts=[];quoted=false;i++;
        const p=stack.at(-1);
        if(p&&!Array.isArray(p.node)&&(p.stage==='first'||p.stage==='key')){p.key=s;p.stage='colon';}
        else value(s);
        continue;
      }
      const c=text[i++];
      if(c===' '||c==='\t'||c==='\n'||c==='\r'){endPrimitive();continue;}
      if(c==='"'){endPrimitive();quoted=true;continue;}
      if('{}[]:,'.includes(c)){endPrimitive();token(c);continue;}
      const start=i-1;while(i<text.length&&!/[\x20\t\n\r"{}\[\]:,]/.test(text[i]))i++;
      primitive+=text.slice(start,i);
    }
  }
  for await(const chunk of source){
    checkHeap();
    if(typeof chunk==='string')parseChunk(chunk);
    else parseChunk(decoder.decode(chunk,{stream:true}));
  }
  parseChunk(decoder.decode());endPrimitive();
  if(!complete||stack.length||quoted||escapeCarry)throw invalid();
  return root;
}

function large(value){
  let remaining=frameBytes;
  function visit(v){
    if(typeof v==='string')remaining-=v.length+2;
    else if(v&&typeof v==='object'){
      for(const k in v){if(!Object.hasOwn(v,k))continue;remaining-=k.length+4;visit(v[k]);if(remaining<=0)break;}
    }else remaining-=8;
  }
  visit(value);return remaining<=0;
}

// The caller supplies ordinary, acyclic JSON data from the RPC boundary.
function* encode(value){
  if(typeof value==='string'){
    yield '"';
    for(let i=0;i<value.length;i+=frameBytes)yield JSON.stringify(value.slice(i,i+frameBytes)).slice(1,-1);
    yield '"';return;
  }
  if(value===null||typeof value!=='object'){yield JSON.stringify(value)??'null';return;}
  if(Array.isArray(value)){
    yield '[';
    let first=true;
    for(const element of value){if(!first)yield ',';first=false;yield* encode(element);}
    yield ']';
    return;
  }
  yield '{';
  let first=true;
  for(const key in value){
    if(!Object.hasOwn(value,key)||value[key]===undefined)continue;
    if(!first)yield ',';
    first=false;yield JSON.stringify(key);yield ':';yield* encode(value[key]);
  }
  yield '}';
}
export function modelJsonBody(value){
  if(!large(value))return {body:JSON.stringify(value)};
  function* frames(){
    let pending='';
    for(const part of encode(value)){
      pending+=part;
      if(pending.length>=frameBytes){yield pending;pending='';}
    }
    if(pending)yield pending;
  }
  return {body:Readable.from(frames(),{objectMode:false}),duplex:'half'};
}
