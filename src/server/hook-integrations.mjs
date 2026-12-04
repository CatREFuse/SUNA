import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {atomicJson, httpError} from './security.mjs';

const maxIntegrations = 64;
const idPattern = /^hi_[a-f0-9]{32}$/u;
const tokenPattern = /^(hi_[a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/u;
const keysAre = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = () => httpError(400, 'HOOK_INTEGRATION_INVALID', 'Hook 接入密钥配置无效');
const unavailable = () => httpError(404, 'HOOK_INTEGRATION_NOT_FOUND', 'Hook 接入密钥不存在');
const digest = token => createHash('sha256').update(token, 'utf8').digest('hex');
const dto = ({id, revision, name}) => ({id, revision, name, authority: 'owner'});

function nameOf(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 100 || /[\x00-\x1f\x7f]/u.test(name)) throw invalid();
  return name.trim();
}

// Older clients may still send bindings. They are retired and never returned
// as effective restrictions. The response explicitly identifies owner authority.
function readName(input, keys) {
  const oldKeys = [...keys, 'bindings'];
  if (!keysAre(input, keys) && !(keysAre(input, oldKeys) && Array.isArray(input.bindings))) throw invalid();
  return nameOf(input.name);
}

export async function createHookIntegrations({file}) {
  const records = new Map();
  const lifetimes = new Map();
  let migrate = false;
  try {
    const state = JSON.parse(await readFile(file, 'utf8'));
    if (![1, 2].includes(state.version) || !Array.isArray(state.integrations) || state.integrations.length > maxIntegrations) throw invalid();
    for (const record of state.integrations) {
      const {id, revision, tokenHash} = record;
      const credentialRevision = state.version === 1 ? revision : (record.credentialRevision ?? revision);
      if (!idPattern.test(id) || records.has(id) || !Number.isSafeInteger(revision) || revision < 1 ||
          !Number.isSafeInteger(credentialRevision) || credentialRevision < 1 ||
          typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/u.test(tokenHash)) throw invalid();
      records.set(id, {id, revision, credentialRevision, name: nameOf(record.name), tokenHash});
    }
    migrate = state.version === 1;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Hook 接入密钥配置无法安全读取');
  }
  const writeRecords = entries => atomicJson(file, {version: 2, integrations: [...entries.values()]});
  if (migrate) await writeRecords(records);

  let pending = Promise.resolve();
  const mutate = operation => {
    const task = pending.then(operation);
    pending = task.catch(() => {});
    return task;
  };
  async function commit(id, record) {
    const next = new Map(records);
    if (record) next.set(id, record);
    else next.delete(id);
    await writeRecords(next);
    const old = records.get(id);
    if (record) records.set(id, record);
    else records.delete(id);
    if (old && old.credentialRevision !== record?.credentialRevision) {
      lifetimes.get(id)?.abort();
      lifetimes.delete(id);
    }
  }
  function currentRecord(id, revision) {
    if (!idPattern.test(id) || !Number.isSafeInteger(revision) || revision < 1) throw invalid();
    const record = records.get(id);
    if (!record) throw unavailable();
    if (revision !== record.revision) throw httpError(409, 'VERSION_CONFLICT', 'Hook 接入密钥已更新，请刷新后重试');
    return record;
  }
  const mint = id => id + '.' + randomBytes(32).toString('base64url');
  function principal(record) {
    if (!record) return null;
    const {id, credentialRevision: revision} = record;
    if (!lifetimes.has(id)) lifetimes.set(id, new AbortController());
    return Object.freeze({
      integrationId: id, revision, signal: lifetimes.get(id).signal,
      assertCurrent: () => records.get(id)?.credentialRevision === revision,
    });
  }

  return {
    list: () => ({integrations: [...records.values()].map(dto)}),
    create(input) {
      return mutate(async () => {
        const name = readName(input, ['name']);
        if (records.size >= maxIntegrations) throw httpError(409, 'HOOK_INTEGRATION_LIMIT', 'Hook 接入密钥数量已达上限');
        const id = 'hi_' + randomUUID().replaceAll('-', '');
        const token = mint(id);
        const entry = {id, revision: 1, credentialRevision: 1, name, tokenHash: digest(token)};
        await commit(id, entry);
        return {integration: dto(entry), token};
      });
    },
    update(id, input) {
      return mutate(async () => {
        const name = readName(input, ['expectedRevision', 'name']);
        const old = currentRecord(id, input.expectedRevision);
        const entry = {...old, name, revision: old.revision + 1};
        await commit(id, entry);
        return {integration: dto(entry)};
      });
    },
    rotate(id, input) {
      return mutate(async () => {
        if (!keysAre(input, ['expectedRevision'])) throw invalid();
        const old = currentRecord(id, input.expectedRevision);
        const token = mint(id);
        const entry = {...old, revision: old.revision + 1, credentialRevision: old.credentialRevision + 1, tokenHash: digest(token)};
        await commit(id, entry);
        return {integration: dto(entry), token};
      });
    },
    remove(id, input) {
      return mutate(async () => {
        if (!keysAre(input, ['expectedRevision'])) throw invalid();
        currentRecord(id, input.expectedRevision);
        await commit(id, null);
        return {deleted: true};
      });
    },
    authenticate(token) {
      if (typeof token !== 'string') return null;
      const id = tokenPattern.exec(token)?.[1];
      const matched = records.get(id);
      if (!matched || !timingSafeEqual(Buffer.from(matched.tokenHash, 'hex'), Buffer.from(digest(token), 'hex'))) return null;
      return principal(matched);
    },
    resolvePrincipal({integrationId, revision} = {}) {
      const record = records.get(integrationId);
      return record?.credentialRevision === revision ? principal(record) : null;
    },
  };
}
