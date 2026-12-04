import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

test('plugin theme accepts semantic colors only from the current parent and token', async () => {
  const source = await fs.readFile(new URL('../src/plugins/ui-sdk.js', import.meta.url), 'utf8');
  let receive;
  const colors = new Map(), parent = {postMessage() {}};
  vm.runInNewContext(source, {window: {}, parent, location: {hash: '#fixture'}, setTimeout, clearTimeout,
    addEventListener: (_name, listener) => { receive = listener; },
    document: {createElement: () => ({}), head: {append() {}},
      documentElement: {style: {setProperty: (key, value) => colors.set(key, value)}}}});
  const data = {protocol: 'suna-ui-v1', token: 'fixture',
    theme: {accent: '#1680f3', 'on-accent': '#000000', focus: '#1884fc', text: '#1c1c1c',
      arbitrary: 'url(https://invalid.example)'}};
  receive({source: {}, data});
  receive({source: parent, data: {...data, token: 'old-token'}});
  assert.equal(colors.size, 0);
  receive({source: parent, data});
  assert.deepEqual([...colors], [['--accent', '#1680f3'], ['--on-accent', '#000000'], ['--focus', '#1884fc'], ['--text', '#1c1c1c']]);
});
