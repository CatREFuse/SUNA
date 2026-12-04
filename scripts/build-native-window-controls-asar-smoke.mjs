import { createPackageWithOptions, listPackage, statFile } from '@electron/asar';
import { mkdtemp, mkdir, cp, readFile, writeFile, rm, rename, access, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

// Uses the already-built/frozen addon. No production app, backend, DSH, model
// configuration, API keys or installed application are opened by this smoke.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) throw new Error('Native ASAR smoke requires a supported macOS host');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const temporary = await realpath(await mkdtemp(path.join(tmpdir(), 'suna-native-controls-asar-')));
const stage = path.join(temporary, 'build-source'), build = path.join(temporary, 'build-output'), portable = path.join(temporary, 'relocated');
const output = path.join(root, 'artifacts/native-window-controls-asar-smoke.json');
const nativeOutput = path.join(temporary, 'native.json'), proofOutput = path.join(temporary, 'load-proof.json');
const nativeName = `native-window-controls-darwin-${process.arch}.node`;
const frozen = ['desktop/native-window-controls.mjs', 'desktop/native-window-controls.mm', `desktop/${nativeName}`, 'desktop/native-window-controls-smoke.cjs', 'scripts/build-native-window-controls.mjs'];
const report = { createdAt: new Date().toISOString(), passed: false, checks: [], sourceSha256: {}, evidence: 'Real @electron/asar archive + physical unpacked native addon, loaded by an isolated official Electron process after relocation and source-stage deletion. Reuses real AppKit action/geometry harness; no main app, account, model, screen capture or external request. The existing Electron executable is the test host; this is not full application-package acceptance.' };
const pass = (name, value = true) => report.checks.push({ name, passed: true, value });
const run = (command, args, options = {}) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options }); let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { if (stdout.length < 65536) stdout += bytes; }); child.stderr.on('data', bytes => { if (stderr.length < 65536) stderr += bytes; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20000); child.once('error', error => { clearTimeout(timer); reject(error); });
  child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
});
try {
  for (const file of frozen) {
    const bytes = await readFile(path.join(root, file)); report.sourceSha256[file] = digest(bytes);
    const target = path.join(stage, file); await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, bytes);
  }
  await writeFile(path.join(stage, 'package.json'), JSON.stringify({ name: 'sandbook-native-controls-asar-qa', version: '1.0.0', main: 'main.cjs' }));
  // Only this disposable test app observes the public process.dlopen call and
  // its own loaded shared objects. The frozen wrapper/harness remain untouched.
  const bootstrap = `
    const {app}=require('electron'),fs=require('node:fs'),path=require('node:path');
    const requested=[],originalDlopen=process.dlopen;
    process.dlopen=function(module,filename,...args){if(path.basename(filename)===${JSON.stringify(nativeName)})requested.push(filename);return Reflect.apply(originalDlopen,this,[module,filename,...args])};
    const originalExit=app.exit;
    app.exit=function(code){
      let loaded=[],diagnosticAvailable=false;try{loaded=process.report.getReport().sharedObjects.filter(file=>path.basename(file)===${JSON.stringify(nativeName)});diagnosticAvailable=true}catch{}
      fs.writeFileSync(${JSON.stringify(proofOutput)},JSON.stringify({cwd:process.cwd(),bootstrap:__filename,requested,loaded,diagnosticAvailable,stageStillExists:fs.existsSync(${JSON.stringify(stage)}),exitCode:code}));
      return Reflect.apply(originalExit,app,[code]);
    };
    require('./desktop/native-window-controls-smoke.cjs');
  `;
  await writeFile(path.join(stage, 'main.cjs'), bootstrap); await mkdir(build); await mkdir(portable);
  const builtArchive = path.join(build, 'app.asar'); await createPackageWithOptions(stage, builtArchive, { unpack: '**/*.node' });
  const archive = path.join(portable, 'app.asar'), unpacked = path.join(portable, 'app.asar.unpacked');
  await rename(builtArchive, archive); await rename(builtArchive + '.unpacked', unpacked); await rm(stage, { recursive: true, force: true }); await rm(build, { recursive: true, force: true });
  const nodeEntry = statFile(archive, `desktop/${nativeName}`); assert.equal(nodeEntry.unpacked, true);
  const files = listPackage(archive, {}); assert(files.includes('/desktop/native-window-controls.mjs')); assert(files.includes(`/desktop/${nativeName}`));
  const unpackedNode = path.join(unpacked, 'desktop', nativeName); assert.equal(digest(await readFile(unpackedNode)), report.sourceSha256[`desktop/${nativeName}`]);
  pass('actual ASAR metadata marks native addon unpacked; physical copy matches frozen bytes', { archiveSha256: digest(await readFile(archive)), files, nativeSha256: digest(await readFile(unpackedNode)) });
  const signature = await run('/usr/bin/codesign', ['--verify', '--strict', unpackedNode]); assert.equal(signature.code, 0); pass('relocated unpacked Mach-O signature verifies');
  const dependencies = await run('/usr/bin/otool', ['-L', unpackedNode]); assert.equal(dependencies.code, 0);
  const libraryPaths = dependencies.stdout.split('\n').slice(1).map(line => line.trim().split(' (')[0]).filter(Boolean);
  assert(libraryPaths.every(file => file.startsWith('/System/Library/') || file.startsWith('/usr/lib/'))); pass('native binary depends only on macOS system libraries', libraryPaths);
  const env = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', ...(process.env.HOME ? { HOME: process.env.HOME } : {}), ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}), SAND_NATIVE_CONTROLS_REPORT: nativeOutput, SAND_NATIVE_CONTROLS_QA_HOME: path.join(temporary, 'profile') };
  const electron = path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  const execution = await run(electron, [archive, '--user-data-dir=' + path.join(temporary, 'profile'), '--disk-cache-dir=' + path.join(temporary, 'cache')], { cwd: '/', env });
  report.execution = { code: execution.code, signal: execution.signal };
  const native = JSON.parse(await readFile(nativeOutput, 'utf8')), proof = JSON.parse(await readFile(proofOutput, 'utf8'));
  assert.equal(execution.code, 0); assert.equal(native.passed, true); assert.equal(proof.exitCode, 0); assert.equal(proof.cwd, '/'); assert.equal(proof.stageStillExists, false);
  assert.equal(proof.bootstrap, path.join(archive, 'main.cjs')); assert(proof.requested.length >= 1); assert(proof.requested.every(file => file.startsWith(archive + path.sep) || file.startsWith(unpacked + path.sep)));
  assert.equal(proof.diagnosticAvailable, true); assert.equal(proof.loaded.length, 1); assert.equal(proof.loaded[0], unpackedNode);
  pass('archive wrapper actually loads relocated unpacked addon with deleted stage and unrelated cwd', { cwd: proof.cwd, bootstrap: path.relative(temporary, proof.bootstrap), requested: proof.requested.map(file => path.relative(temporary, file)), loaded: proof.loaded.map(file => path.relative(temporary, file)), stageStillExists: proof.stageStillExists });
  for (const check of native.checks) { assert.equal(check.passed, true); pass('ASAR: ' + check.name, check.value); }
  for (const file of frozen) assert.equal(digest(await readFile(path.join(root, file))), report.sourceSha256[file]);
  pass('frozen production sources and addon remained byte-identical during test');
  const image = output.replace(/\.json$/, '.png'); await cp(native.nativeViewImage.file, image); native.nativeViewImage.file = image;
  report.native = native; report.passed = true;
} catch (error) { report.error = { code: error.code || 'NATIVE_ASAR_QA_FAILED', message: error.message.replaceAll(temporary, '<qa>') }; process.exitCode = 1; }
finally {
  await rm(temporary, { recursive: true, force: true });
  report.temporaryDataRemoved = await access(temporary).then(() => false, () => true); report.finishedAt = new Date().toISOString();
  await mkdir(path.dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, output, error: report.error, temporaryDataRemoved: report.temporaryDataRemoved }, null, 2));
}
