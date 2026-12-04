// Run with an isolated official runtime directory and a local scripted model.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

const temporary = await mkdtemp(path.join(os.tmpdir(), 'suna-progress-final-'));
const requests = [], sends = [], events = [];
let searches = 0, runtime;
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  const main = Boolean(body.tools?.length);
  if (main) requests.push(body);
  const step = requests.length;
  const frame = (delta, reason = null) => res.write('data: ' + JSON.stringify({
    id: 'isolated-' + step, object: 'chat.completion.chunk', model: 'local-fixture', created: 1,
    choices: [{index: 0, delta, finish_reason: reason}],
  }) + '\n\n');
  res.writeHead(200, {'content-type': 'text/event-stream'});
  const isRepair = main && body.messages.some(message => JSON.stringify(message).includes('最新已接纳的主用户消息尚未获得回复'));
  if (main && (step === 1 || step === 2 || isRepair)) {
    const search = step === 2;
    const args = search ? {query: 'fixture query'} :
      {text: step === 1 ? 'Research in progress' : 'The fixture price is 42.', terminate: isRepair};
    frame({role: 'assistant', tool_calls: [{index: 0, id: 'call-' + step, type: 'function',
      function: {name: search ? 'suna_webserach' : 'send_message', arguments: JSON.stringify(args)}}]});
    frame({}, 'tool_calls');
  } else {
    frame({role: 'assistant', content: main ? ' ' : 'auxiliary'});
    frame({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});
try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const projectRoot = path.join(temporary, 'project');
  await mkdir(projectRoot);
  runtime = createDshRuntime({projectRoot, dataDir: path.join(temporary, 'runtime'),
    runtimeDir: path.resolve(process.argv[2]), pluginDir: path.resolve('plugins/suna-dsh')});
  await runtime.setModelConfig({provider: 'fixture', model: 'local-fixture', api: 'openai-completions',
    baseURL: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'local-fixture'});
  const health = await runtime.start();
  const result = await runtime.run({runId: 'core-progress-final', contextId: 'isolated-research',
    input: 'Research the fixture price and send the result.', signal: AbortSignal.timeout(45000),
    tools: {
      send_message: async args => {
        sends.push(args);
        return {status: 'accepted', task_id: 'send-' + sends.length, terminate: args.terminate};
      },
      suna_webserach: async () => {
        searches++;
        return {results: [{content: 'ISOLATED_RESEARCH_RECEIPT: price=42'}]};
      },
    },
    onEvent: event => events.push(event.type),
  });
  assert.deepEqual(sends.map(args => args.terminate), [false, true]);
  assert.equal(sends[1].text, 'The fixture price is 42.');
  assert.equal(searches, 1);
  assert.equal(requests.length, 4);
  assert.ok(JSON.stringify(requests[3].messages).includes('ISOLATED_RESEARCH_RECEIPT'));
  assert.equal(events.filter(type => type === 'reply-generation').length, 1);
  assert.equal(result.status, 'completed');
  console.log(JSON.stringify({status: result.status, runtime: health.version, bridge: health.pluginVersion,
    modelRequests: requests.length, searches, sends: sends.map(args => args.terminate), repairCount: 1}));
} finally {
  await runtime?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(temporary, {recursive: true, force: true});
}
