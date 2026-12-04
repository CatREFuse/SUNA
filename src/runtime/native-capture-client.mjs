import { randomUUID } from 'node:crypto';
import { MAX_CAPTURE_BYTES, petIdentity } from './pet-capture-contract.mjs';

const failure = (code, message) => Object.assign(new Error(message), { code });
/** Only the parent Electron process can answer this private child-process IPC. */
export function createNativeCaptureClient({ transport = process, timeoutMs = 45000 } = {}) {
  const pending = new Map(); let closed = false;
  const send = value => { if (!transport.connected || typeof transport.send !== 'function') throw failure('SELFIE_UNAVAILABLE', '原生角色渲染服务未连接'); transport.send(value, error => { if (error) close(); }); };
  const onMessage = message => {
    if (message?.type !== 'pet-capture-result' || !pending.has(message.id)) return;
    const task = pending.get(message.id);
    if (!message.ok) return task.finish(failure(message.error?.code || 'SELFIE_CAPTURE_FAILED', message.error?.message || '角色画布捕获失败'));
    const result = message.result;
    if (!result || result.mime !== 'image/png' || result.source?.scope==='scene' || result.source?.sceneId!==undefined || typeof result.data !== 'string' || result.data.length > Math.ceil(MAX_CAPTURE_BYTES / 3) * 4 || result.source?.characterId !== task.characterId || result.source?.assetIdentity !== task.identity) return task.finish(failure('SELFIE_SOURCE_MISMATCH', '角色截图来源与请求不一致'));
    task.finish(null, result);
  };
  function close() {
    if (closed) return; closed = true;
    for (const task of pending.values()) task.finish(failure('SELFIE_UNAVAILABLE', '原生角色渲染服务已关闭'));
    transport.off('message', onMessage); transport.off('disconnect', close);
  }
  function captureSelfie({ characterId, pet, signal } = {}) {
    if (closed) return Promise.reject(failure('SELFIE_UNAVAILABLE', '原生角色渲染服务已关闭'));
    if (signal?.aborted) return Promise.reject(failure('RUN_CANCELLED', '角色截图已取消'));
    if (typeof characterId !== 'string' || !characterId || characterId.length > 200 || !['glb', 'frames', 'vrm', 'live2d'].includes(pet?.type) || !pet.url?.startsWith('/assets-local/')) return Promise.reject(failure('SELFIE_UNAVAILABLE', '当前角色没有可用的本地形象'));
    if (pending.size >= 4) return Promise.reject(failure('SELFIE_BUSY', '角色截图服务繁忙，请稍后重试'));
    return new Promise((resolve, reject) => {
      const id = randomUUID(), identity = petIdentity(pet); let timer;
      const finish = (error, value) => { if (!pending.delete(id)) return; clearTimeout(timer); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(value); };
      const abort = () => { try { send({ type: 'pet-capture-cancel', id }); } catch {} finish(failure('RUN_CANCELLED', '角色截图已取消')); };
      pending.set(id, { finish, identity, characterId }); signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => { try { send({ type: 'pet-capture-cancel', id }); } catch {} finish(failure('SELFIE_CAPTURE_TIMEOUT', '角色形象渲染超时')); }, timeoutMs);
      try { send({ type: 'pet-capture', id, characterId, pet }); } catch (error) { finish(error); }
    });
  }
  transport.on('message', onMessage); transport.on('disconnect', close);
  return { captureSelfie, close };
}
