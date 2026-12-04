import {createRequire} from 'node:module';
import {wrapClientDeveloperPrompt} from './client-prompt-xml.mjs';

const integer=value=>Number.isSafeInteger(value)&&value>0?value:undefined;
const requireTokenizer=createRequire(process.env.SUNA_DSH_TOKENIZER_ANCHOR||import.meta.url);
let encoder,modelEncodings;
function tokenizer(){
  if(encoder===undefined){
    try {
      const {Tiktoken}=requireTokenizer('tiktoken/lite');
      const {bpe_ranks,special_tokens,pat_str}=requireTokenizer('tiktoken/encoders/o200k_base.json');
      encoder=new Tiktoken(bpe_ranks,special_tokens,pat_str);
    } catch { encoder=null; }
  }
  return encoder;
}
function textEstimation(provider,model){
  if(provider==='suna-openai'){
    try {
      modelEncodings??=requireTokenizer('tiktoken/model_to_encoding.json');
      if(modelEncodings[model]==='o200k_base'&&tokenizer())return 'o200k_base';
    } catch { /* In standalone plugin installations the tokenizer is optional. */ }
  }
  return 'utf8-bytes-conservative';
}
export function inputBudgetFromModel(info={}, {maxTokens,provider=info.provider,model=info.model}={}){
  const contextWindowTokens=integer(info.context?.contextWindow)||integer(info.contextWindow)||32768;
  const outputReserveTokens=Math.min(contextWindowTokens,integer(maxTokens)||integer(info.defaultMaxTokens)||integer(info.maxTokens)||4096);
  const headroomTokens=Math.max(1024,Math.ceil(contextWindowTokens*.05));
  return {text:{contextWindowTokens,outputReserveTokens,headroomTokens,maxInputTokens:Math.max(0,contextWindowTokens-outputReserveTokens-headroomTokens),historyMaxMessages:32,historyMaxTokens:4096,estimation:textEstimation(provider,model),capacitySource:integer(info.context?.contextWindow)||integer(info.contextWindow)?'adapter-catalog':'conservative-fallback'},images:{supported:info.imageInput===true||info.inputModalities?.includes('image')===true,count:16,bytes:8*1024*1024,totalBytes:24*1024*1024,side:4096,historyCount:2,limitSource:'client-transport'}};
}

/** Count text and framing separately from visual input. Only ancestors are cycles:
 * shared objects serialize once for every place they appear on the wire.
 */
export function estimateRequestTokens(value,{resolveImageDimensions,estimation,metrics}={}){
  const codec=estimation==='o200k_base'?tokenizer():null;
  const ancestors=new Set();
  let textTokens=0,visualTokens=0,imageCount=0,unknownImageCount=0;
  function textCost(text){
    const tokens=codec?codec.encode_ordinary(text).length:Buffer.byteLength(text,'utf8');
    textTokens+=tokens;
    return tokens;
  }
  function cost(item){
    if(typeof item==='string')return textCost(item);
    if(item==null||typeof item!=='object')return 4;
    if(ancestors.has(item))return Infinity;
    ancestors.add(item);
    try {
      if(['image','input_image','image_url'].includes(item.type)){
        const dim=resolveImageDimensions?.(item)??(item.type==='image'?(item.attachment??item.image??item):undefined);
        const known=integer(dim?.width)&&integer(dim?.height);
        const width=known?Math.min(dim.width,4096):4096,height=known?Math.min(dim.height,4096):4096;
        const allowance=1024+256*Math.ceil(width/512)*Math.ceil(height/512);
        imageCount++;if(!known)unknownImageCount++;
        visualTokens+=allowance;
        return allowance;
      }
      if(Array.isArray(item))return item.reduce((sum,entry)=>sum+cost(entry)+8,0);
      return Object.entries(item).reduce((sum,[key,entry])=>sum+textCost(key)+cost(entry)+8,0);
    } finally { ancestors.delete(item); }
  }
  const total=cost(value)+256;
  if(metrics)Object.assign(metrics,{textTokens,visualTokens,imageCount,unknownImageCount});
  return total;
}

export function estimatePreparedInput({prompt,developerPrompt='',inputPrompt,messages=[]},tools,options){
  const images=messages.flatMap(message=>(message.blocks||[]).filter(block=>block.type==='image'));
  return estimateRequestTokens({system:prompt,developer:wrapClientDeveloperPrompt(developerPrompt),messages:[{role:'user',content:inputPrompt}],tools},options)+images.reduce((sum,image)=>sum+estimateRequestTokens(image,options)-256,0);
}

