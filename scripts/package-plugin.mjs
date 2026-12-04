import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createZip, readZip, sha256, validateManifest} from '../src/channels/archive.mjs';
import {validateTtufPackage} from '../src/plugins/ttuf-package.mjs';

const maxBytes = 8 * 1024 * 1024;
function safeName(name) {
  if (typeof name !== 'string' || name.length > 240 || !/^[a-zA-Z0-9._/-]+$/.test(name) ||
      name.startsWith('/') || name.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('PLUGIN_ARCHIVE_UNSAFE_PATH');
  }
  return name;
}

// Follow neither file nor directory symlinks, including links within the source.
async function sourceFile(root, name) {
  let file = root;
  const segments = safeName(name).split('/');
  for (const [index, segment] of segments.entries()) {
    file = path.join(file, segment);
    const info = await fs.lstat(file);
    if (info.isSymbolicLink() || (index < segments.length - 1 ? !info.isDirectory() : !info.isFile())) {
      throw new Error('PLUGIN_SOURCE_NOT_REGULAR');
    }
    if (index === segments.length - 1 && info.size > maxBytes) throw new Error('PLUGIN_ARCHIVE_SIZE');
  }
  return fs.readFile(file);
}

/** Package a self-contained source directory; never import or execute plugin code. */
export async function packagePlugin(sourceDirectory, outputDirectory) {
  if (!sourceDirectory || !outputDirectory) throw new Error('Usage: node scripts/package-plugin.mjs <source-directory> <output-directory>');
  const root = await fs.realpath(path.resolve(sourceDirectory));
  const manifest = JSON.parse(await sourceFile(root, 'manifest.json'));
  if (!manifest || !['channel', 'ttuf'].includes(manifest.kind)) throw new Error('PLUGIN_MANIFEST_INVALID');
  if (manifest.files !== undefined && (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files))) {
    throw new Error('PLUGIN_FILES_INVALID');
  }
  const names = new Set([manifest.entry, ...Object.keys(manifest.files ?? {})]);
  if(manifest.petScene?.model==='scene.glb')names.add('scene.glb');
  if (manifest.ui !== undefined) names.add(manifest.ui?.entry);
  if (names.size > 63) throw new Error('PLUGIN_ARCHIVE_DIRECTORY');
  const caseNames = new Set(['manifest.json']);
  // Validate every path before reading any declared payload.
  for (const name of names) {
    safeName(name);
    if (caseNames.has(name.toLowerCase())) throw new Error('PLUGIN_ARCHIVE_UNSUPPORTED_ENTRY');
    caseNames.add(name.toLowerCase());
  }
  const files = new Map();
  let total = 0;
  for (const name of [...names].sort()) {
    const bytes = await sourceFile(root, name);
    total += bytes.length;
    if (total > maxBytes) throw new Error('PLUGIN_ARCHIVE_SIZE');
    files.set(name, bytes);
  }
  manifest.files = Object.fromEntries([...files].map(([name, bytes]) => [name, sha256(bytes)]));
  files.set('manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  const validate = manifest.kind === 'channel' ? validateManifest : validateTtufPackage;
  validate(manifest, files);
  const bytes = createZip(files);
  validate(manifest, readZip(bytes));

  const output = path.resolve(outputDirectory);
  await fs.mkdir(output, {recursive: true});
  const destination = path.join(output, `${manifest.id}-${manifest.version}.zip`);
  async function identicalExisting() {
    try {
      const info = await fs.lstat(destination);
      if (!info.isFile() || !(await fs.readFile(destination)).equals(bytes)) {
        throw new Error(`PACKAGE_VERSION_CONFLICT: ${path.basename(destination)} already exists with different bytes; bump the plugin version`);
      }
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  if (!await identicalExisting()) {
    // Publish complete bytes with an exclusive hard link. Concurrent readers
    // never see a half-written archive; an existing version is never replaced.
    const staging = await fs.mkdtemp(path.join(output, '.plugin-package-'));
    try {
      const staged = path.join(staging, 'archive.zip');
      await fs.writeFile(staged, bytes, {flag: 'wx'});
      try { await fs.link(staged, destination); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!await identicalExisting()) throw new Error('PACKAGE_PUBLICATION_RACE');
      }
    } finally { await fs.rm(staging, {recursive: true, force: true}); }
  }
  return {id: manifest.id, version: manifest.version, kind: manifest.kind, path: destination, bytes: bytes.length, sha256: sha256(bytes)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await packagePlugin(process.argv[2], process.argv[3]), null, 2));
}
