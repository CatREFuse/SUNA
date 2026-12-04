export const NATIVE_AUTH_PROTOCOL = 'SUNA_NATIVE_AUTH_V1';
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const boundedId = value => typeof value === 'string' && value.length > 0 && value.length <= 300 && !/[\u0000-\u001f\u007f]/u.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const leaseId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const revision = value => Number.isSafeInteger(value) && value >= 0;
const deny = reason => ({allowed: false, reason});
const safeReason = value => typeof value === 'string' && /^(?:[A-Z][A-Z0-9_.-]{0,79}|tool\.disabled|permission\.denied)$/.test(value) ? value : 'NATIVE_AUTH_DENIED';
function readSpec(value) {
  if (!plain(value) || Object.keys(value).some(key => !['stage','toolId','callId','rootCallId','argsDigest','leaseId','permissionRevision'].includes(key)) || !['before','recheck','after'].includes(value.stage) || typeof value.toolId !== 'string' || !/^native:[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,199}$/.test(value.toolId) || !boundedId(value.callId) || !boundedId(value.rootCallId) || typeof value.argsDigest !== 'string' || !/^[a-f0-9]{64}$/i.test(value.argsDigest)) return null;
  if (value.stage !== 'before' && (!leaseId(value.leaseId) || !revision(value.permissionRevision))) return null;
  if (value.stage === 'before' && (value.leaseId !== undefined || value.permissionRevision !== undefined)) return null;
  return {...value};
}
const sameCall = (a, b) => ['toolId','callId','rootCallId','argsDigest'].every(key => a[key] === b[key]);
const sameBinding = (a, b) => !!a && !!b && ['targetId','generation','catalogRevision','bridgeCatalogRevision'].every(key => a[key] === b[key]);
function abortRace(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);signal.addEventListener('abort', abort, {once: true});
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Private per-Run authorization transport. No arguments, results or identities
 * cross this channel; all responses are one-use, bound to the actual Run RPC.
 * It intentionally never calls the ordinary Run cancellation endpoint. */
export function createNativeToolsTransport({binding, allow = [], access, policy, post, restricted = () => false, signals = [], timeoutMs = 5000, now = Date.now} = {}) {
  const allowed = new Set(allow.map(name => `native:${name}`));
  const seen = new Set(), calls = new Set(), leases = new Map(), pending = new Set(), listeners = [];
  const controller = new AbortController();
  let revoked = false, revokeTask, closed = false, closeTask;
  function currentAllowed(state, id) {
    return state?.status === 'connected' && sameBinding(binding, state) && state.tools?.some(tool => tool.id === id && tool.effectiveEnabled && tool.available);
  }
  async function release(spec, lease) {
    if (leases.get(lease.leaseId) !== lease) return;
    leases.delete(lease.leaseId);
    if (typeof access?.authorize !== 'function') return;
    const signal = AbortSignal.timeout(Math.min(timeoutMs, 1000));
    try {await abortRace(access.authorize({...spec, stage: 'after', leaseId: lease.leaseId, permissionRevision: lease.permissionRevision}, {signal}), signal);} catch {}
  }
  function revoke(reason = 'NATIVE_AUTH_REVOKED') {
    if (revokeTask) return revokeTask;
    revoked = true;controller.abort(new Error(safeReason(reason)));
    revokeTask = (async () => {
      await Promise.allSettled([...(binding || seen.size ? [Promise.resolve().then(() => post({action: 'revoke'}))] : []), ...[...leases.values()].map(lease => release(lease.spec, lease))]);
    })();
    return revokeTask;
  }
  for (const signal of [access?.signal, ...signals].filter(Boolean)) {
    const abort = () => {void revoke();};
    signal.addEventListener('abort', abort, {once: true});listeners.push(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) void revoke();
  }
  async function decide(spec, signal) {
    if (revoked || closed || restricted()) return deny('NATIVE_AUTH_REVOKED');
    if (!binding || typeof access?.authorize !== 'function' || !allowed.has(spec.toolId)) return deny('NATIVE_ACCESS_UNAVAILABLE');
    let lease;
    if (spec.stage !== 'before') {
      lease = leases.get(spec.leaseId);
      if (!lease || !sameCall(lease.spec, spec) || lease.permissionRevision !== spec.permissionRevision) return deny('NATIVE_AUTH_LEASE_INVALID');
      if (lease.expiresAt <= now()) {await release(spec, lease);return deny('NATIVE_AUTH_EXPIRED');}
    }
    const state = await abortRace(policy(), signal);
    if (!currentAllowed(state, spec.toolId)) {void revoke('NATIVE_POLICY_CHANGED');return deny('NATIVE_POLICY_CHANGED');}
    if (spec.stage === 'before') {if (calls.has(spec.callId)) return deny('NATIVE_AUTH_REQUEST_INVALID');calls.add(spec.callId);}
    const result = await abortRace(access.authorize(spec, {signal}), signal);
    if (spec.stage === 'after') leases.delete(spec.leaseId);
    if (signal.aborted || revoked || closed || restricted()) return deny('NATIVE_AUTH_REVOKED');
    if (!plain(result) || result.allowed !== true) {
      if (lease) await release(spec, lease);
      return deny(safeReason(result?.reason));
    }
    if (Object.keys(result).some(key => !['allowed','leaseId','permissionRevision','expiresAt'].includes(key)) || !leaseId(result.leaseId) || !revision(result.permissionRevision) || !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= now() || result.expiresAt > now() + 3000 || (lease && (lease.leaseId !== result.leaseId || lease.permissionRevision !== result.permissionRevision)) || (!lease && leases.has(result.leaseId))) return deny('NATIVE_AUTH_DECISION_INVALID');
    // Track a valid newly issued lease before any more awaited I/O so revoke
    // can release it if policy changes during the final check.
    if (spec.stage !== 'after') leases.set(result.leaseId, {...result, spec});
    const latest = await abortRace(policy(), signal);
    if (!currentAllowed(latest, spec.toolId) || restricted()) {void revoke('NATIVE_POLICY_CHANGED');return deny('NATIVE_POLICY_CHANGED');}
    // Recheck after awaited policy I/O: a short lease must never be resurrected.
    if (result.expiresAt <= now()) return deny('NATIVE_AUTH_EXPIRED');
    return {allowed: true, leaseId: result.leaseId, permissionRevision: result.permissionRevision, expiresAt: result.expiresAt};
  }
  function handle(event) {
    if (event?.type !== 'native-tool-authorization') return false;
    if (!uuid(event.requestId) || seen.has(event.requestId)) return true;
    if (seen.size >= 4096) {void revoke('NATIVE_AUTH_REQUEST_LIMIT');return true;}
    seen.add(event.requestId);
    const spec = readSpec(event.spec);
    const task = (async () => {
      let decision;
      if (!spec || seen.size > 4096 || pending.size >= 64) decision = deny('NATIVE_AUTH_REQUEST_INVALID');
      else {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
        try {decision = await abortRace(decide(spec, signal), signal);} catch {decision = deny(revoked ? 'NATIVE_AUTH_REVOKED' : 'NATIVE_AUTH_TIMEOUT');}
      }
      try {await post({requestId: event.requestId, decision});} catch {void revoke('NATIVE_AUTH_DISCONNECTED');}
    })();
    pending.add(task);void task.finally(() => pending.delete(task));
    return true;
  }
  function policyChanged(state) {
    if (binding && (state.status !== 'connected' || ['targetId','generation','catalogRevision'].some(key=>binding[key]!==state[key]) || [...allowed].some(id => !state.tools?.some(tool=>tool.id===id&&tool.effectiveEnabled&&tool.available)))) return revoke('NATIVE_POLICY_CHANGED');
  }
  function close() {
    if (closeTask) return closeTask;
    closed = true;listeners.splice(0).forEach(remove => remove());
    closeTask = (async () => {await revoke('NATIVE_RUN_FINISHED');await Promise.allSettled([...pending]);})();
    return closeTask;
  }
  return {handle, revoke, close, policyChanged, get revoked() {return revoked;}};
}
