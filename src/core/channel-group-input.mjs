import {supplementalMessageBlocks} from './message-text-projection.mjs';
import {mentionContextText, qqMentionId} from './channel-mentions.mjs';
import {channelCitationParent, hasChannelCitation, withChannelCitations} from './message-citation.mjs';

const quote=value=>JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,char=>({ '<':'\\u003c','>':'\\u003e','&':'\\u0026','\u2028':'\\u2028','\u2029':'\\u2029' })[char]);
export function selectChannelGroupHistory(messages,{conversationId,maxSequence=Infinity,limit=32,requiredMessageId}={}){
  if(!Array.isArray(messages)||!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Object.assign(new Error('群聊回溯参数无效'),{code:'GROUP_HISTORY_INVALID'});
  const unique=[...new Map(messages.map(message=>[message.id,message])).values()];
  const eligible=unique.filter(message=>message.conversationId===conversationId&&Number.isSafeInteger(message.sequence)&&message.sequence<=maxSequence&&['human','character'].includes(message.sender?.type)&&!message.internal&&!message.source?.internal&&!message.hidden&&!message.deletedAt&&!message.channelRecalledAt).sort((a,b)=>a.sequence-b.sequence);
  let selected=eligible.slice(-limit);
  const required=requiredMessageId&&eligible.find(message=>message.id===requiredMessageId);
  if(required&&!selected.some(message=>message.id===required.id))selected=[required,...selected.slice(1)].sort((a,b)=>a.sequence-b.sequence);
  return structuredClone(selected);
}

function visibleGroupMessage(message, trigger) {
  return message.conversationId === trigger.conversationId &&
    Number.isSafeInteger(message.sequence) && message.sequence <= trigger.sequence &&
    ['human', 'character'].includes(message.sender?.type) &&
    !message.internal && !message.source?.internal && !message.hidden && !message.deletedAt && !message.channelRecalledAt;
}

function publicAuthor(message) {
  return { id: message.sender.id, type: message.sender.type, name: message.sender.name };
}

function quoteFor(message, visible) {
  if (!hasChannelCitation(message)) return undefined;
  const parent = channelCitationParent(message, visible)?.message;
  return parent ? { status: 'visible', messageId: parent.id, author: publicAuthor(parent) } : { status: 'unavailable' };
}

function mentionsFor(message, characterId) {
  const targets = message.groupAddressing?.targets;
  if (!Array.isArray(targets)) return [];
  return targets.slice(0, 128).flatMap(target => {
    const userId = qqMentionId(target?.userId);
    if (!userId) return [];
    const targetKind = userId === 'all' ? 'all' : target.characterIds?.includes(characterId) ? 'current_character' : 'other';
    return [{ target: targetKind, ...(targetKind === 'other' ? { userId } : {}) }];
  });
}

function projectBlock(block) {
  if (block.type === 'mention') return { type: 'text', text: mentionContextText(block) };
  const text = block.type === 'text' || block.type === 'unavailable' ? String(block.text ?? '') :
    block.type === 'image' ? String(block.alt || '图片，尚未识别') : block.type === 'video' ? '视频' : '媒体';
  return { type: 'text', text };
}

export {channelGroupGuidance} from '../../plugins/suna-dsh/group-history.mjs';

/** Every default/custom input template receives the same bounded public group window. */
export function withChannelGroupInput(input, { messages, trigger, characterId, route, batchKind, projectSender, citations = false } = {}) {
  const visible = messages.filter(message => visibleGroupMessage(message, trigger));
  const history = visible.map(message => {
    const replyTo = quoteFor(message, visible);
    const blocks = supplementalMessageBlocks(message);
    return {
      id: message.id,
      sequence: message.sequence,
      sender: typeof projectSender === 'function' ? projectSender(message) : publicAuthor(message),
      text: String(message.text ?? ''),
      ...(blocks.length ? {blocks:blocks.map(projectBlock)} : {}),
      mentions: mentionsFor(message, characterId),
      ...(replyTo ? { replyTo } : {}),
    };
  });
  const replyAnchorId = Object.hasOwn(trigger, 'replyAnchorId') ? trigger.replyAnchorId :
    route === 'ambient' ? null : trigger.id;
  const data = {
    characterId,
    route,
    batchKind,
    triggerMessageId: replyAnchorId,
    replyAnchorId,
    ...(trigger.id !== replyAnchorId ? { latestBatchMessageId: trigger.id } : {}),
    messages: history,
  };
  const rendered = citations ? withChannelCitations(input, visible, trigger) : input;
  return `${String(rendered ?? '')}\n\n<suna_channel_group>\n${quote(data)}\n</suna_channel_group>`;
}
