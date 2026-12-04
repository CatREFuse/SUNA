import {spawn} from 'node:child_process';
import {realpath} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const maxFrameBytes = 256 * 1024;
const failure = () => Object.assign(new Error('角色工具的隔离执行不可用'), {code: 'ROLE_TOOL_SANDBOX_UNAVAILABLE'});
const worker = fileURLToPath(new URL('./tool-worker.mjs', import.meta.url));
const hostExecutable = '/usr/bin/sandbox-exec';
const quote = value => JSON.stringify(value);
const leaf = value => '(literal ' + quote(value) + ')';
const tree = value => '(subpath ' + quote(value) + ')';
const inside = (root, target) => root === target || target.startsWith(root + path.sep);

function profile({node, entry, packageRoot, workspace}) {
  for (const item of [node, entry, packageRoot, workspace]) {
    if (!path.isAbsolute(item) || item === '/' || /[\x00-\x1f\x7f]/u.test(item)) throw failure();
  }
  if ([node, entry].some(item => inside(packageRoot, item) || inside(workspace, item)) ||
      inside(packageRoot, workspace) || inside(workspace, packageRoot)) throw failure();
  const parents = new Set(['/']);
  for (const item of [node, entry, packageRoot, workspace]) {
    let parent = path.dirname(item);
    while (parent !== '/') {parents.add(parent); parent = path.dirname(parent);}
  }
  const system = ['/System/Library', '/System/Volumes/Preboot/Cryptexes', '/usr/lib'];
  return [
    '(version 1)', '(deny default)', '(allow sysctl-read)',
    '(allow process-exec ' + leaf(node) + ')',
    '(allow file-read-metadata ' + [...parents].map(leaf).join(' ') + ')',
    '(allow file-read* ' + [node, entry, '/', '/dev/null', '/dev/urandom', '/dev/random'].map(leaf).join(' ') +
      ' ' + [packageRoot, workspace, ...system].map(tree).join(' ') + ')',
    '(allow file-write* (literal "/dev/null"))',
    '(deny file-link process-fork network*)',
  ].join('\n');
}

export async function createRoleToolWorker(workspace) {
  if (process.platform !== 'darwin' || process.versions.electron || process.release.name !== 'node') throw failure();
  const [node, entry, ownWorkspace] = await Promise.all([realpath(process.execPath), realpath(worker), realpath(workspace)]);
  return (_worker, _args, {cwd: packageRoot}) => {
    const policy = profile({node, entry, packageRoot, workspace: ownWorkspace});
    const child = spawn(hostExecutable, ['-p', policy, node, '--permission', '--no-addons',
      '--max-old-space-size=128', `--allow-fs-read=${entry}`, `--allow-fs-read=${packageRoot}/*`,
      `--allow-fs-read=${ownWorkspace}/*`, entry, '--role-isolated'], {
      cwd: packageRoot, env: {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TZ: 'UTC', HOME: '/var/empty', TMPDIR: '/var/empty'},
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    Object.defineProperty(child, 'connected', {
      get: () => child.exitCode === null && child.signalCode === null && !child.killed && child.stdin.writable,
    });
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => child.kill('SIGKILL'));
    child.send = (message, callback = () => {}) => {
      if (message.type === 'cancel') {
        child.kill('SIGKILL');
        callback();
        return false;
      }
      const bytes = Buffer.from(JSON.stringify(message) + '\n');
      if (bytes.length > maxFrameBytes || !child.connected) {
        queueMicrotask(() => callback(failure()));
        return false;
      }
      return child.stdin.write(bytes, callback);
    };
    let pending = Buffer.alloc(0);
    child.stdout.on('data', chunk => {
      let offset = 0;
      while (offset < chunk.length && !child.killed) {
        const newline = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, newline < 0 ? undefined : newline);
        if (pending.length + part.length > maxFrameBytes) {child.kill('SIGKILL'); return;}
        pending = Buffer.concat([pending, part]);
        if (newline < 0) return;
        let message;
        try {message = JSON.parse(pending.toString('utf8'));}
        catch {child.kill('SIGKILL'); return;}
        pending = Buffer.alloc(0);
        offset = newline + 1;
        child.emit('message', message);
      }
    });
    return child;
  };
}
