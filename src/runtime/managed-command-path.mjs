import path from 'node:path';
import {readFile, readdir, realpath, stat} from 'node:fs/promises';
import {findCodexImageExecutable} from '../client/codex-cli-image-backend.mjs';

// macOS GUI processes often start with only /usr/bin:/bin:/usr/sbin:/sbin.
// Extend that path without evaluating startup scripts or importing their environment.
export async function managedCommandPath(inherited, {platform=process.platform, home=process.env.HOME, systemPaths='/etc/paths', pathFragments='/etc/paths.d', findCodex=findCodexImageExecutable}={}) {
  if (platform !== 'darwin') return inherited;
  const entries = new Set(inherited.split(':').filter(dir => path.isAbsolute(dir)));
  async function append(directory) {
    if (!path.isAbsolute(directory) || directory.includes(':') || /[\x00-\x1f\x7f]/u.test(directory) || entries.has(directory)) return;
    try {
      const canonical = await realpath(directory);
      for (let current = canonical; current !== '/'; current = path.dirname(current)) {
        const info = await stat(current);
        if (!info.isDirectory() || (info.uid !== 0 && info.uid !== process.getuid()) || (info.mode & 0o002)) return;
      }
      entries.add(canonical);
    } catch { /* Optional or removed installation. */ }
  }

  const fragments = await readdir(pathFragments).catch(() => []);
  for (const file of [systemPaths, ...fragments.sort().map(name => path.join(pathFragments, name))]) {
    const contents = await readFile(file, 'utf8').catch(() => '');
    for (const directory of contents.split(/\r?\n/)) await append(directory);
  }
  if (home && path.isAbsolute(home)) await append(path.join(home, '.local/bin'));

  // Preserve the executable name if a package manager installed it as a symlink.
  // The shared locator returns its canonical target, whose basename may differ.
  const searchPath = [...entries].join(':');
  try {
    const executable = await findCodex({environment:{PATH:searchPath}, preserveCommandPath:true});
    await append(path.dirname(executable));
  } catch (error) {
    if (error.code !== 'IMAGE_CLI_UNAVAILABLE') throw error;
  }
  return [...entries].join(':');
}
