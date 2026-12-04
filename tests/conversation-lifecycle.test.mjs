import test from 'node:test';
import assert from 'node:assert/strict';
import {isDesktopDirect, selectDesktopDirect, normalizeConversationPin} from '../src/core/conversation-lifecycle.mjs';

const conversation = (id, patch = {}) => ({
  id,
  channel: 'desktop',
  kind: 'direct',
  participantIds: ['aiko'],
  createdAt: '2026-11-01T00:00:00.000Z',
  ...patch,
});

test('desktop direct requires the local channel, a direct kind, and exactly one participant', () => {
  assert.equal(isDesktopDirect(conversation('local')), true);
  for (const value of [null, undefined, {}, conversation('channel', {channel: 'onebot'}),
    conversation('group', {kind: 'group'}), conversation('empty', {participantIds: []}),
    conversation('many', {participantIds: ['aiko', 'plana']}),
    conversation('duplicate', {participantIds: ['aiko', 'aiko']}),
    conversation('not-array', {participantIds: 'aiko'})]) {
    assert.equal(isDesktopDirect(value), false);
  }
});

test('selection never mixes other roles, Channel private chats, or groups', () => {
  const eligible = conversation('eligible');
  const candidates = [conversation('channel', {channel: 'onebot', lastMessageAt: '2099'}),
    conversation('group', {kind: 'group', lastMessageAt: '2099'}),
    conversation('other', {participantIds: ['plana'], lastMessageAt: '2099'}),
    conversation('multi', {participantIds: ['aiko', 'plana'], lastMessageAt: '2099'}), eligible];
  assert.equal(selectDesktopDirect(candidates, 'aiko'), eligible);
  assert.equal(selectDesktopDirect(candidates, 'unknown'), undefined);
  assert.equal(selectDesktopDirect([], 'aiko'), undefined);
});

test('a valid preferred historical conversation wins over a newer fallback', () => {
  const older = conversation('older');
  const newer = conversation('newer', {lastMessageAt: '2026-11-05T00:00:00.000Z'});
  assert.equal(selectDesktopDirect([newer, older], 'aiko', {preferredId: 'older'}), older);
});

test('invalid preferred IDs are ignored instead of crossing a role, channel or conversation kind', () => {
  const eligible = conversation('eligible');
  const candidates = [conversation('channel', {channel: 'onebot'}),
    conversation('group', {kind: 'group'}), conversation('other', {participantIds: ['plana']}),
    conversation('multi', {participantIds: ['aiko', 'plana']}), eligible];
  for (const preferredId of ['channel', 'group', 'other', 'multi', 'missing', undefined, null, 0]) {
    assert.equal(selectDesktopDirect(candidates, 'aiko', {preferredId}), eligible);
  }
});

test('fallback orders activity then creation descending and IDs deterministically ascending', () => {
  const oldest = conversation('oldest', {lastMessageAt: '2026-11-02T00:00:00.000Z'});
  const earlyCreated = conversation('early', {createdAt: '2026-10-01T00:00:00.000Z', lastMessageAt: '2026-11-05T00:00:00.000Z'});
  const laterCreated = conversation('later', {createdAt: '2026-11-03T00:00:00.000Z', lastMessageAt: '2026-11-05T00:00:00.000Z'});
  assert.equal(selectDesktopDirect([oldest, earlyCreated, laterCreated], 'aiko'), laterCreated);
  const a = conversation('a', {lastMessageAt: '2026-11-05T00:00:00.000Z'});
  const z = conversation('z', {lastMessageAt: a.lastMessageAt});
  assert.equal(selectDesktopDirect([z, a], 'aiko'), a);
  assert.equal(selectDesktopDirect([a, z], 'aiko'), a);
});

test('missing activity falls back to creation, while non-null activity remains the primary key', () => {
  const newerCreation = conversation('newer', {createdAt: '2026-11-05T00:00:00.000Z', lastMessageAt: null});
  const active = conversation('active', {lastMessageAt: '2026-11-04T00:00:00.000Z'});
  assert.equal(selectDesktopDirect([active, newerCreation], 'aiko'), newerCreation);
  const explicitEmptyActivity = conversation('empty', {createdAt: '2099', lastMessageAt: ''});
  assert.equal(selectDesktopDirect([explicitEmptyActivity, active], 'aiko'), active);
});

test('selection supports frozen arrays and records without mutation or cloning the selected object', () => {
  const a = Object.freeze({...conversation('a'), participantIds: Object.freeze(['aiko'])});
  const b = Object.freeze({...conversation('b'), participantIds: Object.freeze(['aiko'])});
  const candidates = Object.freeze([b, a]);
  const before = JSON.stringify(candidates);
  assert.equal(selectDesktopDirect(candidates, 'aiko'), a);
  assert.equal(selectDesktopDirect(candidates, 'aiko', {preferredId: 'b'}), b);
  assert.equal(JSON.stringify(candidates), before);
  assert.equal(candidates[0], b);
});

test('pin normalization keeps explicit true and false and rejects all coercible alternatives', () => {
  assert.equal(normalizeConversationPin(true), true);
  assert.equal(normalizeConversationPin(false), false);
  for (const value of [undefined, null, 0, 1, '', 'false', 'true', [], {}, new Boolean(false)]) {
    assert.throws(() => normalizeConversationPin(value), {code: 'INVALID_CONVERSATION_PIN'});
  }
});
