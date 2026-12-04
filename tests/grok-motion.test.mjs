import test from 'node:test';
import assert from 'node:assert/strict';
import {FollowController,enterMessage,navigationMotion,motionConstants} from '../src/ui/grok-motion.mjs';

function fixture(t){
 const original=Object.fromEntries(['window','document','matchMedia','ResizeObserver','requestAnimationFrame','cancelAnimationFrame'].map(key=>[key,globalThis[key]]));
 class Target extends EventTarget{listeners=new Map();addEventListener(name,fn,options){super.addEventListener(name,fn,options);this.listeners.set(fn,name)}removeEventListener(name,fn,options){super.removeEventListener(name,fn,options);this.listeners.delete(fn)}}
 const frames=new Map(),media={matches:false};let next=0;
 globalThis.window=new Target();globalThis.document=new Target();globalThis.document.hidden=false;globalThis.matchMedia=()=>media;
 globalThis.requestAnimationFrame=callback=>{frames.set(++next,callback);return next};globalThis.cancelAnimationFrame=id=>frames.delete(id);globalThis.ResizeObserver=class{observe(){}disconnect(){this.disconnected=true}};

 const viewport=new Target();Object.assign(viewport,{scrollTop:0,scrollHeight:1000,clientHeight:200,getBoundingClientRect:()=>({top:0,bottom:200})});
 const rows=Array.from({length:10},(_,index)=>({dataset:{message:'row-'+index},offset:index*100,getBoundingClientRect(){return {top:this.offset-viewport.scrollTop,bottom:this.offset+100-viewport.scrollTop}}})),content={querySelectorAll:()=>rows};
 const controller=new FollowController(viewport,content);t.after(()=>{controller.destroy();for(const[key,value]of Object.entries(original))if(value===undefined)delete globalThis[key];else globalThis[key]=value;});
 return {viewport,rows,controller,frames,media,window:globalThis.window,document:globalThis.document};
}

test('new message entry uses source Y12/240ms without opacity and respects reduced motion',t=>{
 const f=fixture(t),calls=[],element={animate:(frames,timing)=>{const animation={frames,timing};calls.push(animation);return animation}};
 const entry=enterMessage(element);assert.equal(entry.timing.duration,240);assert.equal(entry.timing.easing,'cubic-bezier(.23,1,.32,1)');assert.deepEqual(entry.frames,[{transform:'translateY(12px)'},{transform:'translateY(0)'}]);assert.equal(entry.timing.delay,0);
 const collapsed=enterMessage(element,'after-collapse');assert.equal(collapsed.timing.delay,380);assert.equal(collapsed.frames[0].opacity,0);assert.equal(collapsed.frames[1].offset,.55);
 f.media.matches=true;assert.equal(enterMessage(element),null);const reduced=enterMessage(element,'after-collapse');assert.equal(reduced.timing.duration,120);assert.equal(reduced.timing.delay,0);assert.deepEqual(reduced.frames,[{opacity:0},{opacity:1}]);
});

test('spring follow reuses current velocity when its target changes and lands exactly',t=>{
 const f=fixture(t);f.controller.follow(500);const motion=f.controller.motion,first=motion.last;f.controller.tick(first+16);const velocity=motion.velocity;
 f.controller.follow(800);assert.equal(f.controller.motion,motion);assert.equal(f.controller.motion.velocity,velocity);assert.equal(f.controller.motion.target,800);
 let now=first+16;for(let i=0;f.controller.motion&&i<400;i++){now+=16;f.controller.tick(now)}
 assert.equal(f.controller.motion,null);assert.equal(f.viewport.scrollTop,800);assert.equal(f.controller.pinned,true);
});

test('upward user input cancels follow and new content preserves the current message anchor',t=>{
 const f=fixture(t);f.controller.immediate(400);assert.equal(f.controller.pinned,false);const id=f.controller.anchor.id,offset=f.controller.anchor.offset;
 f.rows.forEach(row=>row.offset+=100);f.viewport.scrollHeight+=100;f.controller.onResize();assert.equal(f.viewport.scrollTop,500);assert.equal(f.rows.find(row=>row.dataset.message===id).getBoundingClientRect().top,offset);
 f.controller.follow(900);const wheel=new Event('wheel');Object.assign(wheel,{deltaY:-20});f.viewport.dispatchEvent(wheel);assert.equal(f.controller.motion,null);assert.equal(f.controller.pinned,false);
});

test('destroy cancels outstanding motion and removes viewport/window/document listeners',t=>{
 const f=fixture(t);f.controller.follow();assert.ok(f.frames.size);f.controller.destroy();assert.equal(f.frames.size,0);assert.equal(f.viewport.listeners.size,0);assert.equal(f.window.listeners.size,0);assert.equal(f.document.listeners.size,0);assert.equal(f.controller.resize.disconnected,true);f.controller.destroy();
});

test('source navigation branches keep wipe distinct from crossfade and reduce to no animation',t=>{
 const f=fixture(t),calls=[],element={animate:(frames,timing)=>{const result={frames,timing};calls.push(result);return result}};
 navigationMotion(element,element,{direction:'pop',variant:'wipe'});assert.equal(calls[0].frames[0].transform,'translateX(-30%)');assert.equal(calls[1].frames[1].transform,'translateX(100%)');assert.equal(calls[0].timing.duration,200);
 calls.length=0;navigationMotion(element,element,{direction:'push',variant:'crossfade'});assert.equal(calls[0].frames[0].transform,'translateX(40px)');assert.equal(calls[1].frames[1].offset,.7);assert.equal(calls[0].timing.duration,260);f.media.matches=true;assert.deepEqual(navigationMotion(element,element),[]);assert.equal(motionConstants.omega,2*Math.PI/350);
});

test('composer collapse at the pinned tail does not measure historical message rectangles',t=>{
 const f=fixture(t);let rectangleReads=0,queries=0;
 const rows=Array.from({length:10000},(_,i)=>({dataset:{message:`dense-${i}`},getBoundingClientRect(){rectangleReads++;return {top:i*40-f.viewport.scrollTop,bottom:(i+1)*40-f.viewport.scrollTop}}}));
 f.controller.content.querySelectorAll=()=>{queries++;return rows};
 f.viewport.scrollHeight=400000;f.controller.autoFollow=false;f.controller.pinned=true;
 // Eighteen 60Hz viewport-height updates during the existing 300ms collapse.
 for(let frame=0;frame<18;frame++){f.viewport.clientHeight=200+frame*4;f.controller.onResize();}
 t.diagnostic(JSON.stringify({historyRows:rows.length,resizeUpdates:18,rectangleReads,queries}));
 assert.equal(f.viewport.scrollTop,f.viewport.scrollHeight-f.viewport.clientHeight);
 assert.equal(rectangleReads,0,'tail following must not scan historical rows after each scroll write');
 assert.equal(queries,0);assert.equal(f.controller.anchor,null);
 // Detaching must still capture the real visible row, then preserve its offset.
 f.viewport.scrollTop=2000;const up=new Event('wheel');Object.assign(up,{deltaY:-10});f.viewport.dispatchEvent(up);
 assert.equal(f.controller.pinned,false);assert.equal(f.controller.anchor.id,'dense-50');
 rows.forEach((row,i)=>row.getBoundingClientRect=()=>({top:i*40+80-f.viewport.scrollTop,bottom:(i+1)*40+80-f.viewport.scrollTop}));
 f.viewport.scrollHeight+=80;f.controller.onResize();assert.equal(f.viewport.scrollTop,2080);
});
