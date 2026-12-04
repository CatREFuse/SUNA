import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildNativeWindowControls } from './build-native-window-controls.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'darwin') throw new Error('Native AppKit smoke requires macOS');
await buildNativeWindowControls();
const temporary = await mkdtemp(path.join(tmpdir(), 'suna-native-window-controls-'));
const output = path.join(root, 'artifacts/native-window-controls-smoke.json'); await mkdir(path.dirname(output), { recursive: true });
try {
  const binary = path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  const env = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', ...(process.env.HOME ? { HOME: process.env.HOME } : {}), ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}), SAND_NATIVE_CONTROLS_REPORT: output, SAND_NATIVE_CONTROLS_QA_HOME: path.join(temporary, 'profile') };
  const code = await new Promise((resolve, reject) => {
    const child = spawn(binary, [path.join(root, 'desktop/native-window-controls-smoke.cjs'), '--user-data-dir=' + path.join(temporary, 'profile'), '--disk-cache-dir=' + path.join(temporary, 'cache')], { cwd: root, env, stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000); child.once('error', reject); child.once('close', code => { clearTimeout(timer); resolve(code); });
  });
  const report = JSON.parse(await readFile(output, 'utf8')); await rm(temporary, { recursive: true, force: true });
  report.temporaryDataRemoved = true; await writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, output, error: report.error }, null, 2));
  if (code !== 0 || !report.passed) process.exitCode = 1;
} finally { await rm(temporary, { recursive: true, force: true }); }
