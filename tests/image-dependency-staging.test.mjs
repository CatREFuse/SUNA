import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageImageDependencies } from '../scripts/stage-image-dependencies.mjs';
const sourceRoot = path.dirname(await realpath(fileURLToPath(new URL('../node_modules', import.meta.url))));
const node = path.join(sourceRoot, 'runtime/dsh/bin/node');
const temporary = async fn => {
  const root = await mkdtemp(path.join(tmpdir(), 'suna-image-stage-'));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
};
const expectCode = code => error => { assert.equal(error.code, code); return true; };
async function manifest(dir, data) { await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, 'package.json'), JSON.stringify(data)); }

test('real sharp dependency closure remains usable after moving without source paths', () => temporary(async root => {
  const stage = path.join(root, 'before');
  await mkdir(stage);
  await manifest(stage, { type: 'module', dependencies: { sharp: '0.35.5' } });
  const report = await stageImageDependencies({ projectRoot: sourceRoot, backendStage: stage });
  assert.equal(report.packages.sharp, '0.35.5');
  assert.equal(report.packages.vue, undefined);
  assert.ok(report.packages[`@img/sharp-${process.platform}-${process.arch}`]);
  if (process.platform === 'darwin') assert.ok(report.packages[`@img/sharp-libvips-${process.platform}-${process.arch}`]);
  assert.deepEqual(JSON.parse(await readFile(path.join(stage, 'image-dependencies.json'), 'utf8')), report);
  const moved = path.join(root, 'relocated');
  await rename(stage, moved);
  const smoke = `import sharp from 'sharp';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const require=createRequire(import.meta.url),root=process.cwd()+path.sep;
const report=JSON.parse(readFileSync('image-dependencies.json','utf8'));
for(const name of Object.keys(report.packages)) {
 let resolved;for(const suffix of ['/package.json','/package','']){try{resolved=require.resolve(name+suffix);break;}catch{}}
 assert.ok(resolved?.startsWith(root),name+' resolves outside relocated artifact');
}
const {data,info}=await sharp({create:{width:64,height:48,channels:4,background:{r:1,g:2,b:3,alpha:0.5}}}).resize(32,24).png().toBuffer({resolveWithObject:true});
assert.equal(info.width,32);assert.equal(info.height,24);assert.ok(data.length);
for(const loaded of Object.keys(require.cache)) assert.ok(loaded.startsWith(root),'external require: '+loaded);
console.log(JSON.stringify({sharp:sharp.versions.sharp,width:info.width,height:info.height}));`;
  await writeFile(path.join(moved, 'smoke.mjs'), smoke);
  const result = spawnSync(node, ['smoke.mjs'], { cwd: moved, encoding: 'utf8', env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' }, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { sharp: '0.35.5', width: 32, height: 24 });
  async function noSymlinks(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      assert.equal(entry.isSymbolicLink(), false, entry.name);
      if (entry.isDirectory()) await noSymlinks(path.join(dir, entry.name));
    }
  }
  await noSymlinks(path.join(moved, 'node_modules'));
  await assert.rejects(stageImageDependencies({ projectRoot: sourceRoot, backendStage: moved }), expectCode('IMAGE_DEPENDENCY_DESTINATION_CONFLICT'));
}));

test('missing runtime dependency fails rather than silently creating a partial closure', () => temporary(async root => {
  await manifest(root, { dependencies: { sharp: '0.35.5' } });
  const native = `@img/sharp-${process.platform}-${process.arch}`;
  await manifest(path.join(root, 'node_modules/sharp'), { name: 'sharp', version: '0.35.5', dependencies: { 'missing-runtime': '1.0.0' }, optionalDependencies: { [native]: '0.35.5' } });
  await assert.rejects(stageImageDependencies({ projectRoot: root, backendStage: path.join(root, 'stage') }), expectCode('IMAGE_DEPENDENCY_MISSING'));
}));

test('pin drift, absent native dependency and source external symlinks are rejected', () => temporary(async root => {
  const stage = path.join(root, 'stage');
  await manifest(root, { dependencies: { sharp: '^0.35.5' } });
  await assert.rejects(stageImageDependencies({ projectRoot: root, backendStage: stage }), expectCode('IMAGE_DEPENDENCY_NOT_PINNED'));
  await manifest(root, { dependencies: { sharp: '0.35.5' } });
  const native = `@img/sharp-${process.platform}-${process.arch}`;
  const sharpRoot = path.join(root, 'node_modules/sharp');
  await manifest(sharpRoot, { name: 'sharp', version: '0.35.4', optionalDependencies: { [native]: '0.35.5' } });
  await assert.rejects(stageImageDependencies({ projectRoot: root, backendStage: stage }), expectCode('IMAGE_DEPENDENCY_VERSION_MISMATCH'));
  await manifest(sharpRoot, { name: 'sharp', version: '0.35.5', optionalDependencies: { [native]: '0.35.5' } });
  await assert.rejects(stageImageDependencies({ projectRoot: root, backendStage: stage }), expectCode('IMAGE_DEPENDENCY_MISSING'));
  await manifest(path.join(root, 'node_modules', native), { name: native, version: '0.35.4' });
  await assert.rejects(stageImageDependencies({ projectRoot: root, backendStage: stage }), expectCode('IMAGE_DEPENDENCY_VERSION_MISMATCH'));
  await manifest(path.join(root, 'node_modules', native), { name: native, version: '0.35.5' });
  await writeFile(path.join(root, 'private-file'), 'fixture only');
  await symlink(path.join(root, 'private-file'), path.join(sharpRoot, 'external'));
  await assert.rejects(stageImageDependencies({ projectRoot: root, backendStage: stage }), expectCode('IMAGE_DEPENDENCY_EXTERNAL_SYMLINK'));
}));

test('conflicting nested versions are rejected before flattening', () => temporary(async root => {
  const native = `@img/sharp-${process.platform}-${process.arch}`;
  await manifest(root, { dependencies: { sharp: '0.35.5' } });
  await manifest(path.join(root, 'node_modules/sharp'), { name: 'sharp', version: '0.35.5', dependencies: { one: '1', two: '1' }, optionalDependencies: { [native]: '0.35.5' } });
  for (const name of ['one', 'two']) {
    const packageRoot = path.join(root, 'node_modules', name);
    await manifest(packageRoot, { name, version: '1.0.0', dependencies: { shared: '1' } });
    await manifest(path.join(packageRoot, 'node_modules/shared'), { name: 'shared', version: name === 'one' ? '1.0.0' : '2.0.0' });
  }
  await assert.rejects(stageImageDependencies({ projectRoot: root, backendStage: path.join(root, 'stage') }), expectCode('IMAGE_DEPENDENCY_CONFLICT'));
}));
