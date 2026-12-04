import {validNavigationId} from './management-destination.mjs';

export function petChatConversation(conversations, characterId) {
  if (!validNavigationId(characterId)) return undefined;
  const matches = conversations.filter(conversation =>
    conversation.channel === 'desktop' &&
    conversation.kind === 'direct' &&
    conversation.active !== false &&
    conversation.participantIds?.length === 1 &&
    conversation.participantIds[0] === characterId);
  return matches.length === 1 ? matches[0] : undefined;
}

export function petChatTarget(snapshot, characterId) {
  if (!validNavigationId(characterId) ||
      !snapshot.characters?.some(character => character.id === characterId)) {
    throw new Error('桌宠角色不存在');
  }
  return petChatConversation(snapshot.conversations ?? [], characterId);
}
