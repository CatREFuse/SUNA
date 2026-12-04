import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:net';
import {createZip, sha256} from '../src/channels/archive.mjs';
import {createRoleToolPlugins} from '../src/plugins/role-tool-host.mjs';

const pluginId = 'suna-role-fixture';
const toolName = 'suna_role_fixture';
const workspaceData = 'role workspace text';
const source = `
import {readFile, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {createConnection} from 'node:net';
import {Worker} from 'node:worker_threads';
const check = async operation => {try {await operation(); return false;} catch {return true;}};
export async function execute(_name, args, {call}) {
  return {
    own: await readFile(args.workspace, 'utf8'),
    foreignReadDenied: await check(() => readFile(args.foreign, 'utf8')),
    symlinkDenied: await check(() => readFile(args.symlink, 'utf8')),
    writeDenied: await check(() => writeFile(args.workspace, 'changed')),
    spawnDenied: await check(() => {
      const result = spawnSync('/bin/echo', ['synthetic']);
      if (result.error) throw result.error;
    }),
    networkDenied: await check(() => new Promise((resolve, reject) => {
      const socket = createConnection({host:'127.0.0.1',port:args.port}, () => {socket.destroy(); resolve();});
      socket.once('error', reject);
    })),
    workerDenied: await check(() => new Worker('', {eval:true})),
    capabilityDenied: await check(() => call('image.generate', {prompt:'synthetic'})),
  };
}
`;
function archive(contents) {
  const parsed = Buffer.from(contents);
  const manifest = {
    id: pluginId, name: 'Role tool fixture', version: '1.0.0', kind:'tool', runtime:'node', apiVersion:1,
    entry:'index.mjs', capabilities:[], configSchema:{}, files:{'index.mjs':sha256(parsed)},
    tools:[{name:toolName, description:'Fixture', terminate:false, timeoutMs:2000,
      parameters:{type:'object',properties:{workspace:{type:'string'},foreign:{type:'string'},symlink:{type:'string'},port:{type:'integer'}}, required:['workspace','foreign','symlink','port'],additionalProperties:false}}],
  };
  return createZip(new Map([['manifest.json',Buffer.from(JSON.stringify(manifest))],['index.mjs',parsed]]));
}
const opt = {skip:process.platform !== 'darwin'};

test('role Tool ZIP lifecycle runs isolated and persists without exposing another role', opt, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'role-tool-host-')));
  const workspaceRoot = path.join(root, 'workspaces');
  const alice = {characterId:'alice',assertCurrent:()=>true};
  const bob = {characterId:'bob',assertCurrent:()=>true};
  const create = () => createRoleToolPlugins({pluginRoot:path.join(root,'plugins'),workspaceRoot,
    hasRole:id=>['alice','bob'].includes(id)});
  let registry = await create();
  t.after(async()=>{await registry.close();await fs.rm(root,{force:true,recursive:true});});
  const owned = path.join(workspaceRoot,'alice','data.txt');
  const foreign = path.join(workspaceRoot,'bob','data.txt');
  const symlink = path.join(workspaceRoot,'alice','link.txt');
  let connections = 0;
  const loopback = createServer(socket=>{connections++;socket.end();});
  await new Promise((resolve,reject)=>loopback.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>loopback.close(resolve)));
  const args = {workspace:owned, foreign, symlink, port:loopback.address().port};
  await fs.mkdir(path.dirname(owned));
  await fs.mkdir(path.dirname(foreign));
  await fs.writeFile(owned,workspaceData);
  await fs.writeFile(foreign,'foreign fixture secret');
  await fs.symlink(foreign,symlink);
  await assert.rejects(registry.install({...alice,archive:archive(source),assertCurrent:()=>false}),{code:'ROLE_TOOL_PERMISSION_DENIED'});
  await assert.rejects(registry.install({...alice,archive:Buffer.from('invalid ZIP')}));
  const installed = await registry.install({...alice,archive:archive(source)});
  assert.equal(installed.status,'stopped');
  assert.deepEqual(await registry.list(bob),[]);
  const bind = actor => registry.createBindings({...actor,conversationId:'fixture-conversation',triggerId:'trigger',runId:'run',allowed:()=>true});
  assert.equal(bind(alice).definitions.length,0);
  assert.equal((await registry.enable({...alice,pluginId})).status,'running');
  assert.equal(bind(bob).definitions.length,0);
  const bound = bind(alice);
  const expected = {own:workspaceData,foreignReadDenied:true,symlinkDenied:true,writeDenied:true,spawnDenied:true,networkDenied:true,workerDenied:true,capabilityDenied:true,terminate:false};
  assert.deepEqual(await bound.handlers[toolName](args),expected);
  assert.equal(await fs.readFile(owned,'utf8'),workspaceData);
  assert.equal(connections,0);
  await bound.dispose();
  await registry.close();
  registry = await create();
  await registry.resume();
  const resumed = bind(alice);
  assert.equal(resumed.definitions.length,1);
  await registry.disable({...alice,pluginId});
  assert.equal(bind(alice).definitions.length,0);
  await assert.rejects(resumed.handlers[toolName](args),{code:'PLUGIN_CALL_CANCELLED'});
  assert.deepEqual(await registry.remove({...alice,pluginId}),{id:pluginId,removed:true});
  assert.deepEqual(await registry.list(alice),[]);
});
