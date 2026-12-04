import test from 'node:test';
import assert from 'node:assert/strict';
import {createSendAnimation} from '../src/ui/composer-morph.mjs';
import {sendMotion,sendProgress,sendGeometry,pathPoint} from '../src/ui/send-motion-tokens.mjs';
function fixture(t){
 const previous=Object.fromEntries(['document','window','matchMedia','getComputedStyle','requestAnimationFrame','cancelAnimationFrame'].map(k=>[k,globalThis[k]]));let cb,removed=0,releases=[],finished=0,held=120;
 const style=()=>({setProperty(k,v){this[k]=v},removeProperty(k){delete this[k]}});
 const node=(rect,tagName='DIV')=>Object.assign(new EventTarget(),{tagName,isConnected:true,attributes:[],children:[],style:style(),getBoundingClientRect:()=>({...rect,top:rect.y,left:rect.x,bottom:rect.bottom??rect.y+rect.height,right:rect.x+rect.width}),querySelectorAll(selector){return selector==='*'?this.children:[]},querySelector(){return null},setAttribute(){},removeAttribute(){},append(n){this.children.push(n)},remove(){removed++},cloneNode(){return node(rect,tagName)}});
 const doc=Object.assign(new EventTarget(),{hidden:false,body:node({}),createElement:()=>node({})}),win=new EventTarget(),media=Object.assign(new EventTarget(),{matches:false});
 Object.assign(globalThis,{document:doc,window:win,matchMedia:()=>media,getComputedStyle:()=>({backgroundColor:'rgb(20, 20, 20)',borderRadius:'18px',getPropertyValue:()=>''}),requestAnimationFrame:fn=>{cb=fn;return 1},cancelAnimationFrame:()=>{cb=null}});t.after(()=>Object.assign(globalThis,previous));
 const source=node({x:20,y:600,width:600,height:120}),target=node({x:400,y:100,width:220,height:40,bottom:140}),row=node({x:20,y:100,width:600,height:40});row.children=[target];row.querySelector=()=>row.children[0];
 const viewport=Object.assign(new EventTarget(),{scrollTop:500,scrollHeight:1000,clientHeight:500});const lease={viewport,row:()=>row,gap:()=>16,release:completed=>releases.push(completed)},composer={naturalHeight:()=>44,setHeight:h=>held=h,finish:()=>finished++};
 return {makeNode:node,doc,media,source,target,row,viewport,lease,composer,releases,get held(){return held},get finished(){return finished},step:now=>cb?.(now),replaceTarget(){row.children=[node({x:400,y:100,width:220,height:40,bottom:140})]},get visual(){return doc.body.children[0]},get removed(){return removed}};
}
test('approved direct curves are simultaneous, exact at both endpoints and keep ghost progress on Y',()=>{
 assert.equal(sendMotion.durationMs,600);assert.equal(sendMotion.path,'arc');assert.equal(sendMotion.bend,1);const from={x:20,y:500,width:600,height:120},to={x:400,y:300,width:220,height:40};
 for(const p of [0,.1,.5,.9,1]){const g=sendGeometry(from,to,p),s=sendProgress(p);assert.equal(g.y,pathPoint({x:from.x+from.width/2,y:from.y+from.height/2},{x:to.x+to.width/2,y:to.y+to.height/2},s.x,s.y).y-g.height/2);if(p>0&&p<1)assert.ok(s.shape>0&&s.x>0&&s.y>0)}
 for(const [p,end]of [[0,from],[1,to]]){const g=sendGeometry(from,to,p);for(const key of ['x','y','width','height'])assert.ok(Math.abs(g[key]-end[key])<1e-8)}
});
test('one ghost grows through ACK replacement and hands off at exact geometry without hiding source',t=>{
 const f=fixture(t),motion=createSendAnimation(f.source);motion.play(f.lease,f.composer);f.step(0);assert.equal(f.row.style.height,'0px');f.step(300);const before=parseFloat(f.row.style.height);assert.ok(before>0&&before<40);f.replaceTarget();f.step(450);assert.ok(parseFloat(f.row.style.height)>before);f.step(600);assert.equal(f.releases.length,1);assert.equal(f.releases[0],true);assert.equal(f.finished,1);assert.equal(f.held,44);assert.equal(f.source.style.opacity,undefined);assert.equal(f.visual.style.width,'220px');assert.equal(f.visual.style.transform,'translate(400px,100px)');
});
test('navigation, hide, user scroll and reduced motion clean up visual ownership exactly once',t=>{
 for(const cancel of ['cancel','hide','wheel','reduce']){const f=fixture(t),motion=createSendAnimation(f.source);motion.play(f.lease,f.composer);f.step(0);if(cancel==='cancel')motion.cancel();if(cancel==='hide'){f.doc.hidden=true;f.doc.dispatchEvent(new Event('visibilitychange'))}if(cancel==='wheel')f.viewport.dispatchEvent(new Event('wheel'));if(cancel==='reduce'){f.media.matches=true;f.media.dispatchEvent(new Event('change'))}motion.cancel();assert.deepEqual(f.releases,[false]);assert.equal(f.finished,1)}
});
test('hidden, reduced and disconnected sources do not create overlays',t=>{const f=fixture(t);f.doc.hidden=true;assert.equal(createSendAnimation(f.source),null);f.doc.hidden=false;f.media.matches=true;assert.equal(createSendAnimation(f.source),null);f.media.matches=false;f.source.isConnected=false;assert.equal(createSendAnimation(f.source),null)});

test('long editor text uses the clipped field host and its scroll position',t=>{const f=fixture(t),field=f.makeNode({x:32,y:530,width:550,height:200}),host=f.makeNode({x:32,y:610,width:550,height:120});field.value='long text';field.scrollTop=0;host.scrollTop=80;f.source.querySelector=selector=>selector==='textarea'?field:selector==='.chat-composer-field-host'?host:null;const motion=createSendAnimation(f.source),window=f.visual.children[1];assert.equal(window.style.top,'10px');assert.equal(window.style.height,'120px');assert.equal(window.children[0].style.top,'-80px');motion.cancel()});
