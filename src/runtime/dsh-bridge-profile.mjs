import {cp,mkdir,mkdtemp,lstat,realpath,readlink,rename,rm,symlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

const failure = code => Object.assign(new Error(code), {code});
const optional = filename => lstat(filename).catch(error => {if (error.code !== 'ENOENT') throw error;});
async function directory(filename) {
  await mkdir(filename, {recursive: true, mode: 0o700});
  const stat = await lstat(filename);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure('DSH_PLUGIN_PROFILE_INVALID');
}

/** Caller owns the official Profile file lock and has not started its CLI. Never copy through pnpm's package link. */
export async function prepareDshBridgeProjection({profileDirectory, source}) {
  const profileInfo = await lstat(profileDirectory);
  if (!profileInfo.isDirectory() || profileInfo.isSymbolicLink()) throw failure('DSH_PLUGIN_PROFILE_INVALID');
  const profile = await realpath(profileDirectory), copies = path.join(profile, '.suna-host-plugins');
  await directory(copies);
  const modules = path.join(profile, 'node_modules'); await directory(modules);
  const scope = path.join(modules, '@suna'); await directory(scope);
  const target = path.join(scope, 'dsh-bridge'), temporary = path.join(scope, '.dsh-bridge-' + randomUUID());
  const generation = await mkdtemp(path.join(copies, 'bridge-'));
  let retired, previousOwned, published = false, restoreFailed = false;
  try {
    await cp(source, generation, {recursive: true, dereference: false, verbatimSymlinks: true});
    await symlink(generation, temporary, process.platform === 'win32' ? 'junction' : 'dir');
    const current = await optional(target);
    if (current?.isSymbolicLink()) {
      const previous = path.resolve(scope, await readlink(target));
      if (path.dirname(previous) === copies && /^bridge-[A-Za-z0-9]+$/.test(path.basename(previous))) previousOwned = previous;
    } else if (current) {
      if (!current.isDirectory()) throw failure('DSH_PLUGIN_PROFILE_INVALID');
      retired = path.join(copies, 'retired-' + randomUUID());
      await rename(target, retired);
    }
    await rename(temporary, target); published = true;
    if (retired) await rm(retired, {recursive: true, force: true}).catch(() => {});
    if (previousOwned) {
      const stat = await optional(previousOwned);
      if (stat?.isDirectory() && !stat.isSymbolicLink()) await rm(previousOwned, {recursive: true, force: true}).catch(() => {});
    }
  } catch (error) {
    if (retired && !published) try { await rename(retired, target); }
    catch { restoreFailed = true; throw failure('DSH_PLUGIN_OPERATION_UNKNOWN'); }
    throw error;
  } finally {
    await rm(temporary, {force: true}).catch(() => {});
    if (!published && !restoreFailed) await rm(generation, {recursive: true, force: true}).catch(() => {});
  }
}
