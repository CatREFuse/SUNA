import {setTimeout as sleep} from 'node:timers/promises';

const noticeText='沙之书下线通知\nDSH 即将因维护离线。';
const receiptId=value=>typeof value==='string'&&/^-?\d{1,24}$/.test(value)||Number.isSafeInteger(value);
const targetKey=target=>JSON.stringify([target.accountId,target.characterId,target.pluginId,target.administratorUid,target.expectedSelfId]);
const blocked=(message,code='RUNTIME_MAINTENANCE_NOTICE_UNCONFIRMED')=>Object.assign(new Error(message),{code,status:409});

async function bounded(signal,operation){
  signal.throwIfAborted();
  let aborted;
  const cancellation=new Promise((_,reject)=>{
    aborted=()=>reject(signal.reason);
    signal.addEventListener('abort',aborted,{once:true});
  });
  try{return await Promise.race([cancellation,operation()]);}
  finally{signal.removeEventListener('abort',aborted);}
}

// A child object is an incarnation owned by this server. The notices and their
// receipts cannot be reused for a replacement child or lost at HTTP retry.
export function createRuntimeMaintenanceNotices({channel,log=()=>{},timeoutMs=12000,delay=sleep}){
  const batches=new WeakMap();
  const targets=()=>channel.maintenanceTargets().sort((left,right)=>left.accountId.localeCompare(right.accountId));
  const sameTargets=(batch,current)=>current.length===batch.keys.length&&current.every((target,index)=>targetKey(target)===batch.keys[index]);
  function confirmCurrent(batch){
    if(!sameTargets(batch,targets())||batch.rows.some(row=>!channel.current(row.target,row.lease)))throw blocked('渠道账号或管理员绑定已变化，运行时仍在运行。');
    if(batch.rows.some(row=>row.status!=='confirmed'))throw blocked('下线通知未确认，运行时仍在运行。');
  }
  async function notify(batch,signal){
    if(!sameTargets(batch,targets()))throw blocked('渠道账号或管理员绑定已变化，运行时仍在运行。');
    const budget=AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]);
    try{
      // Prepare every target before the first send. A disconnected account
      // cannot be silently omitted just because another one is ready.
      await Promise.all(batch.rows.map(async row=>{
        if(row.lease&&channel.current(row.target,row.lease))return;
        row.lease=await bounded(budget,()=>channel.prepare(row.target,{signal:budget}));
        if(!row.lease)throw Error('MAINTENANCE_NOTICE_TARGET_UNAVAILABLE');
        if(row.status==='confirmed')row.status='sent';
      }));
      await Promise.allSettled(batch.rows.map(async row=>{
        if(row.status==='new'){
          budget.throwIfAborted();
          row.status='unknown'; // Set before invoking the transport.
          try{
            const response=await bounded(budget,()=>channel.send(row.target,row.lease,noticeText,{signal:budget}));
            if(response?.status==='ok'&&Number(response.retcode)===0&&receiptId(response.data?.message_id)){
              row.receipt=response.data.message_id;
              row.status='sent';
            }
          }catch(error){
            if(error?.preDispatch===true)row.status='new';
          }
        }
        if(row.status!=='sent')return;
        for(let attempt=0;attempt<4;attempt++){
          if(attempt)await delay(450,undefined,{signal:budget});
          try{
            if(await bounded(budget,()=>channel.confirmMaintenance(row.target,row.lease,row.receipt,noticeText,{signal:budget}))){
              row.status='confirmed';
              return;
            }
          }catch{budget.throwIfAborted();}
        }
      }));
      confirmCurrent(batch);
      log('channel.maintenance-notice',{status:'confirmed',targets:batch.rows.length});
      return ()=>{signal.throwIfAborted();confirmCurrent(batch);};
    }catch(error){
      log('channel.maintenance-notice',{status:'unconfirmed',confirmed:batch.rows.filter(row=>row.status==='confirmed').length,targets:batch.rows.length});
      if(signal.aborted)throw signal.reason;
      if(error?.code==='RUNTIME_MAINTENANCE_NOTICE_UNCONFIRMED')throw error;
      throw blocked('下线通知未确认，运行时仍在运行。');
    }
  }
  return (owner,{signal})=>{
    let batch=batches.get(owner);
    if(batch?.task)return batch.task;
    const configured=targets();
    if(!batch||!sameTargets(batch,configured)&&batch.rows.every(row=>row.status==='new')){
      batch={keys:configured.map(targetKey),rows:configured.map(target=>({target,status:'new'}))};
      batches.set(owner,batch);
    }
    const work=notify(batch,signal);
    batch.task=work;
    const clear=()=>{if(batch.task===work)batch.task=null;};
    work.then(clear,clear);
    return work;
  };
}
