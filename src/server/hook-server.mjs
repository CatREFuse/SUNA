import http from 'node:http';
import {isIP} from 'node:net';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {readFile, rm} from 'node:fs/promises';
import {atomicJson} from './security.mjs';
import path from 'node:path';
import {SHM_PROTOCOL_ID, SHM_PROTOCOL_VERSION} from '../core/event-message.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_HTTP_BYTES = 128 * 1024;
const MAX_WS_FRAME_BYTES = 128 * 1024;
const MAX_WS_CONNECTIONS = 32;
const MAX_PENDING_SUBMISSIONS = 16;

function equalToken(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const corsMethods = new Map([['/hooks/messages', ['POST']], ['/hooks/health', ['GET', 'HEAD']]]);
const corsHeaders = ['Authorization', 'Content-Type', 'X-Suna-Hook-Token'];

function handleCors(req, res, pathname) {
  const methods = corsMethods.get(pathname);
  if (!methods) return false;
  res.setHeader('access-control-allow-origin', '*');
  if (req.method !== 'OPTIONS' || !req.headers.origin) return false;
  const method = req.headers['access-control-request-method'];
  const requested = String(req.headers['access-control-request-headers'] ?? '').split(',')
    .map(name => name.trim().toLowerCase()).filter(Boolean);
  if (!methods.includes(method) || requested.some(name => !corsHeaders.some(header => header.toLowerCase() === name))) {
    writeJson(res, 403, {ok: false, code: 'HOOK_PREFLIGHT_DENIED', message: 'Hook 跨域请求的方法或请求头不受支持'});
    return true;
  }
  res.writeHead(204, {
    'access-control-allow-methods': methods.join(', '),
    'access-control-allow-headers': corsHeaders.join(', '),
    'cache-control': 'no-store',
  });
  res.end();
  return true;
}

function extractToken(headers = {}) {
  const explicit = headers['x-suna-hook-token'];
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/iu.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function sendWsJson(socket, payload) {
  if (socket.destroyed || !socket.writable) return;
  socket.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(payload), 'utf8')));
}

function sendWsClose(socket, code = 1000, reason = '') {
  if (socket.destroyed || !socket.writable) return;
  const text = Buffer.from(reason, 'utf8').subarray(0, 120);
  const body = Buffer.alloc(2 + text.length);
  body.writeUInt16BE(code, 0);
  text.copy(body, 2);
  socket.write(encodeWsFrame(0x08, body));
  socket.end();
}

function readJsonBody(req, maxBytes = MAX_HTTP_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Hook 请求体过大'), {code: 'SHM_BODY_TOO_LARGE', status: 413}));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        reject(Object.assign(new Error('Hook 请求体不能为空'), {code: 'SHM_INVALID_ARGUMENT', status: 400}));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Hook 请求体必须是合法 JSON'), {code: 'SHM_INVALID_JSON', status: 400}));
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res, status, payload) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function errorStatus(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) return error.status;
  switch (error?.code) {
    case 'IDEMPOTENCY_CONFLICT': return 409;
    case 'HOOK_GRANT_DENIED': return 401;
    case 'NOT_FOUND':
    case 'CHARACTER_NOT_FOUND':
    case 'CONVERSATION_NOT_FOUND': return 404;
    case 'TARGET_DENIED':
    case 'CONVERSATION_INACTIVE': return 403;
    case 'SHM_BODY_TOO_LARGE':
    case 'SHM_METADATA_TOO_LARGE': return 413;
    case 'SERVICE_CLOSING': return 503;
    default: return 400;
  }
}

export async function createHookServer({
  dataDir,
  sendHookMessage,
  subscribeRunEvents,
  token: explicitToken,
  standalonePort,
  standaloneHost,
  integrations,
  log = () => {},
} = {}) {
  if (typeof sendHookMessage !== 'function') {
    throw new TypeError('sendHookMessage callback is required');
  }
  const configuredHost = standaloneHost ?? process.env.SAND_HOOK_HOST;
  const configuredPort = standalonePort ?? process.env.SAND_HOOK_PORT;
  const bindHost = configuredHost ?? '127.0.0.1';
  const bindPort = typeof configuredPort === 'string' && /^\d+$/u.test(configuredPort) ? Number(configuredPort) : configuredPort;
  if (configuredHost !== undefined && (!isIP(bindHost) || bindHost.includes('%') || bindPort === undefined)) {
    throw new TypeError('SAND_HOOK_HOST requires an IP address and SAND_HOOK_PORT');
  }
  if (bindPort !== undefined && (!Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535)) {
    throw new TypeError('SAND_HOOK_PORT must be an integer from 0 to 65535');
  }
  const runtimeDir = dataDir ? path.join(dataDir, 'runtime') : null;
  const authFile = runtimeDir ? path.join(runtimeDir, 'hook-auth.json') : null;
  const endpointFile = runtimeDir ? path.join(runtimeDir, 'hook-endpoint.json') : null;

  let previousAuth;
  if (authFile) {
    try { previousAuth = JSON.parse(await readFile(authFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  }
  const configuredToken = explicitToken || process.env.SAND_HOOK_TOKEN;
  const storedToken = typeof previousAuth?.token === 'string' && previousAuth.token.length >= 24 ? previousAuth.token : '';
  const hookToken = configuredToken || storedToken || randomBytes(32).toString('base64url');
  const legacyRevision = equalToken(previousAuth?.token, hookToken) &&
    Number.isSafeInteger(previousAuth?.credentialRevision) && previousAuth.credentialRevision > 0
    ? previousAuth.credentialRevision : randomBytes(6).readUIntBE(0, 6) + 1;
  if (authFile) {
    await atomicJson(authFile, {
      protocol: SHM_PROTOCOL_ID,
      version: SHM_PROTOCOL_VERSION,
      token: hookToken,
      credentialRevision: legacyRevision,
      updatedAt: new Date().toISOString(),
    });
  }

  const sockets = new Set();
  const subscribers = new Map(); // eventId -> Map<socket, listener>
  let closing = false;
  let standaloneServer = null;
  let boundBaseUrl = null;
  let boundWsUrl = null;
  let pendingSubmissions = 0;

  async function withSubmission(operation) {
    if (pendingSubmissions >= MAX_PENDING_SUBMISSIONS) {
      throw Object.assign(new Error('Hook 请求正在处理中，请稍后重试'), {code:'HOOK_RATE_LIMITED',status:429});
    }
    pendingSubmissions++;
    try { return await operation(); }
    finally { pendingSubmissions--; }
  }


  const unsubscribeRuns = subscribeRunEvents?.(event => {
    if (!event?.eventId) return;
    const targets = subscribers.get(event.eventId);
    if (!targets?.size) return;
    const frame = {
      type: event.type,
      protocol: SHM_PROTOCOL_ID,
      message_id: event.messageId,
      event_id: event.eventId,
      run_id: event.runId ?? null,
      character_id: event.characterId ?? null,
      channel_id: event.channelId ?? null,
      ...(event.status ? {status: event.status} : {}),
      ...(event.error ? {error: event.error} : {}),
      ...(event.code ? {code: event.code} : {}),
      ts: new Date().toISOString(),
    };
    for (const listener of targets.values()) listener(frame);
    if (event.type === 'run.completed') subscribers.delete(event.eventId);
  });

  function trackSocketEvent(socket, eventId, onEvent = frame => sendWsJson(socket, frame)) {
    if (!eventId || !sockets.has(socket)) return;
    let listeners = subscribers.get(eventId);
    if (!listeners) {
      listeners = new Map();
      subscribers.set(eventId, listeners);
    }
    if (!listeners.has(socket)) listeners.set(socket, onEvent);
  }

  function untrackSocket(socket) {
    sockets.delete(socket);
    for (const [eventId, set] of subscribers.entries()) {
      set.delete(socket);
      if (!set.size) subscribers.delete(eventId);
    }
  }

  const legacyLifetime = new AbortController();
  const legacyPrincipal = Object.freeze({
    integrationId: 'legacy-hook', revision: legacyRevision, signal: legacyLifetime.signal, assertCurrent: () => !closing,
  });
  function resolvePrincipal(binding) {
    if (closing || !binding) return null;
    if (binding.integrationId === legacyPrincipal.integrationId) {
      return binding.revision === legacyRevision ? legacyPrincipal : null;
    }
    return integrations?.resolvePrincipal(binding) ?? null;
  }
  const unauthorized = () => Object.assign(new Error('Hook 鉴权失败，请提供有效的 Token'), {code: 'HOOK_UNAUTHORIZED', status: 401});
  function authenticate(token) {
    return equalToken(token, hookToken) ? legacyPrincipal : integrations?.authenticate(token) ?? null;
  }
  function submit(payload, principal, options = {}) {
    if (!principal?.assertCurrent()) throw unauthorized();
    const trustedOptions = {...options, hookPrincipal: principal};
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return sendHookMessage(payload, trustedOptions);
    const {user_instruction: instruction, ...body} = payload;
    if (Object.hasOwn(payload, 'user_instruction') &&
        (typeof instruction !== 'string' || !instruction.trim() || Buffer.byteLength(instruction) > 8192 ||
         /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(instruction))) {
      throw Object.assign(new Error('user_instruction 必须为 1–8192 UTF-8 字节的文本'), {code: 'HOOK_INSTRUCTION_INVALID', status: 400});
    }
    const input = principal === legacyPrincipal ? body : {...body, source: 'integration:' + principal.integrationId};
    return sendHookMessage(input, {...trustedOptions, ...(instruction === undefined ? {} : {userInstruction: instruction})});
  }
  function checkAuth(headers) {
    const principal = authenticate(extractToken(headers));
    if (!principal) throw unauthorized();
    return principal;
  }

  async function handleHttp(req, res, url) {
    const pathname = url.pathname;
    if (!pathname.startsWith('/hooks/')) return false;
    if (handleCors(req, res, pathname)) return true;
    if (closing) {
      writeJson(res, 503, {ok: false, code: 'SERVICE_CLOSING', message: 'Hook 服务正在关闭'});
      return true;
    }
    if (pathname === '/hooks/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET, HEAD');
        writeJson(res, 405, {ok: false, code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET'});
        return true;
      }
      writeJson(res, 200, {
        ok: true,
        protocol: SHM_PROTOCOL_ID,
        version: SHM_PROTOCOL_VERSION,
        httpPath: '/hooks/messages',
        wsPath: '/hooks/ws',
      });
      return true;
    }
    if (pathname === '/hooks/messages') {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        writeJson(res, 405, {ok: false, code: 'METHOD_NOT_ALLOWED', message: '发送 Hook Message 仅支持 POST'});
        return true;
      }
      try {
        const principal = checkAuth(req.headers);
        const receipt = await withSubmission(async () => submit(await readJsonBody(req), principal));
        if (!principal.assertCurrent()) throw unauthorized();
        log('hook.http.accepted', {
          integrationId: principal.integrationId,
          messageId: receipt.message_id,
          eventId: receipt.event_id,
          characterId: receipt.character_id,
          channelId: receipt.channel_id,
          visibility: receipt.visibility,
          duplicate: receipt.duplicate === true,
        });
        writeJson(res, 202, {ok: true, protocol: SHM_PROTOCOL_ID, ...receipt});
      } catch (error) {
        const status = errorStatus(error);
        log('hook.http.rejected', {status, code: error.code ?? 'HOOK_ERROR'});
        writeJson(res, status, {
          ok: false,
          code: error.code ?? 'HOOK_ERROR',
          message: error.message || 'Hook Message 处理失败',
        });
      }
      return true;
    }
    writeJson(res, 404, {ok: false, code: 'NOT_FOUND', message: 'Hook 路由不存在'});
    return true;
  }

  function handleUpgrade(req, socket, head = Buffer.alloc(0), url) {
    if (url.pathname !== '/hooks/ws') return false;
    if (closing) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    if (sockets.size >= MAX_WS_CONNECTIONS) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      return true;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
    if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim()) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }

    const headerToken = extractToken(req.headers);
    let principal = null;
    if (headerToken) {
      principal = authenticate(headerToken);
      if (!principal) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return true;
      }
    }

    const accept = createHash('sha1').update(key.trim() + WS_GUID).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));

    sockets.add(socket);
    if (principal) {
      sendWsJson(socket, {
        type: 'connected',
        protocol: SHM_PROTOCOL_ID,
        version: SHM_PROTOCOL_VERSION,
        authenticated: true,
      });
    } else {
      sendWsJson(socket, {
        type: 'hello',
        protocol: SHM_PROTOCOL_ID,
        version: SHM_PROTOCOL_VERSION,
        authenticated: false,
        hint: 'Send {"type":"auth","token":"<hook_token>"} first',
      });
    }

    let buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragmentedBuffer;
    let fragmentBytes = 0;
    let fragmentedOpcode = 0;

    async function handleTextMessage(rawText) {
      let msg;
      try {
        msg = JSON.parse(rawText);
      } catch {
        sendWsJson(socket, {type: 'error', code: 'SHM_INVALID_JSON', message: 'WebSocket 帧必须是合法 JSON'});
        return;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        sendWsJson(socket, {type: 'error', code: 'SHM_INVALID_ARGUMENT', message: 'WebSocket 帧必须是 JSON 对象'});
        return;
      }
      if (msg.type === 'ping') {
        sendWsJson(socket, {type: 'pong', ts: new Date().toISOString()});
        return;
      }
      if (msg.type === 'auth') {
        // A socket belongs to one principal for its lifetime.
        const candidate = authenticate(msg.token);
        if (candidate && (!principal || principal.assertCurrent() &&
            candidate.integrationId === principal.integrationId && candidate.revision === principal.revision)) {
          principal = candidate;
          sendWsJson(socket, {
            type: 'auth.ok',
            protocol: SHM_PROTOCOL_ID,
            version: SHM_PROTOCOL_VERSION,
            authenticated: true,
          });
        } else {
          sendWsJson(socket, {type: 'error', code: 'HOOK_UNAUTHORIZED', message: 'Hook Token 无效'});
          sendWsClose(socket, 4001, 'Unauthorized');
        }
        return;
      }
      if (!principal?.assertCurrent()) {
        sendWsJson(socket, {type: 'error', code: 'HOOK_UNAUTHORIZED', message: '请先通过 Header 或 auth 帧完成鉴权'});
        sendWsClose(socket, 4001, 'Unauthorized');
        return;
      }

      const payload = msg.type === 'hook.send' ? msg.payload : msg;
      const clientMsgId = typeof payload?.message_id === 'string' ? payload.message_id : undefined;
      try {
        let earlyFrames;
        const submittedPrincipal = principal;
        const current = () => submittedPrincipal.assertCurrent();
        const receipt = await withSubmission(() => submit(payload,submittedPrincipal,{onAccepted(accepted){
          earlyFrames=[];
          trackSocketEvent(socket,accepted.event_id,frame=>{
            if(!current())return;
            if(earlyFrames)earlyFrames.push(frame);
            else sendWsJson(socket,frame);
          });
        }}));
        if(!current())throw unauthorized();
        if(!earlyFrames&&!receipt.duplicate&&receipt.applied_mode==='queue')trackSocketEvent(socket,receipt.event_id,frame=>{
          if(current())sendWsJson(socket,frame);
        });
        log('hook.ws.accepted', {
          integrationId: submittedPrincipal.integrationId,
          messageId: receipt.message_id,
          eventId: receipt.event_id,
          characterId: receipt.character_id,
          channelId: receipt.channel_id,
          visibility: receipt.visibility,
          duplicate: receipt.duplicate === true,
        });
        sendWsJson(socket, {type: 'ack', protocol: SHM_PROTOCOL_ID, ...receipt});
        const buffered=earlyFrames;
        earlyFrames=undefined;
        for(const frame of buffered??[])sendWsJson(socket,frame);
      } catch (error) {
        log('hook.ws.rejected', {code: error.code ?? 'HOOK_ERROR'});
        sendWsJson(socket, {
          type: 'error',
          ...(clientMsgId ? {message_id: clientMsgId} : {}),
          code: error.code ?? 'HOOK_ERROR',
          message: error.message || 'Hook Message 处理失败',
        });
      }
    }

    function drainFrames() {
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (!masked) {
          sendWsClose(socket, 1002, 'Client frames must be masked');
          return;
        }
        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
            sendWsClose(socket, 1009, 'Frame too large');
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }
        if (payloadLen > MAX_WS_FRAME_BYTES) {
          sendWsClose(socket, 1009, 'Frame too large');
          return;
        }
        const totalLen = offset + 4 + payloadLen;
        if (buffer.length < totalLen) return;

        const mask = buffer.subarray(offset, offset + 4);
        const rawPayload = Buffer.from(buffer.subarray(offset + 4, totalLen));
        buffer = buffer.subarray(totalLen);
        for (let i = 0; i < rawPayload.length; i++) rawPayload[i] ^= mask[i & 3];

        if (opcode === 0x08) {
          sendWsClose(socket, 1000, 'Normal closure');
          return;
        }
        if (opcode === 0x09) {
          if (!socket.destroyed && socket.writable) socket.write(encodeWsFrame(0x0a, rawPayload));
          continue;
        }
        if (opcode === 0x0a) continue;

        if (opcode === 0x01 || opcode === 0x02) {
          if (fragmentedOpcode) {
            sendWsClose(socket, 1002, 'Expected continuation frame');
            return;
          }
          if (!fin) {
            fragmentedOpcode = opcode;
            fragmentedBuffer = Buffer.allocUnsafe(MAX_WS_FRAME_BYTES);
            rawPayload.copy(fragmentedBuffer);
            fragmentBytes = rawPayload.length;
            continue;
          }
          if (opcode === 0x01) void handleTextMessage(rawPayload.toString('utf8'));
          else sendWsJson(socket, {type: 'error', code: 'SHM_UNSUPPORTED_FRAME', message: '请发送 UTF-8 JSON 文本帧'});
          continue;
        }
        if (opcode === 0x00 && fragmentedOpcode) {
          if (fragmentBytes + rawPayload.length > MAX_WS_FRAME_BYTES) {
            sendWsClose(socket, 1009, 'Message too large');
            return;
          }
          rawPayload.copy(fragmentedBuffer, fragmentBytes);
          fragmentBytes += rawPayload.length;
          if (fin) {
            const full = fragmentedBuffer.subarray(0, fragmentBytes);
            const finalOp = fragmentedOpcode;
            fragmentedBuffer = undefined;
            fragmentBytes = 0;
            fragmentedOpcode = 0;
            if (finalOp === 0x01) void handleTextMessage(full.toString('utf8'));
            else sendWsJson(socket, {type: 'error', code: 'SHM_UNSUPPORTED_FRAME', message: '请发送 UTF-8 JSON 文本帧'});
          }
          continue;
        }
        sendWsClose(socket, 1003, 'Unsupported opcode');
        return;
      }
    }

    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      drainFrames();
    });
    socket.on('close', () => untrackSocket(socket));
    socket.on('error', () => untrackSocket(socket));
    if (buffer.length) drainFrames();
    return true;
  }

  async function writeDiscovery(baseUrl) {
    boundBaseUrl = baseUrl;
    const parsed = new URL(baseUrl);
    const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    boundWsUrl = `${wsProtocol}//${parsed.host}/hooks/ws`;
    if (!endpointFile) return;
    await atomicJson(endpointFile, {
      protocol: SHM_PROTOCOL_ID,
      version: SHM_PROTOCOL_VERSION,
      httpUrl: `${parsed.origin}/hooks/messages`,
      healthUrl: `${parsed.origin}/hooks/health`,
      wsUrl: boundWsUrl,
      authFile,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
  }

  let standaloneUrl = null;
  if (bindPort !== undefined) {
    standaloneServer = http.createServer((req, res) => {
      let url;
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); }
      catch { return writeJson(res, 400, {ok: false, code: 'HOOK_URL_INVALID', message: 'Hook 请求路径无效'}); }
      void handleHttp(req, res, url).then(handled => {
        if (!handled) writeJson(res, 404, {ok: false, code: 'NOT_FOUND', message: 'Hook 路由不存在'});
      });
    });
    standaloneServer.on('upgrade', (req, socket, head) => {
      let url;
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); }
      catch { socket.destroy(); return; }
      if (!handleUpgrade(req, socket, head, url)) socket.destroy();
    });
    await new Promise((resolve, reject) => {
      standaloneServer.once('error', reject);
      standaloneServer.listen(bindPort, bindHost, resolve);
    });
    const {address, port} = standaloneServer.address();
    const destination = address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '::1' : address;
    standaloneUrl = `http://${isIP(destination) === 6 ? '[' + destination + ']' : destination}:${port}`;
  }

  return {
    token: hookToken,
    authFile,
    endpointFile,
    get standaloneUrl() { return standaloneUrl; },
    get info() {
      return {
        protocol: SHM_PROTOCOL_ID,
        version: SHM_PROTOCOL_VERSION,
        httpUrl: boundBaseUrl ? `${new URL(boundBaseUrl).origin}/hooks/messages` : null,
        healthUrl: boundBaseUrl ? `${new URL(boundBaseUrl).origin}/hooks/health` : null,
        wsUrl: boundWsUrl,
        ...(standaloneUrl ? {standaloneHttpUrl: `${standaloneUrl}/hooks/messages`, standaloneWsUrl: standaloneUrl.replace(/^http/, 'ws') + '/hooks/ws'} : {}),
        authFile,
        endpointFile,
      };
    },
    handleHttp,
    handleUpgrade,
    resolvePrincipal,
    async attachMainServer(mainBaseUrl) {
      await writeDiscovery(standaloneUrl ?? mainBaseUrl);
    },
    async close() {
      closing = true;
      legacyLifetime.abort();
      unsubscribeRuns?.();
      for (const sock of [...sockets]) sendWsClose(sock, 1001, 'Server shutting down');
      sockets.clear();
      subscribers.clear();
      if (standaloneServer) {
        await new Promise(resolve => {
          standaloneServer.close(resolve);
          standaloneServer.closeAllConnections?.();
        });
      }
      if (endpointFile) {
        try {
          const current = JSON.parse(await readFile(endpointFile, 'utf8'));
          if (current?.pid === process.pid) await rm(endpointFile, {force: true});
        } catch {}
      }
    },
  };
}
