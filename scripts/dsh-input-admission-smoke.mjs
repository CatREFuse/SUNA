// Official DSH core against an isolated local protocol fixture, no real account.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { zstdDecompressSync } from 'node:zlib';
import { createBookService } from '../src/core/book-service.mjs';
import { createDshRuntime } from '../src/runtime/dsh-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root, '.qa'), { recursive: true });
const dataDir = await mkdtemp(path.join(root, '.qa/injection-'));
const bodies = [], requests = [], admissions = [];
let fail = false, cancelOnAdmission = false, service;
const fixture = http.createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks)); bodies.push(body);
  if (fail) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'isolated reply failure' } })); return; }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const base = { id: `fixture-${bodies.length}`, object: 'chat.completion.chunk', created: 1, model: 'injection-fixture' };
  const frame = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  const agentRequest = body.tools?.some(tool => tool.function?.name === 'no_reply');
  frame(agentRequest ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${bodies.length}`, type: 'function', function: { name: 'no_reply', arguments: '{"reason":"isolated protocol fixture"}' } }] } : { role: 'assistant', content: '隔离验收' });
  frame({}, agentRequest ? 'tool_calls' : 'stop'); res.end('data: [DONE]\n\n');
});
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const runtime = createDshRuntime({ projectRoot: root, dataDir: path.join(dataDir, 'runtime'), runtimeDir: path.resolve(process.argv[2] || path.join(root, 'runtime/dsh')), pluginDir: path.join(root, 'plugins/suna-dsh') });
try {
  await runtime.setModelConfig({ provider: 'injection-fixture', model: 'injection-fixture', baseURL: `http://127.0.0.1:${fixture.address().port}/v1`, api: 'openai-completions', apiKey: 'isolated-fixture-key' });
  service = createBookService({ dataDir: path.join(dataDir, 'book'), runtime: { run: request => {
    requests.push(request);
    return runtime.run({ ...request, onEvent: event => {
      request.onEvent(event);
      if (event.type === 'input-admitted') {
        admissions.push(event);
        if (cancelOnAdmission) service.cancelConversation(request.conversation.id);
      }
    } });
  } } });
  service.setSettings({ toneEnabled: false, background: { diaryEnabled: false } });
  const person = service.snapshot().characters[0], personality = structuredClone(person.personality);
  personality.mutable.dialogue = 'seed=@{utils.roll}; {{utils.roll}}'; service.updateCharacter(person.id, { personality });
  service.savePromptDraft({ scope: 'runtime', name: 'system', content: '稳定注入验收 {{persona_mutable}} {{message_context}}' });
  service.publishPrompt({ scope: 'runtime', name: 'system' });
  const send = () => service.sendMessage({ conversationId: 'welcome', text: '隔离协议验收' });
  assert.equal((await send()).runs[0].status, 'silent');
  assert.equal((await send()).runs[0].status, 'silent');
  assert.equal(admissions.length, 2); assert.notEqual(admissions[0].messageId, admissions[1].messageId);
  assert.equal(requests[0].prompt, requests[1].prompt);
  assert.match(requests[0].inputPrompt, /<state_updated>/); assert.doesNotMatch(requests[1].inputPrompt, /<state_updated>|<work_memory_updated>/);
  const containsMarker = message => JSON.stringify(message.content).includes('稳定注入验收');
  const agentBodies = bodies.filter(body => body.tools?.some(tool => tool.function?.name === 'no_reply'));
  assert.equal(agentBodies.length, 2);
  assert.equal(agentBodies[1].messages.filter(containsMarker).length, 1);
  for (const request of requests) {
    const values = JSON.parse(request.inputPrompt.match(/<runtime_variables>(.*?)<\/runtime_variables>/s)[1]);
    for (const name of ['utils.roll.1', 'utils.roll.2']) assert.ok(Number.isInteger(values[name]) && values[name] >= 1 && values[name] <= 100);
  }
  service.updateCharacterState(person.id, { environment: '回复失败前的新状态' }); fail = true;
  assert.equal((await send()).runs[0].status, 'failed'); assert.equal(admissions.length, 3);
  fail = false; assert.equal((await send()).runs[0].status, 'silent'); assert.doesNotMatch(requests.at(-1).inputPrompt, /<state_updated>/);
  service.updateCharacterState(person.id, { environment: '取消前的新状态' }); cancelOnAdmission = true;
  assert.equal((await send()).runs[0].status, 'cancelled'); cancelOnAdmission = false;
  assert.equal((await send()).runs[0].status, 'silent'); assert.doesNotMatch(requests.at(-1).inputPrompt, /<state_updated>/);
  await service.close(); await runtime.close();
  const directory = path.join(dataDir, 'runtime/dsh-home/sessions'); let persisted = '';
  for (const workspace of await readdir(directory)) for (const session of await readdir(path.join(directory, workspace))) {
    const file = path.join(directory, workspace, session, 'session.v4.jsonl.zstd');
    let bytes; try { bytes = await readFile(file); } catch { continue; }
    let offset = 0;
    while (offset < bytes.length) { const decoded = zstdDecompressSync(bytes.subarray(offset), { info: true }); offset += decoded.engine.bytesWritten; persisted += decoded.buffer.toString(); }
  }
  for (const event of admissions) assert.ok(persisted.includes(event.messageId));
  const report = { isolatedFixture: true, realAccountMessagesSent: 0, stableSystemAcrossTurns: true, repeatedSystemCopiesInSecondWireRequest: 1, acceptedInputs: admissions.length, admissionIdsFoundInDurableSession: true, admittedReplyFailureAndCancellationPreserveBaseline: true };
  await writeFile(path.join(root, 'artifacts/dsh-input-admission-smoke.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally { await service?.close(); await runtime.close(); fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve)); }
