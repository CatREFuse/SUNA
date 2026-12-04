import {createHash} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import path from 'node:path';
import {createManagementSigner, MANAGEMENT_PATH} from '../../plugins/suna-dsh/plugin-management-auth.mjs';
import {parseDshPluginManagement, isDshPluginManagementRead} from '../../plugins/suna-dsh/plugin-management-contract.mjs';
import {managementFailure, safeDshManagementError} from '../../plugins/suna-dsh/plugin-management-errors.mjs';

const CAPABILITY = 'dsh-plugin-management-v1';
const snapshotMethod = method => method === 'context' || method === 'dsh.snapshot';
const operationMethods = new Set(['dsh.configure', 'dsh.install', 'dsh.remove', 'dsh.plugin-enabled', 'dsh.bundle-enabled']);
const unavailable = (status, reason, targetId) => ({protocolVersion: 1, status, reason,
  targetId: targetId ?? 'unavailable', generation: null, revision: '', canManage: false, plugins: [], bundles: [], operations: []});
const unknown = input => ({targetId: input.params.targetId, generation: input.params.generation,
  requestId: input.params.requestId, method: input.method, state: 'unknown',
  error: safeDshManagementError(null), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()});

/** Client server owns the private key and lifecycle. This API never starts or restarts DSH. */
export function createDshPluginManagementClient({getContext, targetLocation, fetchImpl = fetch, pollMs = 250} = {}) {
  let owner, lastTargetId, dispatching = 0;
  const targetFor = async () => lastTargetId ?? (targetLocation ? createHash('sha256').update(JSON.stringify(['suna-profile',
    await realpath(targetLocation).catch(() => path.resolve(targetLocation))])).digest('hex') : 'unavailable');
  const tracked = new Map();
  const same = (context, captured, key) => owner === key && !context.closing &&
    context.stopEpoch === captured.stopEpoch && context.connection === captured.connection && !context.external;
  const scopeKey = input => JSON.stringify([input.params.targetId, input.params.generation, input.params.requestId]);
  async function json(url, options) {
    const response = await fetchImpl(url, {...options, redirect: 'error', signal: AbortSignal.timeout(15_000)});
    const value = await response.json();
    if (!response.ok) throw Object.assign(managementFailure(safeDshManagementError(value).code), {status: response.status});
    return value;
  }
  async function invoke(input, captured, key) {
    const endpoint = new URL(captured.connection.endpoint);
    if (endpoint.protocol !== 'http:' || endpoint.username || endpoint.password ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) throw managementFailure('DSH_PLUGIN_UNSUPPORTED');
    const headers = {authorization: `Bearer ${captured.connection.token}`};
    const health = await json(new URL('/health', endpoint), {headers});
    if (!same(await getContext(), captured, key)) throw managementFailure('DSH_PLUGIN_TARGET_CHANGED');
    if (!health.ok || !Array.isArray(health.capabilities) || !health.capabilities.includes(CAPABILITY) ||
        health.pluginManagementTargetId !== key.targetId || typeof health.pluginManagementGeneration !== 'string') throw managementFailure('DSH_PLUGIN_UNSUPPORTED');
    if (!snapshotMethod(input.method) && (input.params.targetId !== key.targetId ||
        input.params.generation !== health.pluginManagementGeneration)) throw managementFailure('DSH_PLUGIN_TARGET_CHANGED');
    const body = JSON.stringify(input);
    // This is the last async boundary before a mutation can leave this process.
    const latest = await getContext();
    if (!same(latest, captured, key)) throw managementFailure('DSH_PLUGIN_TARGET_CHANGED');
    if (!isDshPluginManagementRead(input.method) && input.method !== 'dsh.cancel' && latest.busy) throw managementFailure('DSH_PLUGIN_BUSY');
    let value;
    try {
      value = await json(new URL(MANAGEMENT_PATH, endpoint), {method: 'POST',
        headers: {...headers, ...key.signer.headers(body), 'content-type': 'application/json'}, body});
    } catch (error) {
      // An HTTP rejection is authoritative. A transport failure after dispatch is uncertain.
      if (!error.status && operationMethods.has(input.method)) return unknown(input);
      throw error;
    }
    if (!same(await getContext(), captured, key)) {
      if (operationMethods.has(input.method)) return unknown(input);
      throw managementFailure('DSH_PLUGIN_TARGET_CHANGED');
    }
    return value;
  }
  function track(input, result, captured, key) {
    if (owner !== key) return;
    const operation = operationMethods.has(input.method) ? input :
      input.method === 'dsh.operation' || input.method === 'dsh.cancel' ? {method: result.method, params: input.params} : null;
    if (!operation || !result || !['pending', 'completed', 'unknown'].includes(result.state)) return;
    const id = scopeKey(operation), old = tracked.get(id);
    // A read of an arbitrary unknown ID must not create a reservation or block normal role runs.
    if (!operationMethods.has(input.method) && !old) return;
    clearTimeout(old?.timer);
    if (result.state === 'completed') { tracked.delete(id); return; }
    const item = {timer: undefined, fingerprint: old?.fingerprint ?? createHash('sha256').update(JSON.stringify(input)).digest('hex')}; tracked.set(id, item);
    if (result.state === 'unknown' || owner !== key) return;
    item.timer = setTimeout(async () => {
      if (owner !== key || tracked.get(id) !== item) return;
      try {
        const query = {method: 'dsh.operation', params: {targetId: operation.params.targetId,
          generation: operation.params.generation, requestId: operation.params.requestId}};
        track(query, await invoke(query, captured, key), captured, key);
      } catch { /* Keep the uncertain write reserved. Only an explicit read can settle it. */ }
    }, pollMs);
    item.timer.unref?.();
  }
  return {
    busy: () => dispatching > 0 || tracked.size > 0,
    async profileConfiguration({root, directory, node, protectedEntryIds = [], protectedBundles = []}) {
      this.reset();
      const canonical = await realpath(directory);
      const targetId = createHash('sha256').update(JSON.stringify(['suna-profile', canonical])).digest('hex');
      const signer = createManagementSigner(); owner = {signer, targetId};
      lastTargetId = targetId;
      const cache = path.join(directory, '.suna-plugin-manager/package-cache');
      return {publicKey: signer.publicKey, targetId, root,
        anchor: path.join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
        archiveParserPath: path.join(root, 'package-managers/pnpm/dist/node_modules/tar/dist/esm/index.js'),
        packageManager: {command: node, args: [path.join(root, 'package-managers/pnpm/bin/pnpm.cjs')], env: {
          npm_config_store_dir: path.join(cache, 'store'), npm_config_cache_dir: path.join(cache, 'cache'),
          npm_config_state_dir: path.join(cache, 'state'), npm_config_userconfig: path.join(cache, 'npmrc'),
          NPM_CONFIG_USERCONFIG: path.join(cache, 'npmrc'), PNPM_DISABLE_SELF_UPDATE_CHECK: 'true',
          XDG_CACHE_HOME: path.join(cache, 'xdg-cache'), XDG_CONFIG_HOME: path.join(cache, 'xdg-config'),
          XDG_DATA_HOME: path.join(cache, 'xdg-data'),
        }},
        protectedEntryIds, protectedBundles};
    },
    reset() { for (const item of tracked.values()) clearTimeout(item.timer); tracked.clear(); owner = undefined; },
    async request(raw) {
      const input = parseDshPluginManagement(raw), captured = await getContext(), key = owner;
      if (captured.closing || !captured.connection) {
        if (snapshotMethod(input.method)) return unavailable('disconnected', 'DSH_PLUGIN_DISCONNECTED', await targetFor());
        throw managementFailure('DSH_PLUGIN_DISCONNECTED');
      }
      if (captured.external || !key) {
        if (snapshotMethod(input.method)) return unavailable('unsupported', 'DSH_PLUGIN_UNSUPPORTED', await targetFor());
        throw managementFailure('DSH_PLUGIN_UNSUPPORTED');
      }
      const writing = !isDshPluginManagementRead(input.method) && input.method !== 'dsh.cancel';
      if (writing) {
        const existing = operationMethods.has(input.method) ? tracked.get(scopeKey(input)) : null;
        if (existing) {
          if (existing.fingerprint !== createHash('sha256').update(JSON.stringify(input)).digest('hex')) throw managementFailure('DSH_PLUGIN_CONFLICT');
          return this.request({method: 'dsh.operation', params: {targetId: input.params.targetId,
            generation: input.params.generation, requestId: input.params.requestId}});
        }
        if (this.busy() || captured.busy) throw managementFailure('DSH_PLUGIN_BUSY');
        dispatching++;
      }
      try {
        const value = await invoke(input, captured, key);
        track(input, value, captured, key);
        return value;
      } catch (error) {
        const safe = safeDshManagementError(error);
        if (snapshotMethod(input.method)) return unavailable(safe.code === 'DSH_PLUGIN_UNSUPPORTED' ? 'unsupported' : 'unavailable', safe.code, key.targetId);
        throw managementFailure(safe.code);
      } finally { if (writing) dispatching--; }
    },
  };
}
