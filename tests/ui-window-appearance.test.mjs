import test from 'node:test';import assert from 'node:assert/strict';
import {createWindowAppearanceBinding} from '../src/ui/window-appearance.mjs';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const state=(patch={})=>({transparency:50,blur:'system',effectiveBlur:'system',reducedTransparency:false,nativeBlurSupported:true,...patch});
function fixture(){let preference={transparency:70,blur:'system'},listener,unsubscribed=0;const css={},get=deferred(),sets=[];const bridge={getWindowAppearance:()=>get.promise,onWindowAppearance(fn){listener=fn;return()=>{unsubscribed++;};},setWindowAppearance(value){const pending=deferred();sets.push({value,...pending});return pending.promise;}};const binding=createWindowAppearanceBinding({bridge,readPreference:()=>preference,style:{setProperty:(name,value)=>css[name]=value}});return {binding,css,get,sets,event:value=>listener(value),preference:value=>{preference=value;},unsubscribed:()=>unsubscribed};}
test('OS reduced transparency forces opaque chrome and no blur without changing saved preference; restoration uses current preference',async()=>{
 const f=fixture();f.binding.start();f.get.resolve(state());await Promise.resolve();
 f.event(state({reducedTransparency:true,effectiveBlur:'off'}));assert.equal(f.css['--window-glass-opacity'],'1');assert.equal(f.css['--window-blur'],'0px');
 f.preference({transparency:25,blur:'system'});const applying=f.binding.applyPreferences();assert.deepEqual(f.sets[0].value,{transparency:25,blur:'system'});assert.equal(f.css['--window-glass-opacity'],'1');
 f.event(state({transparency:70}));assert.equal(f.css['--window-glass-opacity'],'0.75');assert.equal(f.css['--window-blur'],'24px');
 f.sets[0].resolve(state({reducedTransparency:true}));await applying;assert.equal(f.css['--window-glass-opacity'],'0.75','late set response cannot restore an older OS state');
});
test('late native reads and cross-window events never overwrite current preferences, and close unsubscribes',async()=>{
 const f=fixture();f.binding.start();f.preference({transparency:80,blur:'off'});f.event(state({transparency:10,blur:'system'}));assert.equal(f.css['--window-glass-opacity'],String(1-.8));assert.equal(f.css['--window-blur'],'0px');
 f.event(state({reducedTransparency:true}));f.get.resolve(state());await Promise.resolve();assert.equal(f.css['--window-glass-opacity'],'1');
 f.binding.close();assert.equal(f.unsubscribed(),1);f.event(state());assert.equal(f.css['--window-glass-opacity'],'1');await f.binding.applyPreferences();assert.equal(f.sets.length,0);
});
