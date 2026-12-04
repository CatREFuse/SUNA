import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCron, nextRun, createBackgroundScheduler } from '../src/core/background.mjs';

test('cron validates numeric fields, ranges, steps and Sunday 0/7', () => {
  assert.deepEqual(parseCron('*/15 8-10 * * 1,7').minute, [0, 15, 30, 45]);
  assert.deepEqual(parseCron('*/15 8-10 * * 1,7').weekday, [0, 1]);
  for (const expression of ['* * * *', '61 * * * *', '*/0 * * * *', '* * 0 * *', '* * * * 8', '* * * jan *', '1-0 * * * *']) assert.throws(() => parseCron(expression), { code: 'INVALID_CRON' });
});

test('nextRun respects original timezone, strict future minute, DOM/DOW OR and DST gaps', () => {
  assert.equal(nextRun('30 9 * * *', { after: '2026-10-29T00:00:00Z', timeZone: 'Asia/Shanghai' }), '2026-10-29T01:30:00.000Z');
  assert.equal(nextRun('0 * * * *', { after: '2026-10-29T01:00:00Z', timeZone: 'UTC' }), '2026-10-29T02:00:00.000Z');
  assert.equal(nextRun('0 0 1 * 1', { after: '2026-10-01T00:00:00Z', timeZone: 'UTC' }), '2026-10-05T00:00:00.000Z');
  assert.equal(nextRun('30 2 * * *', { after: '2026-03-08T06:59:00Z', timeZone: 'America/New_York' }), '2026-03-09T06:30:00.000Z');
  assert.equal(nextRun('0 0 29 2 *', { after: '2026-03-01T00:00:00Z', timeZone: 'UTC' }), '2028-02-29T00:00:00.000Z');
});

test('tick persists future cursor before an internal TTM; duplicate simultaneous tick cannot redispatch', async () => {
  const rows = new Map([['task', { id: 'task', characterId: 'aiko', conversationId: 'original-conversation', content: '提醒阅读', cron: '* * * * *', enable: true, next_run_at: '2026-10-29T14:00:00Z' }]]);
  const calls = [], order = [];
  const scheduler = createBackgroundScheduler({ clock: () => '2026-10-29T14:00:10Z', timeZone: 'UTC', listTasks: () => [...rows.values()], saveTask: async task => { order.push('save'); rows.set(task.id, task); }, dispatchTTM: async event => { order.push('dispatch'); calls.push(event); } });
  const [first, second] = await Promise.all([scheduler.tick(), scheduler.tick()]);
  assert.equal(first.dispatched, 1); assert.deepEqual(second, first); assert.equal(calls.length, 1); assert.deepEqual(order, ['save', 'dispatch']);
  assert.equal(calls[0].conversationId, 'original-conversation'); assert.equal(calls[0].source.internal, true); assert.equal(calls[0].source.type, 'cron');
  assert.equal(rows.get('task').next_run_at, '2026-10-29T14:01:00.000Z');
  await scheduler.tick(); assert.equal(calls.length, 1); await scheduler.close();
});

test('restart skips old occurrences, initializes schedules without sending, and keeps failure honest', async () => {
  const rows = new Map([
    ['old', { id: 'old', characterId: 'aiko', conversationId: 'conversation', content: '旧提醒', cron: '* * * * *', enable: true, next_run_at: '2020-01-01T00:00:00Z' }],
    ['new', { id: 'new', characterId: 'aiko', conversationId: 'conversation', content: '新提醒', cron: '@daily', enable: true }],
    ['broken', { id: 'broken', characterId: 'aiko', content: '无来源', cron: '@daily', enable: true }],
    ['due', { id: 'due', characterId: 'aiko', conversationId: 'conversation', content: '失败提醒', cron: '* * * * *', enable: true, next_run_at: '2026-10-29T14:00:00Z' }],
  ]);
  let sends = 0;
  const scheduler = createBackgroundScheduler({ clock: () => '2026-10-29T14:00:10Z', timeZone: 'UTC', listTasks: () => [...rows.values()], saveTask: task => rows.set(task.id, task), dispatchTTM: async () => { sends++; throw Object.assign(new Error('queue storage failed'), { code: 'STORAGE_ERROR' }); } });
  const result = await scheduler.tick(); assert.equal(result.skipped, 1); assert.equal(sends, 1);
  assert.equal(rows.get('old').last_skipped_at, '2026-10-29T14:00:10.000Z'); assert.equal(rows.get('new').next_run_at, '2026-10-30T00:00:00.000Z');
  assert.equal(rows.get('broken').error.code, 'INVALID_ARGUMENT'); assert.equal(rows.get('due').error.code, 'STORAGE_ERROR');
  await scheduler.tick(); assert.equal(sends, 1); await scheduler.close();
});

test('close cancels current dispatch and prevents further tasks or later ticks', async () => {
  const rows = [{ id: 'a', characterId: 'aiko', conversationId: 'conversation', content: 'A', cron: '* * * * *', next_run_at: '2026-10-29T14:00:00Z' }, { id: 'b', characterId: 'aiko', conversationId: 'conversation', content: 'B', cron: '* * * * *', next_run_at: '2026-10-29T14:00:00Z' }];
  let resolveEntered, sends = 0; const entered = new Promise(resolve => { resolveEntered = resolve; });
  const scheduler = createBackgroundScheduler({ clock: () => '2026-10-29T14:00:10Z', timeZone: 'UTC', listTasks: () => rows, saveTask: () => {}, dispatchTTM: ({ signal }) => new Promise((resolve, reject) => { sends++; resolveEntered(); signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }); }) });
  const ticking = scheduler.tick(); await entered; await scheduler.close(); await ticking;
  assert.equal(sends, 1); assert.equal((await scheduler.tick()).dispatched, 0);
  await assert.rejects(scheduler.start(), { code: 'CLOSED' });
});
