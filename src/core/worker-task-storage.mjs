// Only completed jobs are non-resumable. Failed and cancelled jobs retain their
// frozen inputs for explicit replay, detached from the public/listable payload.
import {gzipSync,gunzipSync} from 'node:zlib';

export function splitWorkerTask(task){
  if(task.engine!=='suna-worker-v1'||!['completed','cancelled','failed'].includes(task.status))return {task};
  const {frozenSnapshot,diarySnapshots,dreamSampled,related,...summary}=task;
  const checkpoint={},stepDetails={};
  let changed=false;
  for(const [key,value] of Object.entries({frozenSnapshot,diarySnapshots,dreamSampled,related}))if(value!==undefined){
    changed=true;
    if(task.status!=='completed')checkpoint[key]=value;
  }
  if(task.status==='completed'){
    if(task.request?.messages){const {messages,...meta}=task.request;summary.request=meta;checkpoint.requestMessages=messages;changed=true;}
    if(task.args?.input!==undefined){const {input,...args}=task.args;summary.args=args;checkpoint.input=input;changed=true;}
    if(task.result!==undefined){delete summary.result;checkpoint.result=task.result;changed=true;}
  }
  if(Array.isArray(task.steps))summary.steps=task.steps.map((step,i)=>{
    const next={...step},detail={};
    if(step.source&&typeof step.source==='object'){
      const {sourceMessages,a2aFactEvidence,frozenEntryIds,frozenConvolution,sourceBoundary,...source}=step.source;
      const removed=Object.fromEntries(Object.entries({sourceMessages,a2aFactEvidence,frozenEntryIds,frozenConvolution,sourceBoundary}).filter(([,v])=>v!==undefined));
      if(Object.keys(removed).length){next.source=source;changed=true;if(task.status!=='completed')detail.source=removed;}
    }
    if(task.status==='completed')for(const key of ['result','persistedResult'])if(step[key]!==undefined){
      detail[key]=step[key];delete next[key];changed=true;
    }
    if(Object.keys(detail).length)stepDetails[i]=detail;
    return next;
  });
  if(Object.keys(stepDetails).length)checkpoint.stepDetails=stepDetails;
  return {task:changed?summary:task,...(Object.keys(checkpoint).length?{checkpoint:gzipSync(JSON.stringify(checkpoint))}:{})};
}

export function restoreWorkerTask(task,checkpoint){
  if(!checkpoint||!task)return task;
  const {stepDetails,requestMessages,input,...fields}=JSON.parse(gunzipSync(checkpoint));
  const restored={...task,...fields};
  if(input!==undefined)restored.args={...task.args,input};
  if(requestMessages)restored.request={...task.request,messages:requestMessages};
  if(stepDetails)restored.steps=restored.steps.map((step,i)=>{
    const detail=stepDetails[i];if(!detail)return step;
    return {...step,...detail,...(detail.source?{source:{...step.source,...detail.source}}:{})};
  });
  return restored;
}

export function ensureWorkerRecovery(db){
  db.exec("CREATE TABLE IF NOT EXISTS worker_task_recovery(task_id TEXT PRIMARY KEY,checkpoint BLOB NOT NULL); CREATE TRIGGER IF NOT EXISTS worker_recovery_delete AFTER DELETE ON entities WHEN OLD.kind='worker-task' BEGIN DELETE FROM worker_task_recovery WHERE task_id=OLD.id; END;");
}
