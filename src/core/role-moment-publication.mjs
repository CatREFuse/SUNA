import { hashIdentity, MOMENT_TOOL, wallTime } from './role-activity-time.mjs';

const MAX_IMAGES = 4;
const OWNED_URL = /^\/media-local\/([a-f0-9]{64}\.(?:png|jpg|gif|webp))$/;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
export const MOMENT_PUBLICATION = Object.freeze({
  name: MOMENT_TOOL,
  description: '在本次内部动态任务中发表一篇 SUNA 角色动态。text 为正文，location 和 imageRefs 可省略。只允许本轮明确列出的图片引用。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['text'],
    properties: {
      text: { type: 'string', minLength: 1, maxLength: 4000 },
      location: { type: 'string', minLength: 1, maxLength: 120 },
      imageRefs: { type: 'array', maxItems: MAX_IMAGES, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 240 } },
    },
  },
  terminate: true,
});
const messageIdentity = (message, index) => message.id + '#' + index;
function ownedImages(messages, characterId, conversationId) {
  const images = new Map();
  for (const message of [...messages].reverse()) {
    if (message.conversationId !== conversationId || message.sender?.type !== 'character' || message.sender?.id !== characterId ||
        message.status !== 'delivered' || typeof message.id !== 'string') continue;
    for (const [index, block] of (message.blocks ?? []).entries()) {
      const match = block?.type === 'image' && typeof block.url === 'string' && OWNED_URL.exec(block.url);
      if (!match) continue;
      const ref = messageIdentity(message,index);
      images.set(ref, { url: block.url, relative: match[1], alt: typeof block.alt === 'string' ? block.alt.slice(0,200) : '动态图片' });
      if (images.size >= 12) return images;
    }
  }
  return images;
}
export function momentInput(slot) {
  return [
    '这是 SUNA 动态计划的内部任务，不是一条聊天消息。请根据你的人设、已知状态及会话背景推演当前行程，写一篇符合角色的朋友圈动态。',
    '计划时间：' + slot.date + ' ' + wallTime(slot.minute) + '（' + slot.timeZone + '）。场景可以是角色创作，不要把推演写成已核实的现实行动。',
    '只调用 ' + MOMENT_TOOL + ' 提交一次；不要聊天回复或对外发送。没有合适的授权本地图片就只写文字。地点可省略。',
  ].join('\n');
}
export function createMomentPublication({ occurrence, characterId, conversationId, getMessages, mayUseImages, verifyMedia, readPost, writePost, assertCurrent, clock }) {
  const collect = (messages = getMessages()) => mayUseImages() ? ownedImages(messages, characterId, conversationId) : new Map();
  const fingerprintFor = value => hashIdentity([value.text, value.location, value.imageRefs]);
  const receipt = (post, duplicate) => ({ status: 'completed', postId: post.id, duplicate, terminate: true });
  let publishing;
  function withInput(_input, messages) {
    // Keep the actual internal task even if the user-input template omits
    // {{user_input}}. The Host binds this task separately from chat messages.
    const refs = [...collect(messages).keys()];
    return momentInput(occurrence) + (refs.length ? '\n当前可引用的本角色已发送图片：' + JSON.stringify(refs) : '');
  }
  function parse(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !['text','location','imageRefs'].includes(key))) fail('INVALID_ARGUMENT','动态内容格式无效');
    const {text, location, imageRefs = []} = args;
    if (typeof text !== 'string' || !text.trim() || text.length > 4000 ||
        (location !== undefined && (typeof location !== 'string' || !location.trim() || location.length > 120)) ||
        !Array.isArray(imageRefs) || imageRefs.length > MAX_IMAGES || imageRefs.some(ref => typeof ref !== 'string' || !ref || ref.length > 240) ||
        new Set(imageRefs).size !== imageRefs.length) fail('INVALID_ARGUMENT','动态文字、地点或图片引用无效');
    return {text:text.trim(),location:location?.trim()??null,imageRefs:[...imageRefs]};
  }
  async function perform(value, fingerprint) {
    assertCurrent();
    const existing = readPost();
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('MOMENT_ALREADY_PUBLISHED','本次动态已发表');
      return receipt(existing,true);
    }
    const available = collect(), images = [];
    if (value.imageRefs.length && !mayUseImages()) fail('MOMENT_IMAGE_DENIED','当前角色没有动态图片权限');
    for (const ref of value.imageRefs) {
      const image = available.get(ref);
      if (!image) fail('MOMENT_IMAGE_INVALID','图片不属于本轮角色的主私聊已发布素材');
      await verifyMedia(image.relative);
      assertCurrent();
      if (!mayUseImages() || collect().get(ref)?.url !== image.url) fail('MOMENT_IMAGE_DENIED','图片授权已改变');
      images.push({id:hashIdentity([occurrence.id,ref]),url:image.url,alt:image.alt});
    }
    assertCurrent();
    if (images.length && (!mayUseImages() || value.imageRefs.some((ref,i)=>collect().get(ref)?.url!==images[i].url))) fail('MOMENT_IMAGE_DENIED','图片授权已改变');
    const post = writePost({id:occurrence.id, characterId, text:value.text, location:value.location, images, createdAt:clock(), scheduledAt:occurrence.scheduledAt, fingerprint});
    return receipt(post,false);
  }
  async function publish(args) {
    assertCurrent();
    const value = parse(args), fingerprint = fingerprintFor(value);
    if (publishing) {
      if (publishing.fingerprint !== fingerprint) fail('MOMENT_ALREADY_PUBLISHING','本次动态正在发表');
      await publishing.task;
      assertCurrent();
      return receipt(readPost(), true);
    }
    const task = perform(value,fingerprint);
    publishing = {fingerprint,task};
    try { return await task; } finally { if (publishing?.task === task) publishing = undefined; }
  }
  return {publish,withInput};
}
