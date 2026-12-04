import fs from 'node:fs/promises';
import path from 'node:path';
import {ToolPluginHost} from './tool-host.mjs';
import {createRoleToolWorker} from './role-tool-worker.mjs';

const roleId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u;
const fail = code => Object.assign(new Error(code), {code});
const allowedRole = (id, hasRole) => typeof id === 'string' && roleId.test(id) && hasRole(id);
const report = ({id, name, version, configVersion, enabled, status, tools}) => ({
  id, name, version, configVersion, enabled, status,
  tools: tools.map(({name: toolName, description, parameters}) => ({name: toolName, description, parameters})),
});

export async function createRoleToolPlugins({pluginRoot, workspaceRoot, hasRole, log, changed}) {
  const [root, workspaces] = await Promise.all([pluginRoot, workspaceRoot].map(async directory => {
    await fs.mkdir(directory, {recursive: true, mode: 0o700});
    return fs.realpath(directory);
  }));
  const hosts = new Map();
  const loading = new Map();
  let closing = false;
  let closeTask;

  function authorize(input) {
    if (closing || !allowedRole(input.characterId, hasRole) || typeof input.assertCurrent !== 'function' ||
        input.signal?.aborted || input.assertCurrent() === false) throw fail('ROLE_TOOL_PERMISSION_DENIED');
  }

  async function ensureDirectory(parent, id) {
    const directory = path.join(parent, id);
    await fs.mkdir(directory, {recursive: true, mode: 0o700});
    if (await fs.realpath(directory) !== directory || !(await fs.lstat(directory)).isDirectory()) {
      throw fail('ROLE_TOOL_DIRECTORY_INVALID');
    }
    return directory;
  }

  function load(id) {
    if (hosts.has(id)) return Promise.resolve(hosts.get(id));
    if (loading.has(id)) return loading.get(id);
    const pending = (async () => {
      if (closing || !allowedRole(id, hasRole)) throw fail('ROLE_TOOL_PERMISSION_DENIED');
      const [pluginDir, workspace] = await Promise.all([ensureDirectory(root, id), ensureDirectory(workspaces, id)]);
      const forkProcess = await createRoleToolWorker(workspace);
      const host = new ToolPluginHost({pluginRoot: pluginDir, forkProcess, log, changed});
      try {
        await host.init();
        if (closing) throw fail('PLUGIN_HOST_CLOSED');
        hosts.set(id, host);
        return host;
      } catch (error) {
        await host.close();
        throw error;
      }
    })();
    loading.set(id, pending);
    void pending.finally(() => loading.delete(id)).catch(() => {});
    return pending;
  }

  async function runMutation(input, operation) {
    authorize(input);
    const host = await load(input.characterId);
    const assertCurrent = () => authorize(input);
    assertCurrent();
    return report(await operation(host, assertCurrent));
  }

  return {
    async resume() {
      const entries = await fs.readdir(root, {withFileTypes: true});
      for (const entry of entries) {
        if (closing) return;
        if (!entry.isDirectory() || !allowedRole(entry.name, hasRole)) continue;
        try {await (await load(entry.name)).resume();}
        catch (error) {log?.('role-tools.resume.failed', {characterId: entry.name, code: error.code ?? 'ROLE_TOOL_SANDBOX_UNAVAILABLE'});}
      }
    },
    async install(input) {
      authorize(input);
      if (!Buffer.isBuffer(input.archive) || input.archive.length > 8 * 1024 * 1024) throw fail('PLUGIN_ARCHIVE_SIZE');
      const archive = Buffer.from(input.archive);
      return runMutation(input, (host, assertCurrent) => host.importArchive(archive, {assertCurrent}));
    },
    async list(input) {
      authorize(input);
      const host = await load(input.characterId);
      authorize(input);
      return host.listPlugins().map(report);
    },
    enable(input) {
      return runMutation(input, async (host, assertCurrent) => {
        if (input.config !== undefined) await host.configure(input.pluginId, input.config, input.expectedVersion, assertCurrent);
        return host.start(input.pluginId, {signal: input.signal, assertCurrent});
      });
    },
    disable(input) {
      return runMutation(input, (host, assertCurrent) => host.stop(input.pluginId, assertCurrent));
    },
    async remove(input) {
      authorize(input);
      const host = await load(input.characterId);
      authorize(input);
      return host.remove(input.pluginId, () => authorize(input));
    },
    createBindings(input) {
      return !closing && allowedRole(input.characterId, hasRole) ? hosts.get(input.characterId)?.createBindings(input) : undefined;
    },
    close() {
      if (closeTask) return closeTask;
      closing = true;
      closeTask = (async () => {
        await Promise.allSettled(loading.values());
        await Promise.allSettled([...hosts.values()].map(host => host.close()));
        hosts.clear();
      })();
      return closeTask;
    },
  };
}
