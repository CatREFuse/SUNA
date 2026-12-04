// Real Book/Core gate -> Client policy/transport -> official DSH -> confined
// native backend. Only the remote language model is a localhost fixture.
// Observation wrappers delegate unchanged; they never grant authorization.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {mkdtemp, realpath, mkdir, readFile, writeFile, rm, readdir} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtimeDir = path.resolve(process.argv[2] || path.join(root, '.suna-dev/runtime/runtimes/0.2.1-rc.5-bf774be7'));
const reportPath = path.resolve(process.argv[3] || path.join(root, 'artifacts/dsh-native-client-smoke.json'));
const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), 'suna-native-client-')));
const runtimeData = path.join(temporary, 'runtime'), bookData = path.join(temporary, 'book');
const checks = [], cases = new Map(), phases = [], wire = [];
const report = {checkedAt:new Date().toISOString(), passed:false, checks, cases:[], sourceHashes:{},
  evidence:'Real createBookService, SQLite, Core native access, createDshRuntime management CAS and SUNA_NATIVE_AUTH_V1 transport, official DSH and confined native backend. Only model responses are a deterministic localhost fixture; no real model/account acceptance, screens, production data, or production permissions.',
  observations:'Core authorize and fetch wrappers only record safe metadata and delegate unchanged. No substitute authorization, native tool handler, preset or backend.'};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const pass = (name, value) => {checks.push({name, passed:true, ...(value === undefined ? {} : {value})}); console.log('PASS ' + name);};
const code = error => String(error?.code || error?.name || 'ERROR');
let runtime, book, connection, dshPid;
const originalFetch = globalThis.fetch;
globalThis.fetch = async function observedFetch(input, options) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (connection && url.origin === new URL(connection.endpoint).origin && options?.method === 'POST' && url.pathname === '/runs') {
    const payload = JSON.parse(options.body);
    wire.push({nativeTools:structuredClone(payload.nativeTools), contextId:payload.contextId});
  }
  return originalFetch(input, options);
};
const fixture = http.createServer(async (req, res) => {
  try {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const marker = JSON.stringify(body.messages).match(/__NATIVE_CLIENT_([A-Z_]+)__/g)?.at(-1);
    const item = cases.get(marker), names = body.tools?.map(tool => tool.function.name) || [];
    res.writeHead(200, {'content-type':'text/event-stream'});
    const frame = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({id:'client-fixture', object:'chat.completion.chunk', created:1, model:'native-client-fixture', choices:[{index:0, delta, finish_reason}]}) + '\n\n');
    if (!names.length || !item) {frame({role:'assistant', content:'Local fixture auxiliary response'}); frame({}, 'stop');}
    else {
      item.requests++;
      item.schemas.push(names);
      const receipts = body.messages.filter(message => message.role === 'tool');
      // Preserve no raw result/arguments in the durable report.
      item.receiptCount = Math.max(item.receiptCount, receipts.length);
      item.receipts = receipts;
      const step = item.plan[receipts.length];
      if (step) {
        const [name, args] = step;
        frame({role:'assistant', tool_calls:[{index:0, id:`client-${item.name}-${receipts.length}`, type:'function', function:{name, arguments:JSON.stringify(args)}}]});
        frame({}, 'tool_calls');
      } else {frame({role:'assistant', content:'Private fixture completion'}); frame({}, 'stop');}
    }
    res.end('data: [DONE]\n\n');
  } catch {res.writeHead(500); res.end('fixture failed');}
});
async function waitFor(predicate, message, timeout = 30000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {if (await predicate()) return; await delay(40);}
  throw new Error(message);
}
const exists = async filename => readFile(filename).then(() => true, error => {if (error.code === 'ENOENT') return false; throw error;});
const dead = pid => {try {process.kill(pid, 0); return false;} catch (error) {if (error.code === 'ESRCH') return true; throw error;}};
async function policy(changes) {
  const current = await runtime.getNativeTools();
  return runtime.setNativeTools({expectedVersion:current.version, targetId:current.targetId, generation:current.generation, catalogRevision:current.catalogRevision, changes});
}
function permission(item, tool, value) {
  return book.setPermission({expectedVersion:book.getPermissions().version, characterId:item.characterId, tool:'native:' + tool, scope:'conversation', conversationId:item.conversationId, field:'local', value});
}
function newCase(name, steps) {
  const character = book.createCharacter({name:'Native fixture ' + name});
  const conversation = book.createConversation({title:name, channel:'desktop', kind:'direct', participantIds:[character.id]});
  const item = {name, marker:`__NATIVE_CLIENT_${name.toUpperCase()}__`, characterId:character.id, conversationId:conversation.id, workspace:path.join(bookData, 'workspaces', character.id), requests:0, schemas:[], receipts:[], receiptCount:0,
    plan:[...steps, ['send_message', {content:`<dialog>client-visible-${name}</dialog>`}]]};
  cases.set(item.marker, item); return item;
}
async function runCase(item) {
  const result = await book.sendMessage({conversationId:item.conversationId, text:item.marker, requestId:'request-' + item.name});
  assert.equal(result.runs.length, 1); assert.equal(result.runs[0].status, 'completed', result.runs[0].error);
  const visible = book.snapshot().messages.filter(message => message.conversationId === item.conversationId && message.sender.type === 'character');
  assert.deepEqual(visible.map(message => message.text), ['client-visible-' + item.name]);
  assert(book.snapshot().messageTasks.some(task => task.conversation_id === item.conversationId && task.status === 'completed'));
  return result;
}
const ownPhases = item => phases.filter(event => event.characterId === item.characterId);
const longCommand = 'printf "%s\\n" "$$" > parent.pid; set -m; (sleep 30; printf escaped > future.txt) & printf "%s\\n" "$!" > child.pid; wait';
async function commandStarted(item) {await waitFor(async () => (await exists(path.join(item.workspace, 'parent.pid'))) && (await exists(path.join(item.workspace, 'child.pid'))), 'isolated long command did not start');}
async function commandDead(item) {
  for (const filename of ['parent.pid', 'child.pid']) {
    const pid = Number((await readFile(path.join(item.workspace, filename), 'utf8')).trim());
    assert(Number.isSafeInteger(pid) && pid > 1);
    await waitFor(() => dead(pid), 'owned command process survived revocation', 5000);
  }
  assert.equal(await exists(path.join(item.workspace, 'future.txt')), false);
}

try {
  const sources = ['src/core/book-service.mjs','src/core/native-tool-access.mjs','src/core/tool-permissions.mjs','src/runtime/dsh-runtime.mjs','src/runtime/native-tools-policy.mjs','src/runtime/native-tools-transport.mjs',
    ...['index.mjs','native-tools.mjs','native-preset.mjs','native-execution.mjs','native-backends.mjs'].map(name => 'plugins/suna-dsh/' + name)];
  for (const filename of sources) report.sourceHashes[filename] = hash(await readFile(path.join(root, filename)));
  await new Promise((resolve, reject) => {fixture.once('error', reject); fixture.listen(0, '127.0.0.1', resolve);});
  runtime = createDshRuntime({projectRoot:root, dataDir:runtimeData, runtimeDir, pluginDir:path.join(root, 'plugins/suna-dsh')});
  const offline = await runtime.getNativeTools(); assert.equal(offline.status, 'disconnected'); assert.equal(offline.tools.length, 0);
  pass('management GET leaves a stopped runtime stopped and has no fabricated catalog');
  await runtime.setModelConfig({provider:'native-client-fixture', model:'native-client-fixture', apiKey:'isolated-local-fixture', baseURL:`http://127.0.0.1:${fixture.address().port}/v1`});
  const health = await runtime.start(); report.runtimeVersion = health.version; report.pluginVersion = health.pluginVersion;
  assert(health.capabilities.includes('native-tools-auth-v1'));
  connection = JSON.parse(await readFile(path.join(runtimeData, 'dsh-home/suna-bridge/connection.json'), 'utf8')); dshPid = connection.pid;
  const raw = await originalFetch(connection.endpoint + '/native-tools', {headers:{authorization:'Bearer ' + connection.token}}).then(response => response.json());
  const current = await runtime.getNativeTools(); assert.equal(current.status, 'connected');
  assert(current.generation && current.catalogRevision && current.targetId);
  for (const name of ['read','write','bash']) assert(current.tools.some(tool => tool.name === name && tool.available && !tool.configuredEnabled), name + ' must be safely available and disabled by default');
  const enabled = await policy(['read','write','bash'].map(name => ({id:'native:' + name, enabled:true})));
  assert(enabled.tools.filter(tool => tool.effectiveEnabled).length === 3);
  report.management = {declaredTools:enabled.tools.length, enabled:enabled.tools.filter(tool => tool.effectiveEnabled).map(tool => tool.id), publicCatalogRevision:enabled.catalogRevision, bridgeCatalogRevision:raw.catalogRevision, generationPresent:!!enabled.generation, targetPresent:!!enabled.targetId};
  const mutation = changes => ({expectedVersion:enabled.version, targetId:enabled.targetId, generation:enabled.generation, catalogRevision:enabled.catalogRevision, changes});
  await assert.rejects(runtime.setNativeTools(mutation([{id:'native:fixture_unknown', enabled:true}])), {code:'NATIVE_TOOL_UNKNOWN'});
  await assert.rejects(runtime.setNativeTools({...mutation([{id:'native:read', enabled:false}]), expectedVersion:current.version}), {code:'NATIVE_TOOLS_VERSION_CONFLICT'});
  pass('real catalog, default deny, persisted enable, unknown rejection and CAS run through management');
  const observedRuntime = {...runtime, run(request) {
    assert(request.nativeAccess && typeof request.nativeAccess.authorize === 'function', 'Book must provide its actual Core gate');
    const original = request.nativeAccess.authorize;
    return runtime.run({...request, nativeAccess:{...request.nativeAccess, authorize:async (spec, options) => {
      const started = performance.now();
      const decision = await original(spec, options);
      phases.push({characterId:request.character.id, stage:spec.stage, tool:spec.toolId, allowed:decision.allowed, elapsedMs:Math.round((performance.now() - started) * 100) / 100, ...(decision.allowed ? {remainingLeaseMs:decision.expiresAt - Date.now()} : {}), ...(decision.reason ? {reason:decision.reason} : {})});
      return decision;
    }}});
  }};
  book = createBookService({dataDir:bookData, runtime:observedRuntime});
  book.setSettings({toneEnabled:false, background:{enabled:false}, developerMode:true});
  assert(book.getPermissions().tools.find(tool => tool.id === 'native:write')?.available);
  const machine = newCase('machine', [
    ['write', {file_path:'proof.txt', content:'native-client-proof\n'}],
    ['read', {file_path:'proof.txt'}],
    ['bash', {description:'Verify the isolated role workspace', command:'sleep 2; printf shell-proof >> proof.txt; cat proof.txt', timeoutMs:10000}]
  ]);
  await runCase(machine);
  const proof = await readFile(path.join(machine.workspace, 'proof.txt'));
  assert.equal(proof.toString(), 'native-client-proof\nshell-proof');
  assert(JSON.stringify(machine.receipts).includes('native-client-proof'));
  for (const name of ['write','read','bash']) for (const stage of ['before','after']) assert(ownPhases(machine).some(event => event.tool === 'native:' + name && event.stage === stage && event.allowed));
  assert(ownPhases(machine).some(event => event.tool === 'native:bash' && event.stage === 'recheck' && event.allowed));
  const admission = wire.find(value => value.nativeTools?.allow?.includes('write'));
  assert.equal(admission?.nativeTools.protocol, 'SUNA_NATIVE_AUTH_V1');
  assert.equal(admission.nativeTools.catalogRevision, raw.catalogRevision);
  assert.notEqual(admission.nativeTools.catalogRevision, enabled.catalogRevision);
  pass('real Book write/read/bash, Core before/recheck/after and raw Bridge revision produce persisted desktop send', {proofBytes:proof.length, proofSha256:hash(proof)});

  const unknown = newCase('unknown', [['fixture_unknown', {file_path:'forbidden.txt', content:'must not exist'}]]);
  await runCase(unknown); assert.equal(ownPhases(unknown).length, 0); assert.equal(await exists(path.join(unknown.workspace, 'forbidden.txt')), false);
  pass('an unknown model tool cannot execute and Client send remains available');

  await policy([{id:'native:write', enabled:false}]);
  const disabled = newCase('disabled', [['write', {file_path:'forbidden.txt', content:'must not exist'}]]);
  await runCase(disabled); assert(disabled.schemas.every(names => !names.includes('write'))); assert.equal(ownPhases(disabled).length, 0); assert.equal(await exists(path.join(disabled.workspace, 'forbidden.txt')), false);
  pass('globally disabled native tool is absent from real model schema and cannot execute');
  await policy([{id:'native:write', enabled:true}]);

  const denied = newCase('permission_denied', [['write', {file_path:'forbidden.txt', content:'must not exist'}]]);
  permission(denied, 'write', 'deny'); await runCase(denied);
  assert(denied.schemas.some(names => names.includes('write'))); assert(ownPhases(denied).some(event => event.stage === 'before' && event.allowed === false && event.reason === 'NATIVE_PERMISSION_DENIED'));
  assert.equal(await exists(path.join(denied.workspace, 'forbidden.txt')), false);
  pass('actual role/conversation permission denial blocks backend execution while Client send persists');

  for (const mode of ['permission_revoke', 'policy_revoke']) {
    const item = newCase(mode, [['bash', {description:'Exercise confined command revocation', command:longCommand, timeoutMs:60000}]]);
    const pending = runCase(item); await commandStarted(item);
    await waitFor(() => ownPhases(item).some(event => event.stage === 'recheck' && event.allowed), 'command heartbeat did not pass the Core gate');
    const at = Date.now();
    if (mode === 'permission_revoke') permission(item, 'bash', 'deny'); else await policy([{id:'native:bash', enabled:false}]);
    await pending; await commandDead(item);
    assert(Date.now() - at < 12000, 'revocation waited for the long command');
    pass(mode + ' kills owned parent and child, prevents future writes and preserves Client send', {settledMs:Date.now() - at});
    if (mode === 'policy_revoke') await policy([{id:'native:bash', enabled:true}]);
  }

  const closing = newCase('closing', [['bash', {description:'Exercise app shutdown', command:longCommand, timeoutMs:60000}]]);
  const pendingClose = book.sendMessage({conversationId:closing.conversationId, text:closing.marker, requestId:'close'});
  await commandStarted(closing);
  await book.close(); await pendingClose; await commandDead(closing);
  assert.throws(() => book.sendMessage({conversationId:closing.conversationId, text:'closed'}));
  await runtime.close(); assert(dshPid > 1); await waitFor(() => dead(dshPid), 'isolated DSH process survived close', 10000);
  await assert.rejects(runtime.start());
  const requestCount = [...cases.values()].reduce((sum, item) => sum + item.requests, 0);
  await delay(1100);
  assert.equal([...cases.values()].reduce((sum, item) => sum + item.requests, 0), requestCount);
  await commandDead(closing);
  for (const item of cases.values()) assert.deepEqual((await readdir(item.workspace).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))).filter(name => name.startsWith('.suna-native-')), []);
  pass('Book and runtime close terminate owned work, reject future runs, and remove run-private backends');
  report.passed = true;
} catch (error) {
  report.error = {code:code(error), message:String(error.message).replaceAll(temporary, '[temporary]').replaceAll(root, '[project]').replaceAll(os.homedir(), '[home]').replaceAll(connection?.token || 'unused-private-token', '[redacted]').slice(0, 2000)};
  process.exitCode = 1; console.error(report.error.code + ': ' + report.error.message);
} finally {
  try {await book?.close(); await runtime?.close();} catch (error) {report.cleanupError = code(error); report.passed = false; process.exitCode = 1;}
  globalThis.fetch = originalFetch;
  fixture.closeAllConnections(); if (fixture.listening) await new Promise(resolve => fixture.close(resolve));
  report.cases = [...cases.values()].map(item => ({name:item.name, requests:item.requests, receiptCount:item.receiptCount,
    modelNativeSchemas:[...new Set(item.schemas.flat().filter(name => ['read','write','bash'].includes(name)))],
    coreAuthorization:ownPhases(item).map(({characterId, ...safe}) => safe)}));
  report.modelRequests = report.cases.reduce((sum, item) => sum + item.requests, 0);
  report.maxCoreAuthorizationMs = Math.max(0, ...phases.map(event => event.elapsedMs));
  report.childProcessExited = dshPid ? dead(dshPid) : true;
  report.sourceHashesAfter = {};
  for (const filename of Object.keys(report.sourceHashes)) report.sourceHashesAfter[filename] = hash(await readFile(path.join(root, filename)));
  report.sourceUnchangedDuringRun = JSON.stringify(report.sourceHashesAfter) === JSON.stringify(report.sourceHashes);
  await rm(temporary, {recursive:true, force:true}); report.temporaryDataRemoved = true;
  await mkdir(path.dirname(reportPath), {recursive:true}); await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
}
