const minute = 60_000;
const day = 1440;
const milestones = [10, 30, 60, 180, 360, 720];

function latestMilestone(elapsed) {
  if (elapsed >= day) return Math.floor(elapsed / day) * day;
  return milestones.findLast(value => value <= elapsed);
}

function quiet(at) {
  const hour = new Date(at).getHours();
  return hour >= 2 && hour < 9;
}

export function proactiveEnabled(value) {
  if (typeof value !== 'boolean') throw Object.assign(new Error('主动消息设置必须是布尔值'), {code:'INVALID_ARGUMENT'});
  return value;
}

export function proactiveScope(person, conv, {mainConversation, permissionStatus, canReply}) {
  if (!person || person.proactiveMessagesEnabled !== true || !conv || conv.hidden || conv.deletedAt ||
      conv.kind !== 'direct' || conv.participantIds?.length !== 1 || conv.participantIds[0] !== person.id ||
      conv.replyEnabled === false) return null;
  const base = {characterId:person.id, conversationId:conv.id};
  if (conv.channel === 'desktop')
    return mainConversation(person.id)?.id === conv.id ? {...base, peerId:'local-owner'} : null;
  const target = conv.channelTarget;
  if (conv.channel !== 'onebot' || target?.kind !== 'private' || !target.accountId || !target.externalTargetId) return null;
  const request = {character:person, conversation:conv, accountId:target.accountId, strictAccount:true};
  const status = permissionStatus?.(request);
  if (!status?.ready || status.accountId !== target.accountId || status.characterId !== person.id ||
      status.administratorUid !== target.externalTargetId || canReply?.(request) !== true) return null;
  return {...base, accountId:target.accountId, peerId:target.externalTargetId};
}

// The durable claim precedes every asynchronous step. A crash, clock rollback,
// or second service using the same book cannot replay a claimed milestone.
export function createProactiveScheduler({db, scopes, scopeFor, clock, dispatch, onError}) {
  const active = new Map(), pending = new Set();
  let stopped = false, lastTick = new Date(clock()).getTime();
  db.exec(`CREATE TABLE IF NOT EXISTS proactive_claims(
    scope TEXT PRIMARY KEY, anchor_sequence INTEGER NOT NULL, milestone INTEGER NOT NULL
  ) WITHOUT ROWID`);
  const human = "json_extract(payload,'$.role')='user' AND json_extract(payload,'$.sender.type')='human'";
  db.exec(`CREATE INDEX IF NOT EXISTS proactive_human_messages ON messages(conversation_id,sequence DESC) WHERE ${human}`);
  function humanPeer(table) {
    const field = key => `json_extract(${table}.payload,'$.${key}')`;
    return `${field('role')}='user' AND ${field('sender.type')}='human' AND ${field('sender.id')}=$peer
      AND coalesce(${field('sender.automatic')},0)=0
      AND (($local=1 AND ${field('sender.source')}='desktop') OR ($local=0 AND ${field('externalId')} IS NOT NULL))`;
  }
  const latestHuman = db.prepare(`SELECT id,sequence,json_extract(payload,'$.createdAt') AS at FROM messages
    WHERE conversation_id=$conversation AND ${humanPeer('messages')} ORDER BY sequence DESC LIMIT 1`);
  // Historical replies carry the originating run ID. Require that run's own
  // human input in this conversation, so internal tasks and bot chatter never
  // acquire authority merely by appearing after a genuine exchange.
  const latestReply = db.prepare(`SELECT m.id,m.sequence,
      coalesce(json_extract(m.payload,'$.deliveredAt'),json_extract(m.payload,'$.createdAt')) AS at
    FROM messages m
    JOIN runs r ON r.id=json_extract(m.payload,'$.runId') AND r.conversation_id=m.conversation_id AND r.character_id=$role
    JOIN messages origin ON origin.id=r.trigger_id AND origin.conversation_id=m.conversation_id
    WHERE m.conversation_id=$conversation AND m.sequence>$humanSequence
      AND json_extract(m.payload,'$.role')='assistant' AND json_extract(m.payload,'$.sender.type')='character'
      AND json_extract(m.payload,'$.sender.id')=$role AND json_extract(m.payload,'$.status')='delivered'
      AND json_extract(m.payload,'$.source.type') IS NULL AND coalesce(json_extract(r.payload,'$.proactive'),0)=0
      AND ${humanPeer('origin')} ORDER BY m.sequence DESC LIMIT 1`);
  const claim = db.prepare(`INSERT INTO proactive_claims(scope,anchor_sequence,milestone) VALUES(?,?,?)
    ON CONFLICT(scope) DO UPDATE SET anchor_sequence=excluded.anchor_sequence,milestone=excluded.milestone
    WHERE excluded.anchor_sequence>anchor_sequence OR (excluded.anchor_sequence=anchor_sequence AND excluded.milestone>milestone)`);
  function anchorFor(scope) {
    const params = {conversation:scope.conversationId,peer:scope.peerId,local:scope.accountId?0:1};
    const input = latestHuman.get(params);
    if (!input) return null;
    return latestReply.get({...params,role:scope.characterId,humanSequence:input.sequence}) ?? input;
  }
  function cancel(conversationId) {
    active.get(conversationId)?.controller.abort();
  }
  function recheck(conversationId) {
    const run = active.get(conversationId);
    if (run && !run.isCurrent()) run.controller.abort();
  }
  function recheckAll() { for (const id of active.keys()) recheck(id); }
  function tick() {
    if (stopped) return;
    recheckAll();
    const now = new Date(clock()).getTime();
    const since = lastTick;
    lastTick = now;
    for (const scope of scopes()) {
      const {characterId,conversationId,accountId,peerId} = scope;
      const anchor = anchorFor(scope);
      if (!anchor) continue;
      const at = Date.parse(anchor.at), milestone = latestMilestone((now-at)/minute);
      if (!milestone) continue;
      const due = at + milestone*minute;
      const key = JSON.stringify([characterId, conversationId, accountId ?? '', peerId]);
      if (!claim.run(key,anchor.sequence,milestone).changes) continue;
      // While running, coalesce missed ticks to the latest milestone. On a
      // fresh launch consume older deadlines without replaying offline work.
      if (quiet(due) || quiet(now) || due < since || active.has(conversationId)) continue;
      const controller = new AbortController();
      function isCurrent() {
        if (stopped || controller.signal.aborted || quiet(new Date(clock()))) return false;
        const current = scopeFor(characterId,conversationId);
        return current?.peerId === peerId && current.accountId === accountId && anchorFor(scope)?.id === anchor.id;
      }
      active.set(conversationId,{controller,isCurrent});
      const task = Promise.resolve().then(()=>{
        if (isCurrent()) return dispatch({...scope,signal:controller.signal,isCurrent,
          milestoneMinutes:milestone,activityMessageId:anchor.id,dueAt:new Date(due).toISOString()});
      }).catch(error=>{ if (!controller.signal.aborted) onError?.({characterId,conversationId,code:error.code??'PROACTIVE_FAILED'}); })
        .finally(()=>{active.delete(conversationId);pending.delete(task);});
      pending.add(task);
    }
  }
  async function close() {
    stopped = true;
    for (const {controller} of active.values()) controller.abort();
    await Promise.allSettled(pending);
  }
  return {tick,cancel,recheck,recheckAll,close};
}
