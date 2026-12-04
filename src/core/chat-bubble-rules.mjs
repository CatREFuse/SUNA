export const SEMANTIC_BUBBLE_RULES = `日常聊天按自然语义组织为多个短气泡：一个完整意思使用一个独立的 <dialog>；话题转换、补充说明或情绪收尾另起 <dialog>。需要多段时连续输出多个并列 <dialog>，不要把多个自然段塞进一个 <dialog>。一个完整短回答可以只发一个气泡，不逐字逐句切碎。技术说明、清单、引用、代码保持完整结构，不为拆气泡删减信息。`;

export const CHANNEL_INLINE_RULE = 'Channel 私聊和群聊中，所有发给用户的消息正文绝对禁止使用 Markdown 内联标记，包括粗体、斜体、删除线、行内代码、Markdown 链接和图片语法。用普通文字表达强调，网址直接写完整 URL，保留文件名和标识符中的原有字符；图片通过图片附件发送。此要求适用于每个 <dialog> 的正文。';

export function channelTextRule(channel) {
  return channel && channel !== 'desktop' && channel !== 'a2a' ? CHANNEL_INLINE_RULE : '';
}

/** Adapt executable instructions only; never split user content or old messages. */
export function withSemanticBubbleRules(value, channel) {
  const text = String(value ?? '');
  const base = text.includes(SEMANTIC_BUBBLE_RULES) ? text : `${text}${text ? '\n\n' : ''}${SEMANTIC_BUBBLE_RULES}`;
  const rule = channelTextRule(channel);
  return rule && !base.includes(rule) ? base + '\n\n' + rule : base;
}

export function sendMessageDescription(value, channel) {
  const text = channelTextRule(channel) ? String(value ?? '').replace(
    '<dialog>文字</dialog>：无属性、无嵌套，正文支持 Markdown，不使用代码块和表格。',
    '<dialog>文字</dialog>：无属性、无嵌套，正文使用纯文本。') : value;
  return withSemanticBubbleRules(text, channel);
}
