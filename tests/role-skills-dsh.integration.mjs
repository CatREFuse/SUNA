import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createBookServer } from '../src/server.mjs';
import { createDshRuntime } from '../src/runtime/dsh-runtime.mjs';

const runtimeDir = path.resolve(process.argv[2]);
const reportFile = path.resolve(process.argv[3]);
const root = process.cwd();
const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'suna-role-skills-')));
const dataDir = path.join(temp, 'client');
const runtimeData = path.join(dataDir, 'runtime');
const skills = path.join(runtimeData, 'dsh-home', 'skills');
const result = { passed: false, checks: [], wires: [], model: 'local fixture only' };
const secretBody = 'FIXTURE_ENABLED_SKILL_BODY';
const otherBody = 'FIXTURE_DISABLED_SKILL_BODY';
const bundledSkills = ['suna-hook-message', 'suna-local-development'];
const fixtureErrors = [];
let mode, step, runtime, app;
const check = name => { result.checks.push(name); console.log('PASS ' + name); };

const model = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const skill = body.tools?.find(tool => tool.function.name === 'skill')?.function;
    const main = body.tools?.some(tool => tool.function.name === 'send_message');
    let operation;
    if (main) {
      step++;
      result.wires.push({ mode, step, hasSkill: !!skill });
      if (mode === 'ttuf') {
        assert.equal(skill, undefined);
      } else {
        assert.deepEqual([...skill.parameters.properties.name.enum].sort(),
          mode === 'enabled' ? ['fixture-skill', ...bundledSkills] : bundledSkills);
      }
      assert(body.tools.some(tool => tool.function.name === 'suna_self'));
      assert(!body.tools.some(tool => tool.function.name.startsWith('mcp__')));
      const wire = JSON.stringify(body.messages);
      assert(!wire.includes(otherBody));
      if (mode === 'enabled') {
        assert.match(skill.description, /Synthetic routing description/);
        if (step === 1) operation = ['skill', { name: 'other-skill' }];
        if (step === 2) operation = ['skill', { name: 'fixture-skill' }];
        if (step === 3) {
          assert(wire.includes(secretBody));
          assert(!wire.includes(skills));
        }
      }
      if (mode === 'other-role') {
        if (step === 1) operation = ['skill', { name: 'suna-local-development' }];
        if (step === 2) {
          const result = body.messages.findLast(message => message.role === 'tool');
          assert.match(JSON.stringify(result.content), /--skip-git-repo-check/);
          assert.match(JSON.stringify(result.content), /codex review --uncommitted/);
          assert.match(JSON.stringify(result.content), /run_codex/);
        }
      }
      operation ??= ['send_message', { content: 'Synthetic role skill result', terminate: true }];
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'role-skills-fixture', object: 'chat.completion.chunk', created: 1, model: 'role-skills',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    if (operation) {
      const [name, args] = operation;
      frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'fixture-' + mode + '-' + step, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
      frame({}, 'tool_calls');
    } else {
      frame({ role: 'assistant', content: 'auxiliary fixture' });
      frame({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  } catch (error) {
    fixtureErrors.push(String(error.message));
    res.writeHead(500);
    res.end('{}');
  }
});

try {
  await new Promise((resolve, reject) => { model.once('error', reject); model.listen(0, '127.0.0.1', resolve); });
  await mkdir(skills, { recursive: true });
  const createSkill = (filename, name, description, content, extra = '') => writeFile(
    path.join(skills, filename), `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${content}\n`,
  );
  await createSkill('fixture.md', 'fixture-skill', 'Synthetic routing description', secretBody);
  await createSkill('other.md', 'other-skill', 'Other legitimate skill', otherBody);
  await createSkill('shadow.md', 'suna-hook-message', 'Local shadow', 'Never substitute packaged instructions');
  await createSkill('intrinsic.md', 'role-social', 'Intrinsic implementation', 'Never list this');
  await writeFile(path.join(temp, 'outside.md'), '---\nname: escaped-skill\ndescription: Outside skill\n---\nPRIVATE');
  await symlink(path.join(temp, 'outside.md'), path.join(skills, 'escape.md'));
  await mkdir(path.join(skills, 'nested-escape'));
  await symlink(path.join(temp, 'outside.md'), path.join(skills, 'nested-escape', 'SKILL.md'));
  runtime = createDshRuntime({ projectRoot: root, dataDir: runtimeData, runtimeDir });
  assert.deepEqual(await runtime.getRoleSkillCatalog(), { status: 'unavailable', items: [] });
  await runtime.setModelConfig({
    provider: 'role-skills', model: 'role-skills', baseURL: `http://127.0.0.1:${model.address().port}/v1`,
    api: 'openai-completions', apiKey: 'fixture-only',
  });
  const health = await runtime.start();
  result.runtimeVersion = health.version;
  assert(health.capabilities.includes('role-skills-v1'));
  const listen = () => createBookServer({ projectRoot: root, dataDir, runtime, port: 0 });
  app = await listen();
  app.book.setSettings({ toneEnabled: false, background: { enabled: false, diaryEnabled: false } });
  const role = app.book.createCharacter({ name: 'Synthetic second role' });
  const conv = app.book.createConversation({ kind: 'direct', channel: 'desktop', participantIds: [role.id] });
  const endpoint = (conversation = 'welcome', character = 'aiko') => '/api/conversations/' + conversation + '/role-skills/' + character;
  async function api(route, body, csrf = true) {
    const response = await fetch(app.url + route, body === undefined ? {} : {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...(csrf ? { 'x-sandbook-csrf': app.nativeHeaders['x-sandbook-csrf'] } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, dto: await response.json() };
  }
  const initial = await api(endpoint());
  assert.equal(initial.status, 200);
  assert.equal(initial.dto.status, 'ready');
  assert.equal(initial.dto.version, 0);
  assert.deepEqual(initial.dto.items.map(item => [item.kind, item.name, item.enabled]).sort(),
    [['skill', 'fixture-skill', false], ['skill', 'other-skill', false], ...bundledSkills.map(name => ['skill', name, true])]);
  assert(!JSON.stringify(initial.dto).includes(skills));
  assert(!JSON.stringify(initial.dto).includes(secretBody));
  check('actual managed filesystem discovery projects only safe metadata and excludes intrinsic and symlink');
  const builtin = initial.dto.items.find(item => item.name === 'suna-hook-message');
  assert.equal(builtin.builtin, true);
  const builtinEdit = await api(endpoint(), { id: builtin.id, enabled: false, expectedVersion: 0 });
  assert.equal(builtinEdit.status, 409);
  assert.equal(builtinEdit.dto.error?.code ?? builtinEdit.dto.code, 'ROLE_SKILL_READ_ONLY');
  const id = initial.dto.items[0].id;
  assert.equal((await api(endpoint('welcome', role.id))).status, 403);
  assert.equal((await api(endpoint(), { id, enabled: true, expectedVersion: 0 }, false)).status, 403);
  assert.equal((await api(endpoint(), { id: 'skill:' + '0'.repeat(64), enabled: true, expectedVersion: 0 })).status, 409);
  const enabled = await api(endpoint(), { id, enabled: true, expectedVersion: 0 });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.dto.items[0].enabled, true);
  assert.equal(enabled.dto.version, 1);
  assert.equal((await api(endpoint(), { id, enabled: false, expectedVersion: 0 })).dto.code, 'VERSION_CONFLICT');
  assert.equal((await api(endpoint(conv.id, role.id))).dto.items[0].enabled, false);
  check('HTTP enforces CSRF, actual membership, allowed catalog IDs, version conflict and role isolation');
  async function send(conversationId, label, expectedSteps) {
    mode = label;
    step = 0;
    const response = await app.book.sendMessage({ conversationId, text: 'Synthetic ' + label + ' turn' });
    assert.equal(fixtureErrors.length, 0, fixtureErrors.join('; '));
    assert.equal(response.runs[0].status, 'completed', JSON.stringify(response.runs[0]));
    assert.equal(step, expectedSteps);
  }
  await send('welcome', 'enabled', 3);
  await send(conv.id, 'other-role', 2);
  check('a fresh role can load the bundled Codex launch instructions without local role configuration');
  check('actual DSH schema and skill invocation follow the selected role and reject a forged disabled skill');
  const disabled = await api(endpoint(), { id, enabled: false, expectedVersion: 1 });
  assert.equal(disabled.dto.items[0].enabled, false);
  await send('welcome', 'disabled', 1);
  check('disable removes the selected local skill while keeping the bundled skill on the next run');
  await api(endpoint(), { id, enabled: true, expectedVersion: 2 });
  await app.close();
  app = undefined;
  runtime = createDshRuntime({ projectRoot: root, dataDir: runtimeData, runtimeDir });
  await runtime.start();
  app = await listen();
  assert.equal((await api(endpoint())).dto.items[0].enabled, true);
  assert.equal((await api(endpoint())).dto.version, 3);
  assert.equal((await api(endpoint(conv.id, role.id))).dto.items[0].enabled, false);
  check('preferences survive closing and reopening the isolated Client');
  mode = 'ttuf';
  step = 0;
  await app.book.sendPluginTTM({ pluginId: 'suna-fixture', characterId: 'aiko', conversationId: 'welcome',
    deliveryId: 'role-skills-ttuf', content: 'Synthetic restricted turn', mode: 'queue' });
  const waitUntil = Date.now() + 15000;
  while (step === 0 || app.book.snapshot().activity.length > 0) {
    assert(Date.now() < waitUntil, 'restricted turn did not settle');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(step, 1);
  assert.equal(fixtureErrors.length, 0, fixtureErrors.join('; '));
  check('TTUF retains intrinsic tools and omits enabled role skill registration');
  await rm(path.join(skills, 'fixture.md'));
  assert.deepEqual((await api(endpoint())).dto.items.map(item => item.name).sort(), ['other-skill', ...bundledSkills]);
  await send('welcome', 'removed', 1);
  check('a removed skill is absent from the catalog and subsequent DSH schemas');
  await rm(skills, { recursive: true, force: true });
  assert.deepEqual((await api(endpoint())).dto.items.map(item => item.name).sort(), bundledSkills);
  check('bundled skill remains visible when the local skill directory is unavailable');
  result.passed = true;
} catch (error) {
  result.error = String(error.stack ?? error);
  result.fixtureErrors = fixtureErrors;
  console.error(result.error);
  process.exitCode = 1;
} finally {
  await app?.close();
  await runtime?.close();
  model.closeAllConnections();
  if (model.listening) await new Promise(resolve => model.close(resolve));
  await rm(temp, { recursive: true, force: true });
  result.temporaryDataRemoved = true;
  await writeFile(reportFile, JSON.stringify(result, null, 2) + '\n');
}
