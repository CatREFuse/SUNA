// Channel timelines also place autonomous role messages on the right. Only a
// manual send belongs to the person using the composer.
export function latestOutgoingMessage(messages, conversation) {
  if (!conversation) return;
  return messages.findLast(message => message.conversationId === conversation.id && (
    message.localPending || (conversation.channel === 'desktop'
      ? message.sender.type === 'human' && message.sender.id === 'local-owner'
      : message.source?.type === 'manual' && message.source.actorId === 'local-owner' || conversation.kind === 'direct' && message.sender.type === 'human' && !!message.externalId)
  ));
}

// This deadline is a local presentation rule. It is never written as an
// admission, a platform receipt, or a conversation read cursor.
export function privateDisplayReadAt(message, conversation) {
  if (conversation?.kind !== 'direct' || message?.localPending || message?.status !== 'delivered' ||
      message.sender?.type !== 'human' || message.internal || message.deliveryUncertain) return;
  if (conversation.channel === 'desktop' ? message.sender.id !== 'local-owner' : !message.externalId) return;
  const persistedAt = Date.parse(message.createdAt);
  if (Number.isFinite(persistedAt)) return persistedAt + 2000;
}

export function outgoingStatus(message, directInput, conversation, displayTime) {
  if (!message || message.deliveryUncertain || ['failed', 'unknown', 'cancelled'].includes(message.localStatus ?? message.status)) return '';
  if (directInput && ['failed', 'unconsumed', 'unknown', 'cancelled'].includes(directInput.status)) return '';
  if (displayTime !== undefined) {
    const dueAt = privateDisplayReadAt(message, conversation);
    if (dueAt !== undefined) return displayTime >= dueAt ? '已读' : '已发送';
  }
  if (conversation?.channel !== 'desktop' && conversation?.kind === 'direct' && message.sender?.type === 'human' && message.externalId && message.roleReadAt) return '已读';
  if (conversation?.channel === 'desktop' && (message.recipientReadAt || directInput?.status === 'admitted')) return '已读';
  if (message.localPending) return message.localStatus === 'accepted' && conversation?.channel === 'desktop' ? '已发送' : '发送中';
  if (['sending','accepted'].includes(message.status)) return '发送中';
  return message.status === 'delivered' ? '已发送' : '';
}

// Only pending durable input or its still-running admitted turn can bridge the
// local read indicator to the processor. A historical read alone never can.
export const privateTypingDelay = 500;
export function privateProcessingInput({message,conversation,input,activity,now}) {
  const readAt=privateDisplayReadAt(message,conversation);
  if (readAt===undefined || now<readAt+privateTypingDelay || !input ||
      input.messageId!==message.id || input.conversationId!==conversation.id ||
      !conversation.participantIds.includes(input.characterId)) return;
  return ongoingPrivateInput(input,activity);
}

export function ongoingPrivateInput(input,activity) {
  if (!input) return;
  if (['queued','sending','accepted'].includes(input.status)) return input;
  if (input.status==='admitted' && input.runId &&
      activity.some(run=>run.runId===input.runId&&run.characterId===input.characterId)) return input;
}
