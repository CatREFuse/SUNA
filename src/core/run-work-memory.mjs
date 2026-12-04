import {createHash} from 'node:crypto';
import {estimateRequestTokens} from '../../plugins/suna-dsh/final-context-budget.mjs';
import {WORK_MEMORY_RETAIN_COUNT} from './worker-engine.mjs';
import {workMemoryFields} from './work-memory-entry.mjs';

export const workMemoryRecallParameters = {
  type:'object', additionalProperties:false, properties:{
    query:{type:'string'}, date:{type:'array',items:{type:'string'},minItems:2,maxItems:2},
    workRef:{type:'string',description:'当前角色工作记忆快照的引用'},
    section:{type:'string',description:'summary 表示摘要，entries 表示全部原文，单条可传条目 ID'},
    offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:1024},
  },
};
const fail = message => {throw Object.assign(new Error(message),{code:'WORK_MEMORY_REFERENCE_INVALID'});};

// A reference resolves against this invocation's own snapshot. Old references
// remain valid in subsequent turns only if the same character's data still match.
export function createRunWorkMemory(characterId) {
  let snapshot,reference,last,entriesText;
  function read({workRef,section='summary',offset=0,limit=1024}) {
    if(!last?.canRead || !reference || workRef!==reference)fail('当前角色工作记忆引用已失效');
    let text;
    if(section==='summary')text=snapshot.convolution;
    else if(section==='entries')text=entriesText??=JSON.stringify(snapshot.in_time);
    else {
      const entry=snapshot.in_time.find(entry=>entry.id===section);
      if(entry)text=Object.hasOwn(entry,'what')?JSON.stringify(workMemoryFields(entry)):entry.desc;
    }
    if(typeof text!=='string')fail('工作记忆条目不存在');
    if(!Number.isSafeInteger(offset)||offset<0||offset>text.length||!Number.isSafeInteger(limit)||limit<1||limit>1024)
      fail('工作记忆分页参数无效');
    if(offset>0 && /[\uDC00-\uDFFF]/u.test(text.charAt(offset)) && /[\uD800-\uDBFF]/u.test(text.charAt(offset-1)))
      fail('工作记忆分页位置无效');
    let end=Math.min(text.length,offset+limit);
    if(end<text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end-1)) && /[\uDC00-\uDFFF]/u.test(text.charAt(end)))end++;
    return {text:text.slice(offset,end),nextOffset:end,eof:end===text.length};
  }
  function project(memory,budget,{compact=false,estimation,canRead=true}={}) {
    const cost=text=>estimateRequestTokens(text,{estimation})-256;
    const json=JSON.stringify(memory);
    const key=createHash('sha256').update(characterId).update('\0').update(json).digest('hex').slice(0,24);
    if(last?.key===key && last.budget===budget && last.compact===compact && last.estimation===estimation && last.canRead===canRead)return last.result;
    const cache=result=>{
      if(reference!==key)entriesText=undefined;
      snapshot=memory;reference=key;
      last={key,budget,compact,estimation,canRead,result};
      return result;
    };
    if(!compact && (Buffer.byteLength(json)<=budget||cost(json)<=budget))return cache(memory);
    const details=canRead?{tool:'recall_memory',workRef:key}:{};
    const projection={convolution:'',in_time:[],source:{...details,entries:memory.in_time.length,...(memory.convolution?{summaryPartial:true}:{})}};
    let space=budget-cost(JSON.stringify(projection));
    for(const entry of memory.in_time.slice(-WORK_MEMORY_RETAIN_COUNT).reverse()){
      const size=cost(JSON.stringify(entry))+1;
      if(!compact && size<=space){
        projection.in_time.unshift(entry);space-=size;
      }else{
        const record={id:entry.id,time:entry.time,desc:'',...(canRead?{section:entry.id}:{})};
        projection.in_time.unshift(record);space-=cost(JSON.stringify(record))+1;
      }
    }
    // Fill remaining space with whole Unicode code points; JSON escaping is
    // counted so a string containing control characters cannot overrun the budget.
    if(!compact && space>0){
      let low=0,high=memory.convolution.length;
      while(low<high){
        const mid=Math.ceil((low+high)/2);
        if(cost(JSON.stringify(memory.convolution.slice(0,mid)))<=space)low=mid;
        else high=mid-1;
      }
      if(low<memory.convolution.length && /[\uD800-\uDBFF]/u.test(memory.convolution.charAt(low-1)))low--;
      projection.convolution=memory.convolution.slice(0,low);
    }
    if(projection.convolution===memory.convolution)delete projection.source.summaryPartial;
    // Metadata for several skipped notes may itself fill a very small budget.
    // The source still addresses every record, including any removed descriptor.
    while(projection.in_time.length && cost(JSON.stringify(projection))>budget)
      projection.in_time.shift();
    return cache(projection);
  }
  return {project,read};
}
