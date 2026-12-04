import {createHash} from 'node:crypto';

const mediaPath = /^\/media-local\/([a-f0-9]{64})\.(?:png|jpg|gif|webp)$/;
const assetPath = /^\/assets-local\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/image\.(?:png|jpe?g|gif|webp)$/;
const hashPattern = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const validId = value => typeof value === 'string' && value.length > 0 &&
  value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value);
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const compareKey = (left, right) => right[0] - left[0] || compareText(right[1], left[1]);
const invalid = () => { throw Object.assign(new Error('相册查询参数或游标无效'), {code:'INVALID_ALBUM_QUERY'}); };

export function normalizeAlbumQuery({conversationId, characterId, limit = 40, cursor = null} = {}) {
  if (!validId(conversationId) || !validId(characterId)) invalid();
  if (typeof limit === 'string' && /^[1-9]\d{0,2}$/.test(limit)) limit = Number(limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) invalid();
  let after = null;
  if (cursor !== null) {
    if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,3500}$/.test(cursor)) invalid();
    try {
      const bytes = Buffer.from(cursor, 'base64url');
      if (bytes.toString('base64url') !== cursor) invalid();
      const value = JSON.parse(bytes.toString('utf8'));
      if (!Array.isArray(value) || value.length !== 5 || value[0] !== 1 ||
          value[1] !== conversationId || value[2] !== characterId ||
          !Number.isSafeInteger(value[3]) || Math.abs(value[3]) > 8.64e15 ||
          typeof value[4] !== 'string' || !hashPattern.test(value[4])) invalid();
      after = [value[3], value[4]];
    } catch { invalid(); }
  }
  return {conversationId, characterId, limit, after};
}

/** A Channel private chat belongs to its bound account. A group also admits
 * roles from accounts actually recorded as sharing that same conversation. */
export function canReadAlbumConversation(conversation, characterId, accounts) {
  if (!Array.isArray(conversation?.participantIds) || !conversation.participantIds.includes(characterId) ||
      !['direct', 'group'].includes(conversation.kind) ||
      conversation.hidden === true || conversation.deletedAt) return false;
  if (conversation.channel === 'desktop') return true;

  const target = conversation.channelTarget;
  if (conversation.channel !== 'onebot' || typeof target?.platform !== 'string' ||
      !validId(target.accountId) || target.kind !== (conversation.kind === 'direct' ? 'private' : 'group')) return false;
  const accountIds = new Set([target.accountId]);
  if (target.kind === 'group' && Array.isArray(conversation.channelAccountIds)) {
    for (const id of conversation.channelAccountIds) accountIds.add(id);
  }
  return accounts.some(account => account?.characterId === characterId &&
    account.platform === target.platform && accountIds.has(account.accountId));
}

export function* conversationImages(messages, conversationIds) {
  for (const message of messages) {
    if (!conversationIds.has(message.conversationId) || !validId(message.id) ||
        !Number.isSafeInteger(message.sequence) || message.sequence < 1 ||
        message.hidden === true || message.deletedAt || message.internal || message.source?.internal ||
        message.status !== 'delivered' || !['character','human'].includes(message.sender?.type)) continue;

    const source = {kind:'conversation', conversationId:message.conversationId,
      messageId:message.id, sequence:message.sequence};
    const blockUrls = new Set();
    if (Array.isArray(message.blocks)) {
      for (const [blockIndex, block] of message.blocks.entries()) {
        if (block?.type !== 'image' || typeof block.url !== 'string' || !mediaPath.test(block.url)) continue;
        blockUrls.add(block.url);
        yield {url:block.url, createdAt:message.createdAt, source:{...source, blockIndex}};
      }
    }
    // Older composer records may retain the admitted image descriptor only.
    if (!Array.isArray(message.attachments)) continue;
    for (const attachment of message.attachments) {
      if (attachment?.kind !== 'image' || attachment.conversationId !== message.conversationId ||
          !validId(attachment.id) || typeof attachment.url !== 'string' ||
          blockUrls.has(attachment.url) || !mediaPath.test(attachment.url)) continue;
      yield {url:attachment.url, createdAt:message.createdAt,
        source:{...source, blockIndex:null, attachmentId:attachment.id}};
    }
  }
}

export function* publishedImages(post) {
  if (!validId(post?.postId) || !Array.isArray(post.images)) return;
  for (const [imageIndex, image] of post.images.entries()) {
    if (typeof image?.url !== 'string' || (!mediaPath.test(image.url) && !assetPath.test(image.url))) continue;
    yield {url:image.url, sha256:image.sha256, createdAt:post.createdAt,
      source:{kind:'moment', momentId:post.postId, imageIndex}};
  }
}

function* momentImages(listMomentImages, characterId) {
  if (typeof listMomentImages !== 'function') return;
  let before = null;
  const cursors = new Set();
  do {
    const {items, nextCursor} = listMomentImages(characterId, {limit:100, before});
    if (!Array.isArray(items) || items.length > 100 ||
        (nextCursor !== null && (typeof nextCursor !== 'string' || !nextCursor ||
          cursors.has(nextCursor) || !items.length))) {
      throw new Error('Invalid published moment image page');
    }
    for (const post of items) {
      if (post?.characterId === characterId) yield* publishedImages(post);
    }
    before = nextCursor;
    if (before !== null) cursors.add(before);
  } while (before !== null);
}

/** Resolve deduplication across both sources before applying the page boundary.
 * Only storage-authenticated digests may be passed in by the moment adapter. */
export function projectRoleAlbum(query, {messages, conversationIds, listMomentImages}) {
  const newest = new Map();
  function add(candidate) {
    const row = albumRow(candidate);
    if (!row) return;
    const {key, tie, item:{id}} = row;
    const prior = newest.get(id);
    if (prior && (compareKey(prior.key, key) < 0 ||
        (compareKey(prior.key, key) === 0 && prior.tie <= tie))) return;
    newest.set(id, row);
  }
  for (const candidate of conversationImages(messages, conversationIds)) add(candidate);
  for (const candidate of momentImages(listMomentImages, query.characterId)) add(candidate);
  const page = [...newest.values()]
    .filter(row => query.after === null || compareKey(row.key, query.after) > 0)
    .sort((left, right) => compareKey(left.key, right.key))
    .slice(0, query.limit + 1);
  return albumPage(query, page);
}

export function albumRow({url, sha256, source, createdAt}) {
  const time = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(time)) return null;
  const id = mediaPath.exec(url)?.[1] ??
    (typeof sha256 === 'string' && hashPattern.test(sha256) ? sha256 : digest(url));
  return {key:[time, id], tie:JSON.stringify([source, url]), item:{id, url, createdAt:new Date(time).toISOString(), source}};
}

export function albumPage(query, page) {
  const hasNext = page.length > query.limit;
  if (hasNext) page.pop();
  const nextCursor = hasNext ? Buffer.from(JSON.stringify([
    1, query.conversationId, query.characterId, ...page.at(-1).key
  ])).toString('base64url') : null;
  return {items:page.map(row => row.item), nextCursor};
}
