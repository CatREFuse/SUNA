import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {bindDesktopPetGesture} from '../src/ui/pet3d/desktop-pet-gesture.js';

function fixture(t) {
  const oldWindow=globalThis.window,oldDocument=globalThis.document;
  globalThis.window=Object.assign(new EventTarget(),{screenX:-200,screenY:60});
  globalThis.document=Object.assign(new EventTarget(),{hidden:false});
  const canvas=new EventTarget(),controller=new AbortController();
  const captured=new Set(),moves=[],taps=[];
  let lifted=0,dropped=0;
  canvas.setPointerCapture=id=>captured.add(id);
  canvas.hasPointerCapture=id=>captured.has(id);
  canvas.releasePointerCapture=id=>captured.delete(id);
  bindDesktopPetGesture(canvas,{signal:controller.signal,hit:()=> 'HeadRub',tap:part=>taps.push(part),
    lift:()=>lifted++,drop:()=>dropped++,moveWindow:(x,y)=>moves.push([x,y])});
  const send=(type,x=30,y=40)=>{
    const event=new Event(type);
    Object.assign(event,{pointerId:7,button:0,isPrimary:true,screenX:x,screenY:y});
    canvas.dispatchEvent(event);
  };
  t.after(()=>{controller.abort();globalThis.window=oldWindow;globalThis.document=oldDocument;});
  return {send,moves,taps,controller,get lifted(){return lifted},get dropped(){return dropped}};
}

test('moving while pressed starts dragging without waiting for the hold timer',async t=>{
  const f=fixture(t);f.send('pointerdown');f.send('pointermove',50,55);
  assert.equal(f.lifted,1);assert.deepEqual(f.moves,[[-180,75]]);
  f.send('pointerup',65,70);
  assert.deepEqual(f.moves.at(-1),[-165,90]);assert.equal(f.dropped,1);assert.deepEqual(f.taps,[]);
  await wait(410);assert.equal(f.lifted,1);
});

test('a stationary hold still lifts and then moves from screen coordinates',async t=>{
  const f=fixture(t);f.send('pointerdown');await wait(410);
  assert.equal(f.lifted,1);f.send('pointermove',10,60);f.send('pointerup',10,60);
  assert.deepEqual(f.moves,[[-220,80]]);assert.equal(f.dropped,1);assert.deepEqual(f.taps,[]);
});

test('a short tap with pointer jitter activates the original head interaction',t=>{
  const f=fixture(t);f.send('pointerdown');f.send('pointermove',33,42);f.send('pointerup',33,42);
  assert.deepEqual(f.taps,['HeadRub']);assert.equal(f.lifted,0);assert.deepEqual(f.moves,[]);
});

test('pointer cancellation drops once and never turns into a tap',async t=>{
  const f=fixture(t);f.send('pointerdown');f.send('pointermove',50,55);f.send('pointercancel');f.send('lostpointercapture');
  await wait(410);assert.equal(f.lifted,1);assert.equal(f.dropped,1);assert.deepEqual(f.taps,[]);
});

test('unmount cancels a pending hold and removes its handlers',async t=>{
  const f=fixture(t);f.send('pointerdown');f.controller.abort();await wait(410);f.send('pointermove',50,55);
  assert.equal(f.lifted,0);assert.deepEqual(f.moves,[]);assert.deepEqual(f.taps,[]);
});

test('double click opens chat once without emitting touch, and context menu cancels pending touch',async t=>{
 const oldWindow=globalThis.window,oldDocument=globalThis.document;
 globalThis.window=Object.assign(new EventTarget(),{screenX:10,screenY:20});globalThis.document=Object.assign(new EventTarget(),{hidden:false});
 const target=new EventTarget(),controller=new AbortController(),taps=[];let chats=0,lifts=0;
 target.setPointerCapture=()=>{};target.hasPointerCapture=()=>false;target.releasePointerCapture=()=>{};
 bindDesktopPetGesture(target,{signal:controller.signal,hit:()=> 'hand',tap:part=>taps.push(part),doubleTap:()=>chats++,lift:()=>lifts++,drop:()=>{},moveWindow:()=>{}});
 t.after(()=>{controller.abort();globalThis.window=oldWindow;globalThis.document=oldDocument});
 const send=(name,x=30)=>{const e=new Event(name);Object.assign(e,{pointerId:1,button:0,isPrimary:true,screenX:x,screenY:40});target.dispatchEvent(e)};
 send('pointerdown');send('pointerup');await wait(80);send('pointerdown');send('pointerup');await wait(420);
 assert.equal(chats,1);assert.deepEqual(taps,[]);
 send('pointerdown');send('pointerup');await wait(420);assert.deepEqual(taps,['hand']);
 send('pointerdown');send('pointerup');send('contextmenu');await wait(420);assert.deepEqual(taps,['hand']);
 send('pointerdown');send('pointermove',60);send('pointerup',60);await wait(420);assert.equal(lifts,1);assert.deepEqual(taps,['hand']);
});

test('crossing a screen origin never forwards JavaScript negative zero to native coordinates',t=>{
 const f=fixture(t);f.send('pointerdown');f.send('pointermove',229.8,-20.2);
 assert.equal(Object.is(f.moves.at(-1)[0],-0),false);assert.equal(Object.is(f.moves.at(-1)[1],-0),false);
 assert.deepEqual(f.moves.at(-1),[0,0]);f.send('pointerup',229.8,-20.2);
});
