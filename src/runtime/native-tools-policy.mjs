import {constants} from 'node:fs';
import {mkdir, open, rename, rm} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';

const queues = new Map();
const MAX_BYTES = 1024 * 1024;
const MAX_TOOLS = 512;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const ownKeys = (value, allowed) => Object.keys(value).every(key => allowed.includes(key));
const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const toolName = value => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,199}$/.test(value);
const toolId = value => typeof value === 'string' && value.startsWith('native:') && toolName(value.slice(7));
const nullableOpaque = value => value === null || opaque(value);
const fail = (code, message, status = 400) => {throw Object.assign(new Error(message), {code, status});};
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const safeText = value => String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, '').replace(/(Bearer\s+|(?:api[_-]?key|token|secret)\s*[=:]\s*)[^\s,;]+/giu, '$1[redacted]').slice(0, 2048);
function canonical(value, depth = 0) {
  if (depth > 40) fail('NATIVE_TOOLS_CATALOG_INVALID', '原生工具目录格式无效', 502);
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  if (plain(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key], depth + 1)]));
  return value;
}
function bounded(value, limit = MAX_BYTES) {
  let bytes;
  try {bytes = JSON.stringify(value);} catch {fail('NATIVE_TOOLS_INVALID', '原生工具配置格式无效');}
  if (!bytes || Buffer.byteLength(bytes) > limit) fail('NATIVE_TOOLS_INVALID', '原生工具配置过大');
  return bytes;
}
function changeInput(input) {
  bounded(input, 64 * 1024);
  if (!plain(input) || !ownKeys(input, ['expectedVersion', 'targetId', 'catalogRevision', 'generation', 'changes']) || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || !opaque(input.targetId) || !nullableOpaque(input.catalogRevision) || !nullableOpaque(input.generation) || !Array.isArray(input.changes) || !input.changes.length || input.changes.length > MAX_TOOLS) fail('NATIVE_TOOLS_INVALID', '原生工具配置格式无效');
  const seen = new Set();
  for (const change of input.changes) {
    if (!plain(change) || !ownKeys(change, ['id', 'enabled']) || !toolId(change.id) || typeof change.enabled !== 'boolean' || seen.has(change.id)) fail('NATIVE_TOOLS_INVALID', '原生工具开关格式无效');
    seen.add(change.id);
  }
  return structuredClone(input);
}

/**
 * This store controls SUNA's desired native-tool allowlist, not DSH global
 * settings or execution authorization. catalogProvider must only observe an
 * existing authenticated connection; it must never start a runtime or Agent.
 * Raw tool schemas are hashed here, never returned or persisted. The provider
 * must redact its own secret values from description; sanitizeText additionally
 * lets the runtime remove known local credentials before public projection.
 */
export function createNativeToolsPolicy({dataDir, catalogProvider, sanitizeText = safeText} = {}) {
  if (typeof dataDir !== 'string' || !dataDir || typeof catalogProvider !== 'function') throw new TypeError('Native tools policy requires dataDir and catalogProvider');
  const file = path.resolve(dataDir, 'runtime-native-tools.json');
  const observed = new Map();
  let closing = false, closeTask;
  const assertOpen = () => {if (closing) fail('NATIVE_TOOLS_CLOSED', '原生工具管理正在关闭', 503);};
  const serial = action => {
    const task = (queues.get(file) || Promise.resolve()).then(action);
    const tail = task.catch(() => {}); queues.set(file, tail);
    void tail.then(() => {if (queues.get(file) === tail) queues.delete(file);});
    return task;
  };
  async function load() {
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_BYTES) fail('NATIVE_TOOLS_FILE_INVALID', '原生工具策略文件无效', 500);
      const state = JSON.parse(await handle.readFile('utf8'));
      if (!plain(state) || !ownKeys(state, ['schemaVersion', 'version', 'targets']) || state.schemaVersion !== 1 || !Number.isSafeInteger(state.version) || state.version < 0 || !Array.isArray(state.targets) || state.targets.length > 128) throw new Error('Invalid policy');
      const targets = new Set();
      for (const target of state.targets) {
        if (!plain(target) || !ownKeys(target, ['targetId', 'enabled']) || !opaque(target.targetId) || targets.has(target.targetId) || !Array.isArray(target.enabled) || target.enabled.length > MAX_TOOLS || target.enabled.some(id => !toolId(id)) || new Set(target.enabled).size !== target.enabled.length) throw new Error('Invalid target');
        targets.add(target.targetId);
      }
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return {schemaVersion: 1, version: 0, targets: []};
      fail('NATIVE_TOOLS_FILE_INVALID', '原生工具策略文件无效', 500);
    } finally {await handle?.close();}
  }
  async function persist(state) {
    const bytes = bounded(state);
    await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
    const temp = `${file}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temp, 'wx', 0o600); await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = undefined;
      assertOpen(); await rename(temp, file);
    } finally {await handle?.close(); await rm(temp, {force: true});}
  }
  async function catalog() {
    assertOpen();
    const value = await catalogProvider(); assertOpen();
    if (!plain(value) || !opaque(value.targetId) || !nullableOpaque(value.generation) || !['connected', 'disconnected', 'unsupported', 'unavailable'].includes(value.status)) fail('NATIVE_TOOLS_CATALOG_INVALID', '原生工具目录状态无效', 502);
    if (value.status !== 'connected') {
      const previous = observed.get(value.targetId);
      return {targetId: value.targetId, generation: value.generation, status: value.status, probeUnconfirmed: value.probeUnconfirmed === true, connectionFailure: value.connectionFailure, catalogRevision: null, tools: (previous?.tools || []).map(tool => ({...tool, registered: false, available: false, enableAllowed: false, reason: value.status === 'unsupported' ? 'BRIDGE_UNSUPPORTED' : 'RUNTIME_DISCONNECTED'}))};
    }
    if (!opaque(value.generation) || !Array.isArray(value.tools) || value.tools.length > MAX_TOOLS) fail('NATIVE_TOOLS_CATALOG_INVALID', '原生工具目录格式无效', 502);
    bounded(value);
    const seen = new Set();
    const tools = value.tools.map(tool => {
      if (!plain(tool) || !toolName(tool.name) || seen.has(tool.name) || typeof tool.available !== 'boolean') fail('NATIVE_TOOLS_CATALOG_INVALID', '原生工具目录格式无效', 502);
      seen.add(tool.name);
      const registered = tool.registered === undefined ? true : tool.registered === true;
      const configurable = tool.enableAllowed === false || tool.configurable === false ? false : tool.enableAllowed === true || tool.configurable === true;
      const available = registered && tool.available === true && configurable;
      // Only explicitly reviewed declarations can be preselected before mount.
      // Unsupported backends must set enableAllowed:false even if declared.
      const enableAllowed = configurable && (available || tool.declared === true);
      const schemaDigest = typeof tool.schemaDigest === 'string' && tool.schemaDigest.length <= 200 ? tool.schemaDigest : digest(canonical(tool.parameters ?? tool.schema ?? null));
      return {id: `native:${tool.name}`, name: tool.name, description: safeText(sanitizeText(tool.description ?? '')), registered, available, enableAllowed, schemaDigest, ...(tool.reason ? {reason: safeText(sanitizeText(tool.reason))} : {})};
    }).sort((a, b) => a.id.localeCompare(b.id, 'en'));
    const catalogRevision = digest(canonical({runtimeVersion: value.runtimeVersion ?? null, bridgeVersion: value.bridgeVersion ?? null, revision: value.catalogRevision ?? null, tools}));
    const result = {targetId: value.targetId, generation: value.generation, status: value.status, catalogRevision, bridgeCatalogRevision: value.catalogRevision ?? null, tools};
    observed.set(value.targetId, result);
    return result;
  }
  function publicState(state, current) {
    const enabled = new Set(state.targets.find(target => target.targetId === current.targetId)?.enabled || []);
    const tools = new Map(current.tools.map(tool => [tool.id, tool]));
    for (const id of enabled) if (!tools.has(id)) tools.set(id, {id, name: id.slice(7), description: '', registered: false, available: false, reason: current.status === 'connected' ? 'TOOL_NOT_REGISTERED' : 'RUNTIME_DISCONNECTED'});
    return {version: state.version, targetId: current.targetId, catalogRevision: current.catalogRevision, generation: current.generation, status: current.status, tools: [...tools.values()].sort((a, b) => a.id.localeCompare(b.id, 'en')).map(tool => ({id: tool.id, name: tool.name, description: tool.description, configuredEnabled: enabled.has(tool.id), effectiveEnabled: current.status === 'connected' && tool.available && enabled.has(tool.id), registered: tool.registered, available: current.status === 'connected' && tool.available, ...(tool.reason ? {reason: tool.reason} : {})}))};
  }
  const state = () => serial(async () => {assertOpen();return publicState(await load(), await catalog());});
  function executionSnapshot(saved, current) {
    return {...publicState(saved, current), bridgeCatalogRevision: current.bridgeCatalogRevision ?? null, probeUnconfirmed: current.probeUnconfirmed === true, connectionFailure: current.connectionFailure};
  }
  const update = (input, project = publicState) => {
    const change = changeInput(input); assertOpen();
    return serial(async () => {
      assertOpen();const saved = await load(), current = await catalog();
      if (change.expectedVersion !== saved.version) fail('NATIVE_TOOLS_VERSION_CONFLICT', '原生工具配置已更新，请重新加载', 409);
      if (change.targetId !== current.targetId) fail('NATIVE_TOOLS_TARGET_CHANGED', 'DSH 运行环境已切换，请重新加载', 409);
      if (change.generation !== current.generation) fail('NATIVE_TOOLS_GENERATION_CHANGED', 'DSH 连接已变化，请重新加载', 409);
      if (change.catalogRevision !== current.catalogRevision) fail('NATIVE_TOOLS_CATALOG_CHANGED', '原生工具目录已变化，请重新加载', 409);
      const previous = saved.targets.find(target => target.targetId === current.targetId);
      const enabled = new Set(previous?.enabled || []), tools = new Map(current.tools.map(tool => [tool.id, tool]));
      for (const item of change.changes) {
        const tool = tools.get(item.id);
        if (item.enabled && current.status !== 'connected') fail('NATIVE_TOOLS_UNAVAILABLE', 'DSH 未连接或尚不支持原生工具管理', 503);
        if (!tool && !(enabled.has(item.id) && !item.enabled)) fail('NATIVE_TOOL_UNKNOWN', '原生工具不在当前目录中', 400);
        if (item.enabled && !tool.enableAllowed) fail('NATIVE_TOOL_UNAVAILABLE', '此原生工具当前不能开启', 409);
        item.enabled ? enabled.add(item.id) : enabled.delete(item.id);
      }
      const next = [...enabled].sort();
      if (JSON.stringify(next) === JSON.stringify([...(previous?.enabled || [])].sort())) return project(saved, current);
      // The catalog may change while a prior filesystem/network operation was
      // pending. Recheck at the commit boundary, not only when the UI loaded.
      const checked = await catalog();
      if (checked.targetId !== current.targetId) fail('NATIVE_TOOLS_TARGET_CHANGED', 'DSH 运行环境已切换，请重新加载', 409);
      if (checked.generation !== current.generation || checked.status !== current.status) fail('NATIVE_TOOLS_GENERATION_CHANGED', 'DSH 连接已变化，请重新加载', 409);
      if (checked.catalogRevision !== current.catalogRevision) fail('NATIVE_TOOLS_CATALOG_CHANGED', '原生工具目录已变化，请重新加载', 409);
      if (saved.version === Number.MAX_SAFE_INTEGER || !previous && saved.targets.length >= 128) fail('NATIVE_TOOLS_INVALID', '原生工具配置已达到上限');
      if (previous) previous.enabled = next; else saved.targets.push({targetId: current.targetId, enabled: next});
      saved.version++; await persist(saved);
      return project(saved, current);
    });
  };
  const executionState = () => serial(async () => {assertOpen();const saved=await load(), current=await catalog();return executionSnapshot(saved,current);});
  return {state, update: input => update(input), updateExecutionState: input => update(input, executionSnapshot), executionState, enabled: targetId => serial(async () => {assertOpen();return [...((await load()).targets.find(target => target.targetId === targetId)?.enabled || [])];}), close: () => {if (!closeTask) {closing = true; closeTask = serial(async () => {});} return closeTask;}};
}
