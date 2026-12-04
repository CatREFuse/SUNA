import { createHash } from 'node:crypto';

export const DEFAULT_MOMENTS = Object.freeze({ enabled: true, startTime: '09:00', endTime: '24:00', intervalMinutes: 180 });
export const MOMENT_PLUGIN = 'suna-role-moments';
export const MOMENT_TOOL = 'suna_publish_moment';
export const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const wall = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const momentFields = new Set(Object.keys(DEFAULT_MOMENTS));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
export const hashIdentity = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function mergeMoments(saved, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !momentFields.has(key))) fail('INVALID_ARGUMENT', '动态频率设置无效');
  const result = { ...DEFAULT_MOMENTS, ...saved, ...patch };
  if (typeof result.enabled !== 'boolean' || typeof result.startTime !== 'string' || !wall.test(result.startTime) ||
      typeof result.endTime !== 'string' || !(result.endTime === '24:00' || wall.test(result.endTime)) ||
      !Number.isSafeInteger(result.intervalMinutes) || result.intervalMinutes < 1 || result.intervalMinutes > 1440 ||
      minutes(result.startTime) >= minutes(result.endTime)) fail('INVALID_ARGUMENT', '请输入有效的起止时间和 1–1440 分钟间隔');
  return result;
}
export function minutes(time) { const [hour, minute] = time.split(':').map(Number); return hour * 60 + minute; }
export const wallTime = minute => String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
const formatters = new Map();
export function zonedMinute(instant, timeZone) {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (formatters.size >= 32) formatters.clear();
    formatters.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(new Date(instant)).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return { date: parts.year + '-' + parts.month + '-' + parts.day, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}
const dayAt = date => Date.parse(date + 'T00:00:00.000Z');
export const shiftDate = (date, days) => new Date(dayAt(date) + days * DAY).toISOString().slice(0, 10);
function wallEpoch(date, minute) { return dayAt(date) + minute * MINUTE; }
function possibleOffsets(date, timeZone) {
  const middle = dayAt(date) + DAY / 2;
  return [...new Set([-2,-1,0,1,2].map(days => {
    const sample = middle + days * DAY, wall = zonedMinute(sample, timeZone);
    return wallEpoch(wall.date, wall.minute) - sample;
  }))];
}
function wallInstant(date, minute, timeZone, offsets = possibleOffsets(date, timeZone)) {
  const wanted = wallEpoch(date, minute);
  let earliest = Infinity;
  for (const offset of offsets) {
    const candidate = wanted - offset, wall = zonedMinute(candidate, timeZone);
    if (wallEpoch(wall.date, wall.minute) === wanted && candidate < earliest) earliest = candidate;
  }
  return Number.isFinite(earliest) ? earliest : null;
}
function slotExists(policy, minute) {
  const start = minutes(policy.startTime);
  return minute >= start && minute <= minutes(policy.endTime) && (minute - start) % policy.intervalMinutes === 0;
}
export function momentDue(policy, instant, timeZone) {
  const at = Math.floor(new Date(instant).getTime() / MINUTE) * MINUTE;
  let {date, minute} = zonedMinute(at, timeZone);
  // If both endpoints land on midnight, there is one physical occurrence:
  // the previous civil day's 24:00 takes precedence.
  if (minute === 0 && slotExists(policy, 1440)) { date = shiftDate(date, -1); minute = 1440; }
  if (!slotExists(policy, minute) || wallInstant(date, minute, timeZone) !== at) return null;
  return {date, minute, scheduledAt: new Date(at).toISOString()};
}
export function nextMomentAt(policy, instant, timeZone) {
  const after = new Date(instant).getTime(), {date} = zonedMinute(after, timeZone);
  const start = minutes(policy.startTime), end = minutes(policy.endTime);
  for (let day = 0; day < 4; day++) {
    const localDate = shiftDate(date, day), offsets = possibleOffsets(localDate, timeZone);
    for (let minute = start; minute <= end; minute += policy.intervalMinutes) {
      const at = wallInstant(localDate, minute, timeZone, offsets);
      if (at !== null && at > after) return new Date(at).toISOString();
    }
  }
  return null;
}
