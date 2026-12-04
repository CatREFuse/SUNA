import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import {createClipboardTextHandler,MAX_CLIPBOARD_TEXT_BYTES} from '../desktop/clipboard-text.mjs';
import {requireApplicationFrame} from '../desktop/management-target.mjs';
function fixture(write=async()=>{}){
 const frame={url:'http://127.0.0.1:4260/'},managerFrame={url:'http://127.0.0.1:4260/?window=management'};
 const main={isDestroyed:()=>false,webContents:{mainFrame:frame}},manager={isDestroyed:()=>false,webContents:{mainFrame:managerFrame}},writes=[];
 const applicationFrame=event=>requireApplicationFrame(event,[main,manager],'http://127.0.0.1:4260/');
 const clipboard={async writeText(text){writes.push(text);await write(text)}};
 return{main,manager,writes,applicationFrame,clipboard,handler:createClipboardTextHandler({applicationFrame,clipboard}),event:{sender:main.webContents,senderFrame:frame},managerEvent:{sender:manager.webContents,senderFrame:managerFrame}};
}
test('clipboard accepts only trusted application main frames, never foreign, pet, gui or child frames',async()=>{
 const f=fixture();const foreignFrame={url:f.event.senderFrame.url};
 for(const event of [{sender:{mainFrame:foreignFrame},senderFrame:foreignFrame},{...f.event,senderFrame:{url:f.event.senderFrame.url}},...['pet','gui'].map(role=>{const frame={url:'http://127.0.0.1:4260/?window='+role};return{sender:{mainFrame:frame},senderFrame:frame}})])await assert.rejects(f.handler(event,'dummy'),{code:'CLIPBOARD_WINDOW_DENIED'});
 for(const url of ['https://foreign.invalid/','http://127.0.0.1:4260/plugins/frame','http://user:pass@127.0.0.1:4260/']){f.event.senderFrame.url=url;await assert.rejects(f.handler(f.event,'dummy'),{code:'CLIPBOARD_WINDOW_DENIED'})}
 assert.equal(f.writes.length,0);
});
test('trusted main and manager copy exact multiline Unicode and Markdown as plain text',async()=>{
 const f=fixture(),text='老师 👋\r\n**原文**\n```bash\nprintf "%s" "$HOME"\n```\n尾部空格  ';
 await f.handler(f.event,text);await f.handler(f.managerEvent,text);assert.deepEqual(f.writes,[text,text]);
});
test('native copy rejects non-text and over-budget input without coercion or writes',async()=>{
 const f=fixture();let coerced=false;
 for(const value of [undefined,null,{},[],{toString(){coerced=true;return'dummy'}},Buffer.from('dummy'),123,'界'.repeat(Math.floor(MAX_CLIPBOARD_TEXT_BYTES/3)+1)])await assert.rejects(f.handler(f.event,value),{code:'CLIPBOARD_TEXT_INVALID'});
 assert.equal(coerced,false);assert.equal(f.writes.length,0);await f.handler(f.event,'');assert.deepEqual(f.writes,['']);
});
test('native copy waits for asynchronous system write and sanitizes write rejection',async()=>{
 let resolve;const f=fixture(()=>new Promise(r=>resolve=r));let completed=false;const promise=f.handler(f.event,'fixture only').then(()=>completed=true);await Promise.resolve();assert.equal(completed,false);resolve();await promise;assert.equal(completed,true);
 const g=fixture(async()=>{throw Error('fixture-content-and-system-diagnostic')});await assert.rejects(g.handler(g.event,'fixture-content'),error=>error.code==='CLIPBOARD_WRITE_FAILED'&&error.message==='复制失败，请重试'&&!error.message.includes('fixture-content'));
});
test('actual Main registration and production preload expose a fixed write-only text capability',async()=>{
 const main=await fs.readFile(new URL('../desktop/main.mjs',import.meta.url),'utf8'),preload=await fs.readFile(new URL('../desktop/preload.cjs',import.meta.url),'utf8'),f=fixture(),handlers=new Map();
 const line=main.split('\n').find(line=>line.includes("ipcMain.handle('sandbook:write-clipboard-text'"));assert(line);vm.runInNewContext(line,{ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},createClipboardTextHandler,applicationFrame:f.applicationFrame,clipboard:f.clipboard});
 const bridge={};vm.runInNewContext(preload,{require:name=>{assert.equal(name,'electron');return{contextBridge:{exposeInMainWorld:(name,value)=>bridge[name]=value},ipcRenderer:{on(){},invoke:(name,text)=>{assert.equal(name,'sandbook:write-clipboard-text');return handlers.get(name)(f.event,text)}}}},process:{platform:'darwin'}});
 await bridge.sandbook.writeClipboardText('fixture bridge');assert.deepEqual(f.writes,['fixture bridge']);assert.equal(bridge.sandbook.readClipboardText,undefined);assert.equal(bridge.sandbook.clipboard,undefined);assert.equal(bridge.sandbook.api,undefined);
 assert.match(main,/setPermissionCheckHandler\(composerMicrophone\.check\)/);
 assert.match(main,/setPermissionRequestHandler\(composerMicrophone\.request\)/);
});
