import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createNativeWindowControlsInstaller, normalizeNativeControlLayout } from '../desktop/native-window-controls.mjs';

class Window extends EventEmitter {
  destroyed = false; reads = 0;
  isDestroyed() { return this.destroyed; }
  getNativeWindowHandle() { this.reads++; return Buffer.alloc(8, this.reads); }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 60));
function fixture() {
  const calls = [], addon = { apply(handle, layout) { calls.push({ method: 'apply', handle: handle[0], layout }); return { centerX: 32, group: { width: 43.6 } }; }, inspect(handle) { calls.push({ method: 'inspect', handle: handle[0] }); return { centerX: 32 }; }, restore(handle) { calls.push({ method: 'restore', handle: handle[0] }); } };
  const install = createNativeWindowControlsInstaller({ platform: 'darwin', arch: 'arm64', loadAddon() { calls.push({ method: 'load' }); return addon; } });
  return { install, calls, addon, window: new Window() };
}
test('defaults center a reduced native group in the 64pt rail; invalid geometry is rejected', () => {
  assert.deepEqual(normalizeNativeControlLayout(), { railWidth: 64, scale: .8, gap: 5, centerY: 22 });
  assert(Object.isFrozen(normalizeNativeControlLayout()));
  for (const input of [null, [], { scale: 0 }, { gap: Infinity }, { railWidth: '64' }, { centerY: 100 }, { fakeLights: true }]) assert.throws(() => normalizeNativeControlLayout(input), TypeError);
});
test('Windows/Linux never load a macOS native module', () => {
  for (const platform of ['win32', 'linux']) {
    let loads = 0; const install = createNativeWindowControlsInstaller({ platform, loadAddon() { loads++; throw new Error(); } });
    const controller = install({}); assert.equal(controller.available, false); assert.equal(controller.reason, 'UNSUPPORTED_PLATFORM'); assert.equal(loads, 0);
    controller.dispose(); assert.equal(controller.apply().available, false);
  }
});
test('missing addon leaves real native buttons intact and reports unavailable', () => {
  const install = createNativeWindowControlsInstaller({ platform: 'darwin', arch: 'arm64', loadAddon() { throw new Error('not built'); } });
  const window = new Window(); assert.equal(install(window).reason, 'NATIVE_ADDON_UNAVAILABLE'); assert.equal(window.reads, 0); assert.equal(window.eventNames().length, 0);
});
test('only BrowserWindow objects are accepted and destroyed windows never yield stale pointers', () => {
  const { install, window } = fixture(); assert.throws(() => install(Buffer.alloc(8)), TypeError); window.destroyed = true;
  assert.equal(install(window).reason, 'WINDOW_DESTROYED'); assert.equal(window.reads, 0);
});
test('every operation obtains a fresh handle and layout is reapplied after resize/show/restore', async () => {
  const { install, window, calls } = fixture(); const controller = install(window); assert(controller.available);
  controller.inspect(); controller.apply(); window.emit('resize'); window.emit('show'); window.emit('restore'); await tick();
  assert.equal(calls.filter(call => call.method === 'load').length, 1); assert(calls.filter(call => call.method === 'apply').length >= 4);
  const handles = calls.filter(call => call.handle).map(call => call.handle); assert.equal(new Set(handles).size, handles.length);
  controller.dispose(); const count = calls.length; window.emit('resize'); await tick(); assert.equal(calls.length, count);
  assert.equal(calls.at(-1).method, 'restore'); assert.equal(window.eventNames().length, 0);
});
test('reinstall restores the first controller and cannot compound the native scale', () => {
  const { install, window, calls } = fixture(); const a = install(window), b = install(window); assert.equal(a.apply().available, false);
  assert.deepEqual(calls.map(call => call.method), ['load', 'apply', 'restore', 'apply']); b.dispose(); b.dispose(); assert.equal(calls.filter(call => call.method === 'restore').length, 2);
});
test('close cancels pending work without reading a destroyed native handle', async () => {
  const { install, window, calls } = fixture(); install(window); window.emit('resize'); window.destroyed = true; window.emit('closed');
  const reads = window.reads; await tick(); assert.equal(window.reads, reads); assert.equal(calls.filter(call => call.method === 'restore').length, 0); assert.equal(window.eventNames().length, 0);
});
test('partial native setup failure restores originals and leaves no event listeners', () => {
  const { install, window, addon, calls } = fixture(); addon.apply = () => { throw new Error('native missing controls'); };
  assert.equal(install(window).reason, 'NATIVE_CONTROLS_UNAVAILABLE'); assert.equal(calls.at(-1).method, 'restore'); assert.equal(window.eventNames().length, 0);
});
test('compiled stable addon rejects unknown pointers safely under bundled Node 24', { skip: process.platform !== 'darwin' }, () => {
  const require = createRequire(import.meta.url), addon = require(`../desktop/native-window-controls-darwin-${process.arch}.node`);
  for (const handle of [Buffer.alloc(8), Buffer.alloc(8, 255), Buffer.alloc(1), 'not a pointer']) assert.throws(() => addon.inspect(handle), error => error.code === 'NATIVE_CONTROLS_HANDLE');
});
test('compiled addon refuses AppKit work from a worker thread before touching a native pointer', { skip: process.platform !== 'darwin' }, async () => {
  const file = fileURLToPath(new URL(`../desktop/native-window-controls-darwin-${process.arch}.node`, import.meta.url));
  const result = await new Promise((resolve, reject) => {
    const worker = new Worker(`const {parentPort}=require('node:worker_threads');try{require(${JSON.stringify(file)}).inspect(Buffer.alloc(8));parentPort.postMessage('unexpected')}catch(error){parentPort.postMessage(error.code)}`, { eval: true });
    worker.once('message', resolve); worker.once('error', reject);
  });
  assert.equal(result, 'NATIVE_CONTROLS_THREAD');
});
