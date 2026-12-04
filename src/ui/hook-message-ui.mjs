export function isVisibleHookMessage(message) {
  return message?.source?.type === 'hook-message' && message?.source?.visibility === 'visible';
}

export function isHiddenHookMessage(message) {
  return message?.source?.type === 'hook-message' && message?.source?.visibility === 'hidden';
}

export function isHookMessage(message) {
  return message?.source?.type === 'hook-message';
}
