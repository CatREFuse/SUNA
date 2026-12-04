/** Adapted from the approved Grok 0.78.1 prototype motion.js; see grok/SOURCE.md. */
export const motionConstants=Object.freeze({entry:240,afterCollapseDelay:380,rowShrink:200,wipe:200,crossfade:260,snapshotHold:300,snapshotMaxNodes:800,composer:300,composerReduced:120,progressReveal:2000,loadingReveal:300,actionDismiss:300,nearBottom:4,inputWindow:250,omega:2*Math.PI/350,maxVelocity:3.6,maxDt:40});
export const EASE_ENTRY='cubic-bezier(.23,1,.32,1)',EASE_NAV='cubic-bezier(.22,1,.36,1)';
export const prefersReducedMotion=()=>typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion:reduce)').matches;
export function enterMessage(element,kind='new'){
 if(!element||typeof element.animate!=='function'||prefersReducedMotion()&&kind==='new')return null;
 const reduced=prefersReducedMotion(),after=kind==='after-collapse';
 const frames=after?(reduced?[{opacity:0},{opacity:1}]:[{transform:'translateY(12px) scale(.94)',opacity:0,offset:0},{opacity:1,offset:.55},{transform:'translateY(0) scale(1)',opacity:1,offset:1}]):[{transform:'translateY(12px)'},{transform:'translateY(0)'}];
 return element.animate(frames,{duration:reduced?120:motionConstants.entry,delay:after&&!reduced?motionConstants.afterCollapseDelay:0,easing:EASE_ENTRY,fill:'backwards'});
}
export function shrinkRow(element,fromHeight){const to=element?.offsetHeight;if(!element||prefersReducedMotion()||fromHeight-to<1)return null;return element.animate({height:[fromHeight+'px',to+'px'],overflow:['clip','clip']},{duration:motionConstants.rowShrink,easing:'cubic-bezier(.2,0,0,1)'});}
/** Geometry and editing state belong to Vue; this only animates the committed elements. */
export function navigationMotion(incoming,outgoing,{direction='push',variant='wipe'}={}){
 if(prefersReducedMotion())return [];
 const push=direction==='push',fade=variant==='crossfade',duration=fade?260:200;
 const a=fade?[{transform:`translateX(${push?40:-40}px)`,opacity:0},{transform:'translateX(0)',opacity:1}]:[{transform:`translateX(${push?100:-30}%)`},{transform:'translateX(0)'}];
 const b=fade?[{transform:'translateX(0)',opacity:1,offset:0},{transform:`translateX(${push?-28:28}px)`,opacity:0,offset:.7},{transform:`translateX(${push?-28:28}px)`,opacity:0,offset:1}]:push?[{transform:'translateX(0)',opacity:1},{transform:'translateX(-30%)',opacity:0}]:[{transform:'translateX(0)'},{transform:'translateX(100%)'}];
 return [incoming?.animate(a,{duration,easing:EASE_NAV}),outgoing?.animate(b,{duration,easing:EASE_NAV})].filter(Boolean);
}
export class FollowController{
 /** @param {HTMLElement} viewport @param {HTMLElement} content @param {{onState?:(value:boolean)=>void,onLayout?:()=>void,active?:boolean,initialized?:boolean,autoFollow?:boolean}} [options] */
 constructor(viewport,content,{onState,onLayout,active=true,initialized=true,autoFollow=true}={}){this.enabled=active;this.initialized=initialized;this.autoFollow=autoFollow;this.onLayout=onLayout;this.el=viewport;this.content=content;this.onState=onState;this.motion=null;this.frame=0;this.writing=false;this.pinned=true;this.anchor=null;this.lastInput=-Infinity;this.pendingFollow=false;this.held=false;this.closed=false;
  this.onInput=e=>{if(!this.enabled||!this.initialized)return;if(e.type==='keydown'&&!['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(e.key))return;this.lastInput=performance.now();this.pendingWriteTop=null;this.cancel();if(e.type==='wheel'&&e.deltaY<0||e.type==='keydown'&&['ArrowUp','PageUp','Home'].includes(e.key)){this.pinned=false;this.onState?.(false);}this.capture();};
  this.onScroll=()=>{if(this.writing||this.closed||!this.enabled||!this.initialized)return;if(this.pendingWriteTop!=null&&Math.abs(this.el.scrollTop-this.pendingWriteTop)<1)return;this.pendingWriteTop=null;if(!this.motion){this.pinned=this.bottomDistance()<=motionConstants.nearBottom;this.capture();this.onState?.(this.pinned);}};
  this.onPointerDown=()=>{this.held=true;this.onInput({type:'pointerdown'});};
  this.onPointerUp=()=>{this.held=false;if(this.pendingFollow)this.scheduleQuiet();};
  this.onVisibility=()=>{if(document.hidden)this.cancel();else this.onResize();};
  viewport.addEventListener('wheel',this.onInput,{passive:true});viewport.addEventListener('touchstart',this.onInput,{passive:true});viewport.addEventListener('keydown',this.onInput);viewport.addEventListener('pointerdown',this.onPointerDown);window.addEventListener('pointerup',this.onPointerUp);window.addEventListener('pointercancel',this.onPointerUp);window.addEventListener('blur',this.onPointerUp);document.addEventListener('visibilitychange',this.onVisibility);viewport.addEventListener('scroll',this.onScroll,{passive:true});
  this.resize=new ResizeObserver(()=>{this.onLayout?.();this.onResize();});this.resize.observe(content);this.resize.observe(viewport);
 }
 bottom(){return Math.max(0,this.el.scrollHeight-this.el.clientHeight)}
 bottomDistance(){return this.bottom()-this.el.scrollTop}
 capture(){
  // At the live tail the bottom is the anchor. Measuring every historical row
  // after each viewport resize forces layout throughout composer collapse.
  // Detaching via wheel/scroll establishes a message anchor in those handlers.
  if(this.pinned){this.anchor=null;return;}
  const r=this.el.getBoundingClientRect(),row=[...this.content.querySelectorAll('[data-message]')].find(node=>node.getBoundingClientRect().bottom>r.top+1);this.anchor=row?{id:row.dataset.message,offset:row.getBoundingClientRect().top-r.top}:null;
 }
 write(top){this.writing=true;this.el.scrollTop=top;this.pendingWriteTop=this.el.scrollTop;this.writing=false;}
 setActive(active){this.enabled=active;if(!active)this.cancel();}
 restore(top=this.bottom()){if(this.closed||!this.enabled)return false;this.initialized=true;this.lastInput=-Infinity;this.immediate(top);return true;}
 contentChanged(){if(this.closed||!this.enabled||!this.initialized)return;if(this.pinned)this.pendingFollow=true;this.onResize();}
 immediate(top=this.bottom()){if(this.closed||!this.enabled||!this.initialized)return;this.cancel();this.write(top);this.pinned=this.bottomDistance()<=motionConstants.nearBottom;this.capture();this.onState?.(this.pinned);}
 follow(target=this.bottom()){if(this.closed||!this.enabled||!this.initialized||document.hidden)return;if(prefersReducedMotion()){this.immediate(target);return;}if(this.motion){this.motion.target=target;return;}this.motion={position:this.el.scrollTop,landed:this.el.scrollTop,velocity:0,target,last:performance.now()};this.frame=requestAnimationFrame(time=>this.tick(time));}
 tick(now){const s=this.motion;if(!s||this.closed)return;const dt=Math.min(Math.max(now-s.last,0),motionConstants.maxDt);s.last=now;const actual=this.el.scrollTop;if(Math.abs(actual-s.landed)>1)s.position=actual;const delta=s.target-s.position;if(Math.abs(delta)<1){this.motion=null;this.immediate(s.target);return;}
  const omega=motionConstants.omega,acceleration=omega*omega*delta-2*omega*s.velocity,direction=Math.sign(delta),velocity=Math.max(-motionConstants.maxVelocity,Math.min(motionConstants.maxVelocity,s.velocity+acceleration*dt)),minimum=Math.max(.25*dt,1),distance=Math.max(velocity*direction*dt,minimum),position=s.position+direction*distance;
  if(Math.sign(s.target-position)!==direction){s.position=s.target;s.velocity=0;}else{s.position=position;s.velocity=dt>0?direction*distance/dt:s.velocity;}
  if(Math.abs(s.target-s.position)<1){this.motion=null;this.immediate(s.target);return;}this.write(s.position);s.landed=this.el.scrollTop;this.frame=requestAnimationFrame(time=>this.tick(time));
 }
 cancel(){cancelAnimationFrame(this.frame);this.frame=0;this.motion=null;this.pendingFollow=false;clearTimeout(this.quiet);}
 scheduleQuiet(){clearTimeout(this.quiet);const wait=Math.max(0,motionConstants.inputWindow-(performance.now()-this.lastInput)+1);this.quiet=setTimeout(()=>{if(this.closed||!this.enabled||!this.initialized||this.held)return;if(this.pendingFollow&&this.pinned){this.pendingFollow=false;this.follow();}},wait);}
 onResize(){if(this.closed||!this.enabled||!this.initialized)return;if(this.pinned&&!this.autoFollow&&!this.motion&&!this.pendingFollow&&!this.held&&performance.now()-this.lastInput>=motionConstants.inputWindow){this.write(this.bottom());this.capture();return;}if(this.pinned&&(this.autoFollow||this.motion||this.pendingFollow)){if(this.held||performance.now()-this.lastInput<motionConstants.inputWindow){this.pendingFollow=true;this.scheduleQuiet();}else{this.pendingFollow=false;this.follow();}}else if(this.anchor){const row=[...this.content.querySelectorAll('[data-message]')].find(node=>node.dataset.message===this.anchor.id);if(row){const offset=row.getBoundingClientRect().top-this.el.getBoundingClientRect().top;this.write(this.el.scrollTop+offset-this.anchor.offset);}if(!this.autoFollow&&!this.motion&&!this.pendingFollow){this.pinned=this.bottomDistance()<=motionConstants.nearBottom;this.onState?.(this.pinned);}}}
 destroy(){if(this.closed)return;this.closed=true;this.cancel();this.resize.disconnect();this.el.removeEventListener('wheel',this.onInput);this.el.removeEventListener('touchstart',this.onInput);this.el.removeEventListener('keydown',this.onInput);this.el.removeEventListener('pointerdown',this.onPointerDown);this.el.removeEventListener('scroll',this.onScroll);window.removeEventListener('pointerup',this.onPointerUp);window.removeEventListener('pointercancel',this.onPointerUp);window.removeEventListener('blur',this.onPointerUp);document.removeEventListener('visibilitychange',this.onVisibility);}
}
let snapshotSequence=0;
/** Preserve SVG paint servers under unique IDs while removing duplicate HTML IDs. */
export function sanitizeSnapshotIds(root){
 const remap=new Map(),suffix=`-snapshot-${++snapshotSequence}`;
 for(const node of [root,...root.querySelectorAll('[id]')]){if(!node.id)continue;if(node.namespaceURI==='http://www.w3.org/2000/svg'){const id=node.id+suffix;remap.set(node.id,id);node.id=id;}else node.removeAttribute('id');}
 for(const node of [root,...root.querySelectorAll('*')]){node.removeAttribute('autofocus');for(const attribute of [...node.attributes]){let value=attribute.value;for(const [before,after] of remap){value=value.replaceAll(`url(#${before})`,`url(#${after})`);if(value===`#${before}`)value=`#${after}`;}if(value!==attribute.value)node.setAttribute(attribute.name,value);}}
 return root;
}
