import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {installDshPopups,externalWebUrl} from '../desktop/dsh-window.mjs';
function fake(){const win=new EventEmitter();win.webContents=new EventEmitter();win.webContents.setWindowOpenHandler=fn=>win.handler=fn;win.webContents.session={setPermissionRequestHandler(){}};win.isDestroyed=()=>!!win.closed;win.close=()=>{win.closed=true;win.emit('closed');};return win;}
test('DSH asynchronous blank popup opens the final login URL once outside the app',async()=>{
 const win=fake(),opened=[],child=fake();installDshPopups(win,{openExternal:url=>opened.push(url)});
 assert.equal(win.handler({url:'about:blank'}).action,'allow');win.webContents.emit('did-create-window',child);
 let prevented=0;const event={preventDefault(){prevented++;}};
 child.webContents.emit('will-navigate',event,'https://example.com/login');child.webContents.emit('will-redirect',event,'https://example.com/login');
 await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(opened,['https://example.com/login']);assert.equal(prevented,2);assert.ok(child.closed);
});
test('DSH links reject executable protocols and clean pending windows on owner close',async()=>{
 const win=fake(),opened=[],child=fake();installDshPopups(win,{openExternal:url=>opened.push(url)});
 for(const url of ['javascript:alert(1)','file:///tmp/test','https://user:pass@example.com']){assert.equal(externalWebUrl(url),null);assert.equal(win.handler({url}).action,'deny');}
 win.webContents.emit('did-create-window',child);win.close();assert.ok(child.closed);assert.equal(opened.length,0);
});
test('DSH direct links report browser launch errors',async()=>{
 const win=fake(),errors=[];installDshPopups(win,{openExternal:async()=>{throw Error('launcher');},onError:e=>errors.push(e.message)});
 assert.equal(win.handler({url:'https://example.com/'}).action,'deny');await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(errors,['launcher']);
});
