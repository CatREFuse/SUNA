const fail=()=>{throw Object.assign(new Error('引用触发消息必须为布尔值'),{code:'INVALID_REPLY_REFERENCE'});};

export function validateReplyToTrigger(value,{inherit=false}={}){
  if(inherit&&value===null)return null;
  if(typeof value!=='boolean')fail();
  return value;
}

export function replyToTriggerEnabled(character,conversation){
  return typeof conversation?.replyToTrigger==='boolean'?conversation.replyToTrigger:character?.replyToTrigger!==false;
}

/** Host-owned anchor only. Neither model arguments nor message text select a quote. */
export function channelReplyReference(options={}){
  if(!replyToTriggerEnabled(options.character,options.conversation))return null;
  return verifiedChannelReplySource(options);
}

export function verifiedChannelReplySource({character,conversation,anchorId,replyLease,findMessage}={}){
  if(conversation?.channel==='desktop'||conversation?.kind!=='group'||!conversation.participantIds?.includes(character?.id))return null;
  const target=conversation.channelTarget;
  if(!target?.accountId||!target.platform||target.kind!=='group'||typeof anchorId!=='string'||!anchorId||typeof findMessage!=='function')return null;
  // Message identifiers obtained by another connection are not transferable.
  if(replyLease&&(replyLease.platform!==target.platform||replyLease.conversationId!==conversation.id||
    (replyLease.characterId!==undefined&&replyLease.characterId!==character.id)||
    ['targetId','externalTargetId','kind'].some(key=>replyLease[key]!==undefined&&replyLease[key]!==target[key])))return null;
  const original=findMessage(anchorId);
  if(!original||original.id!==anchorId||original.conversationId!==conversation.id||original.status!=='delivered'||
    original.internal||original.source?.internal||original.hidden===true||original.deletedAt||original.channelRecalledAt||['ttm','event-message','hook-message','system'].includes(original.source?.type)||!['human','character'].includes(original.sender?.type)||
    typeof original.externalId!=='string'||!original.externalId)return null;
  if(original.channelExternalIds)return Object.hasOwn(original.channelExternalIds,replyLease?.accountId??target.accountId)?original.id:null;
  if(replyLease&&replyLease.accountId!==target.accountId)return null;
  const sourceAccount = original.admissionAccountId ?? original.receipt?.accountId;
  if(sourceAccount !== undefined && sourceAccount !== (replyLease?.accountId ?? target.accountId))return null;
  return original.id;
}
