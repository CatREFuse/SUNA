// Host-only port. No renderer, model arguments or connector config selects an administrator.
export function createStartupNotificationChannel({router,host}){
  const numeric=value=>typeof value==='string'&&/^\d{5,20}$/.test(value);
  function state(target){
    let record,connection;try{record=router.account(target.accountId);connection=host.connection(target.accountId);}catch{return null;}
    const permission=router.permissionStatus({accountId:target.accountId,characterId:target.characterId});
    if(record.platform!=='qq'||record.characterId!==target.characterId||record.pluginId!==target.pluginId||record.administratorUid!==target.administratorUid||!permission.ready||permission.administratorUid!==target.administratorUid||!numeric(record.administratorUid)||connection.status!=='connected'||connection.enabled===false||connection.disposed||record.enabled===false||record.disabled===true||record.config?.enabled===false||record.config?.disabled===true)return null;
    const selfId=String(record.config?.expectedSelfId||record.selfId||'');
    if(!selfId||String(record.selfId??'')!==selfId||target.expectedSelfId&&target.expectedSelfId!==selfId)return null;
    return {record,config:record.config,connection,generation:connection.generation,selfId};
  }
  const unchanged=(target,lease)=>{const current=state(target);return current&&current.record===lease.record&&current.config===lease.config&&current.connection===lease.connection&&current.generation===lease.generation&&current.selfId===lease.selfId;};
  const ok=result=>result?.status==='ok'&&Number(result.retcode)===0;
  const exactMessage=(message,id,lease,text)=>String(message?.message_id??'')===String(id)&&
    message.message_type==='private'&&String(message.sender?.user_id??message.user_id??'')===lease.selfId&&
    (Array.isArray(message.message)&&message.message.length>0&&message.message.every(part=>part?.type==='text'&&typeof part.data?.text==='string')&&message.message.map(part=>part.data.text).join('')===text||message.raw_message===text);
  return {
    maintenanceTargets(){return router.list().connections.flatMap(item=>{
      // Include enabled bound accounts outside NapCat as well. If their
      // connector cannot verify delivery, preparation fails before any send.
      if(typeof item.administratorUid!=='string'||!item.administratorUid)return [];
      const record=router.account(item.accountId);
      if(record.enabled===false||record.disabled===true||record.config?.enabled===false||record.config?.disabled===true)return [];
      return [{accountId:item.accountId,characterId:item.characterId,pluginId:item.pluginId,administratorUid:item.administratorUid,expectedSelfId:String(item.config?.expectedSelfId||item.selfId||'')}];
    });},
    current:unchanged,
    async confirmMaintenance(target,lease,id,text,{signal}){
      if(signal.aborted||!unchanged(target,lease))return false;
      let message;try{const result=await host.execute(target.accountId,'get_msg',{message_id:id});if(ok(result))message=result.data;}catch{}
      if(signal.aborted||!unchanged(target,lease))return false;
      if(exactMessage(message,id,lease,text)){
        const peer=message.target_id??message.peer_id;
        if(peer!==undefined&&peer!==null&&String(peer)!=='')return String(peer)===target.administratorUid;
      }
      // Some NapCat private get_msg receipts omit the peer. Query only the
      // exact trusted administrator's private history to verify that receipt.
      const history=await host.execute(target.accountId,'get_friend_msg_history',{user_id:target.administratorUid,count:4,disable_get_url:true,parse_mult_msg:false});
      return !signal.aborted&&!!unchanged(target,lease)&&ok(history)&&Array.isArray(history.data?.messages)&&history.data.messages.length<=4&&history.data.messages.some(item=>
        exactMessage(item,id,lease,text)&&[item.target_id,item.peer_id].every(peer=>peer===undefined||peer===null||String(peer)===''||String(peer)===target.administratorUid));
    },
    targets(){return router.list().connections.filter(a=>a.platform==='qq'&&numeric(a.administratorUid)&&a.administratorStatus?.ready).map(a=>({accountId:a.accountId,characterId:a.characterId,pluginId:a.pluginId,administratorUid:a.administratorUid,expectedSelfId:String(a.config?.expectedSelfId||a.selfId||'')}));},
    async prepare(target,{signal}){
      signal.throwIfAborted();const lease=state(target);if(!lease)return null;
      const status=await host.execute(target.accountId,'get_status');signal.throwIfAborted();
      if(status?.status!=='ok'||Number(status.retcode)!==0||status.data?.online!==true||status.data?.good===false||!unchanged(target,lease))return null;
      const identity=await host.execute(target.accountId,'get_login_info');signal.throwIfAborted();
      if(identity?.status!=='ok'||Number(identity.retcode)!==0||String(identity.data?.user_id)!==lease.selfId||!unchanged(target,lease))return null;
      return lease;
    },
    async send(target,lease,text,{signal}){
      if(signal.aborted||!unchanged(target,lease))throw Object.assign(new Error('STARTUP_TARGET_CHANGED'),{preDispatch:true});
      return host.execute(target.accountId,'send_msg',{message_type:'private',user_id:target.administratorUid,message:[{type:'text',data:{text}}]});
    }
  };
}
