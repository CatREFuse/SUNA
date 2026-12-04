import {inputBudgetFromModel} from './final-context-budget.mjs';

// Native results carry only the call ID. Join them to the SDK journal's
// authenticated tool call before changing the model's image projection.
const defaultBudget=inputBudgetFromModel().images;

export function createReadImageHistory(events=[],{retainInspection=false,imageLimits=defaultBudget}={}){
  const reads=new Map(),results=new Map();
  let current,phaseStart,hasOtherTool=false;
  function observe(event){
    const data=event.data;
    if(event.type==='step/start'){
      if(!current||data.turn!==current.turn||hasOtherTool)phaseStart=data.step;
      current=data;
      hasOtherTool=false;
    }
    if(event.type==='tool/call'&&typeof data.callId==='string'){
      if(data.name==='read_image'){
        let key=null,view=null;
        if(retainInspection&&typeof data.arguments==='string')try{
          const args=JSON.parse(data.arguments);
          if(args&&typeof args==='object'&&!Array.isArray(args)){
            const keys=Object.keys(args).sort();
            key=JSON.stringify(args,keys);
            view=JSON.stringify(args,keys.filter(name=>name!=='file_path'));
          }
        }catch{}
        reads.set(data.callId,{turn:data.turn,step:data.step,key,view});
      }else {
        reads.delete(data.callId);
        if(current?.turn===data.turn&&current?.step===data.step)hasOtherTool=true;
      }
    }
    if(event.type==='tool/result'){
      const m=data.message,read=reads.get(m?.toolCallId);
      if(read&&m?.role==='tool'&&m.source?.kind==='tool'&&m.source.callId===m.toolCallId&&data.turn===read.turn&&data.step===read.step&&m.content?.some(b=>b.type==='image')){
        results.set(m.id,{...read,callId:m.toolCallId});
      }
    }
  }
  const ownResult=message=>{
    const result=results.get(message.id);
    return result&&message.role==='tool'&&message.toolCallId===result.callId&&
      message.source?.kind==='tool'&&message.source.callId===result.callId?result:undefined;
  };
  for(const event of events)observe(event);
  return {observe,ownsReadResult:message=>Boolean(ownResult(message)),project(messages){
    if(!current||!results.size)return messages;
    const keep=new Set(),seen=new Set(),seenContent=new Set(),reservedIds=new Set();
    let left=imageLimits.count??defaultBudget.count,bytesLeft=imageLimits.totalBytes??defaultBudget.totalBytes;
    if(retainInspection){
      const candidates=[];
      for(let i=messages.length-1;i>=0;i--){
        const message=messages[i],result=ownResult(message);
        const images=message.content.filter(block=>block.type==='image'&&block.offloaded!==true);
        if(!images.length)continue;
        if(!result){
          // These images already belong to the outgoing SDK request. Native
          // inspection history may consume only the remaining visual budget.
          left-=images.length;
          for(const {attachment} of images){
            bytesLeft-=attachment?.bytes??0;
            if(typeof attachment?.attachmentId==='string')reservedIds.add(attachment.attachmentId);
          }
          continue;
        }
        if(result.turn!==current.turn||result.step>=current.step||
          (result.step!==current.step-1&&result.step<phaseStart))continue;
        candidates.push({i,result,images});
      }

      // Reserve for the previous step's fresh tool output before older views.
      // JS sort is stable so recent results still win within each step.
      candidates.sort((a,b)=>b.result.step-a.result.step);
      for(const {i,result,images} of candidates){
        if(left<=0)break;
        if(result.key!==null){
          if(seen.has(result.key))continue;
          seen.add(result.key);
        }
        const bytes=images.reduce((sum,block)=>sum+(block.attachment?.bytes??0),0);
        const ids=images.map(block=>block.attachment?.attachmentId);
        if(ids.every(id=>reservedIds.has(id)))continue;
        const contentKey=result.view!==null&&ids.every(id=>typeof id==='string'&&id)?JSON.stringify([result.view,ids]):null;
        if((contentKey!==null&&seenContent.has(contentKey))||images.length>left||bytes>bytesLeft)continue;
        keep.add(i);
        if(contentKey!==null)seenContent.add(contentKey);
        left-=images.length;
        bytesLeft-=bytes;
      }
    }
    let projected=messages;
    for(const [i,m] of messages.entries()){
      const r=ownResult(m);
      if(!r||(retainInspection?keep.has(i):current.turn===r.turn&&current.step===r.step+1))continue;
      if(!m.content.some(b=>b.type==='image'))continue;
      if(projected===messages)projected=messages.slice();
      const text=retainInspection?'[图片已查看。]':'[历史图片已读取。如需再次查看，请用原文件路径调用 read_image。]';
      projected[i]={...m,content:m.content.map(block=>block.type==='image'?{type:'text',text}:block)};
    }
    return projected;
  }};
}
