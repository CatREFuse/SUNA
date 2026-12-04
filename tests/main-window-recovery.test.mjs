import test from 'node:test';import assert from 'node:assert/strict';import{EventEmitter}from'node:events';
import{createMainWindowRecovery}from'../desktop/main-window-recovery.mjs';
function fixture(){
 const events=[],windows=[],app=new EventEmitter();let current;
 app.show=()=>events.push('app-show');app.focus=()=>events.push('app-focus');
 const createWindow=()=>{const window=new EventEmitter();window.id=windows.length+1;window.visible=false;window.minimized=false;window.dead=false;window.loads=0;window.crashes=0;window.webContents=new EventEmitter();window.webContents.isDestroyed=()=>false;window.webContents.send=()=>{};window.webContents.isCrashed=()=>false;window.webContents.forcefullyCrashRenderer=()=>{window.crashes++;window.webContents.emit('render-process-gone',{}, {reason:'killed',exitCode:2})};window.isDestroyed=()=>window.dead;window.isVisible=()=>window.visible;window.isMinimized=()=>window.minimized;window.restore=()=>{window.minimized=false;events.push('restore')};window.show=()=>{window.visible=true;events.push('show')};window.moveTop=()=>events.push('top');window.focus=()=>events.push('focus');window.loadURL=async()=>{window.loads++;};windows.push(window);current=window;return window;};
 const controller=createMainWindowRecovery({app,getWindow:()=>current,createWindow,rendererUrl:()=> 'http://127.0.0.1:4260/',record:entry=>events.push(entry),onError:error=>events.push(error.message)});
 return {controller,events,windows,createWindow};
}
test('hidden and minimized main is reused, app restored and brought forward without renderer reload',()=>{
 const f=fixture(),w=f.createWindow();w.minimized=true;f.controller.show();assert.equal(f.windows.length,1);assert.equal(w.visible,true);assert.equal(w.minimized,false);assert.equal(w.loads,0);assert.deepEqual(f.events.filter(e=>typeof e==='string'),['app-show','restore','show','app-focus','top','focus']);
});
test('missing and destroyed windows are recreated once under repeated open requests',()=>{
 const f=fixture();const w=f.controller.show();f.controller.show();assert.equal(f.windows.length,1);w.dead=true;f.controller.show();assert.equal(f.windows.length,2);
});
test('confirmed crash recovery is explicit and concurrent opens share one load',async()=>{
 const f=fixture(),w=f.createWindow();f.controller.observe(w);w.webContents.emit('render-process-gone',{}, {reason:'crashed',exitCode:7});assert.equal(w.loads,0);f.controller.show();f.controller.show();await Promise.resolve();assert.equal(w.loads,1);w.webContents.emit('did-finish-load');f.controller.show();assert.equal(w.loads,1);
});
test('unresponsive and responsive events are evidence only and do not discard healthy drafts',()=>{
 const f=fixture(),w=f.createWindow();f.controller.observe(w);w.emit('unresponsive');f.controller.show();assert.equal(w.loads,0);assert(f.events.some(e=>e.phase==='open'&&e.unresponsive));w.emit('responsive');f.controller.show();assert(f.events.some(e=>e.phase==='responsive'));assert.equal(w.loads,0);
});
test('main-frame load failure can be retried explicitly, subframe failures do not reload main',async()=>{
 const f=fixture(),w=f.createWindow();f.controller.observe(w);w.webContents.emit('did-fail-load',{},-2,'private','private',false);f.controller.show();await Promise.resolve();assert.equal(w.loads,0);w.webContents.emit('did-fail-load',{},-2,'private','private',true);f.controller.show();await Promise.resolve();assert.equal(w.loads,1);assert(!JSON.stringify(f.events).includes('private'));
});
test('app activation reentry cannot create multiple windows',()=>{
 const f=fixture();let nested=false;const previous=f.controller.show;const w=f.createWindow();w.show=()=>{if(!nested){nested=true;previous();}};f.controller.show();assert.equal(f.windows.length,1);
});
test('unresponsive reload is explicit, coalesced and rejects a stale action after responsive',async()=>{
 const f=fixture(),w=f.createWindow();f.controller.observe(w);w.emit('unresponsive');assert.equal(f.controller.isUnresponsive(),true);w.emit('responsive');assert.equal(f.controller.reloadUnresponsive(),false);assert.equal(w.loads,0);w.emit('unresponsive');assert.equal(f.controller.reloadUnresponsive(),true);assert.equal(f.controller.reloadUnresponsive(),false);await Promise.resolve();assert.equal(w.crashes,1);assert.equal(w.loads,1);
});
test('ERR_ABORTED navigations are ignored and initial main load rejection is handled',()=>{
 const f=fixture(),w=f.createWindow();f.controller.observe(w);w.webContents.emit('did-fail-load',{},-3,'cancelled','private',true);f.controller.loadRejected(w,{code:'ERR_ABORTED',errno:-3});f.controller.show();assert.equal(w.loads,0);f.controller.loadRejected(w,{errno:-105,message:'network unavailable'});assert(f.events.some(e=>e.phase==='renderer-load-rejected'&&e.errorCode===-105));assert(f.events.includes('network unavailable'));
});
