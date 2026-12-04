import * as T from 'three';
import {createEdgePeek} from './edge-peek.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {lightEnvironment} from './scene-lighting.js';
import {createBARenderer} from './ba-rendering.js';
import {createDailyProps} from './plana-daily-props.js';
import {createDesktopPetLook} from './desktop-pet-look.js';
import {bindDesktopPetGesture} from './desktop-pet-gesture.js';
import {createPlanaHitTest} from './plana-hit.js';
import {createHandWalk} from './plana-hand-walk.js';
import {createPlanaInteraction} from './plana-interaction.js';
import {createPlanaFace} from './plana-face.js';
import {createAronaFace} from './arona-face.js';
import {animationStateName,isSideState,isPersistentPetState,createPetMotionSelector} from '../../shared/pet-presentation.mjs';
import {emotionKey} from '../../avatar/cue.js';
import {resolveSunaCue} from '../../avatar/suna-plana.js';

const prefix='Plana_Personal_';
const bodyPresets=['Happy','Shy','Acknowledge','Inspect','Stretch','Yawn'];
const idlePool=['Idle','Listen','Sleeve','Breathe','Inspect','Acknowledge','Stretch','UmbrellaRest','UmbrellaCheck'];
const clamp=T.MathUtils.clamp;
function disposeTree(root,originals=[]){
  const mats=new Set(originals), textures=new Set(), geo=new Set(), skins=new Set();
  root.traverse(n=>{if(n.geometry)geo.add(n.geometry);if(n.material)[n.material].flat().forEach(m=>mats.add(m));if(n.skeleton)skins.add(n.skeleton)});
  for(const m of mats){for(const v of Object.values(m))if(v?.isTexture)textures.add(v);m.dispose()}
  for(const s of skins)s.dispose();for(const g of geo)g.dispose();
  for(const v of textures){v.dispose();v.source.data?.close?.()}
}
async function loadGLB(url,signal){
  const r=await fetch(url,{signal});if(!r.ok)throw Error('3D 素材读取失败');
  const manager=new T.LoadingManager();
  manager.setURLModifier(uri=>{if(!/^(blob:|data:)/.test(uri))throw Error('模型包含外部素材');return uri});
  const asset=await new GLTFLoader(manager).parseAsync(await r.arrayBuffer(),'');
  if(signal.aborted){disposeTree(asset.scene);signal.throwIfAborted()}return asset;
}
/** @param {HTMLCanvasElement} canvas
 * @param {{actors: Array<any>, room?: any, signal: AbortSignal, reduced?: boolean, input: (id: string) => any, moveDesktopPet?: (x: number,y: number) => void, readDesktopPetPointer?: () => Promise<{x:number,y:number}|null>, onTouch?: (part: 'head'|'hand'|'body') => void, onDoubleTap?: () => void, onCapabilities?: (value: any) => void}} options
 */
export async function createPetStage(canvas,{actors,room,signal,reduced=false,input,moveDesktopPet,readDesktopPetPointer,onTouch,onDoubleTap,onCapabilities}){
  const scene=new T.Scene(),camera=new T.PerspectiveCamera(room?41:32,1,.015,160);
  const renderer=new T.WebGLRenderer({canvas,alpha:true,antialias:false});
  renderer.setClearColor(0,0);renderer.setPixelRatio(Math.min(devicePixelRatio,1.5));
  const effects=createBARenderer(renderer,Boolean(room)),resources=[],cast=[],events=new AbortController();
  let roomLight,dead=false,controls,environment,socialClock=5,speaker=0,held,hasHalo=false;
  const render=()=>effects.render(scene,camera,hasHalo);
  function close(){if(dead)return;dead=true;events.abort();for(const fn of resources.reverse())fn();effects.dispose();renderer.dispose();renderer.forceContextLoss()}
  signal.addEventListener('abort',close,{once:true});
  const light=new T.HemisphereLight(0xfff8ea,0xb8dbe7,1.85);scene.add(light);
  const sun=new T.DirectionalLight(0xfff5e2,2);sun.position.set(-3,6,4);scene.add(sun);
  const target=new T.Vector3();
  function resize(w,h){
    camera.aspect=w/h;renderer.setSize(w,h,false);effects.resize(renderer.getPixelRatio());
    if(room){
      target.fromArray(room.target);const distance=new T.Vector3().fromArray(room.camera).sub(target);
      camera.position.copy(target).addScaledVector(distance,Math.max(1,.92/camera.aspect));
    }else{
      const size=cast[0]?.size??new T.Vector3(1,1.85,1),center=cast[0]?.center??new T.Vector3(0,.9,0);
      target.copy(center);const distance=Math.max(size.y*1.16,size.x*1.62/camera.aspect,size.z*1.3)/(2*Math.tan(camera.fov*Math.PI/360));
      camera.position.copy(target).add(new T.Vector3(.16,.13,1).normalize().multiplyScalar(distance));
    }
    camera.lookAt(target);if(controls){controls.target.copy(target);controls.update()}camera.updateProjectionMatrix();camera.updateMatrixWorld();render();
  }
  try{
    if(room){
      const bg=await loadGLB(room.url,signal);scene.add(bg.scene);scene.background=new T.Color(room.sky);
      scene.fog=new T.FogExp2(room.sky,.021);
      resources.push(()=>disposeTree(bg.scene));
      roomLight=lightEnvironment(renderer,scene,bg.scene,sun,light);
      if(roomLight){
        camera.far=roomLight.viewDistance;camera.updateProjectionMatrix();
        resources.push(()=>roomLight.dispose());
      }
      environment=new T.AnimationMixer(bg.scene);for(const clip of bg.animations)environment.clipAction(clip).play();
    }
    for(const slot of actors){
      const asset=await loadGLB(slot.url,signal), root=asset.scene, extras=asset.parser.json.asset.extras??{};
      const parent=new T.Group();scene.add(parent);parent.add(root);
      let originals=[];resources.push(()=>disposeTree(root,originals));
      const mountedUmbrella=root.getObjectByName('AvatarUmbrella');if(mountedUmbrella)mountedUmbrella.visible=false;
      const bounds=new T.Box3().setFromObject(root,true),size=bounds.getSize(new T.Vector3()),center=bounds.getCenter(new T.Vector3());
      const authored=Boolean(extras.avatarHumanoid && extras.avatarPhysics && asset.animations.some(c=>c.name===prefix+'MacBook'));
      const mixer=new T.AnimationMixer(root);
      const props=authored?createDailyProps(asset):null;
      const style=effects.applyMaterials(root,roomLight?.sunVector);originals=style.originals;
      if(roomLight)root.traverse(n=>{if(n.isMesh){n.castShadow=!n.layers.isEnabled(1);n.receiveShadow=true}});
      if(room&&!roomLight){
        const shadow=new T.Mesh(new T.PlaneGeometry(.86,.62),new T.ShaderMaterial({
          transparent:true,depthWrite:false,
          vertexShader:'varying vec2 uv0;void main(){uv0=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
          fragmentShader:'varying vec2 uv0;void main(){float d=length(uv0*2.-1.);gl_FragColor=vec4(.09,.19,.23,.23*(1.-smoothstep(.06,1.,d)));}'
        }));
        shadow.rotation.x=-Math.PI/2;shadow.position.set(.03,.004,.16);root.add(shadow);
      }hasHalo||=style.hasHalo;
      resources.push(()=>{mixer.stopAllAction();mixer.uncacheRoot(root)});
      const face=authored?(extras.avatarActor==='arona'?createAronaFace(asset):await createPlanaFace(asset)):null;
      if(signal.aborted){face?.dispose();signal.throwIfAborted()}
      if(face)resources.push(()=>face.dispose());
      const find=key=>asset.animations.find(c=>c.name===key)||asset.animations.find(c=>c.name===prefix+key)||asset.animations.find(c=>c.name.toLowerCase()===key.toLowerCase());
      const desktopPet=Boolean(moveDesktopPet && !room);
      const edge=desktopPet&&authored&&extras.avatarActor!=='arona'&&root.getObjectByName('plana_Butt_mesh_layer_1')?createEdgePeek(scene,parent,camera):null;
      edge?.bind(asset);
      const pickup=authored?createPlanaInteraction(asset,find('Pickup'),{hangHeight:desktopPet ? .115 : undefined}):null;
      const feet=authored?createHandWalk(asset):null;
      const probes={};
      if(authored)root.traverse(node=>{const id=asset.parser.associations.get(node)?.nodes;
        for(const key of ['head','leftHand','rightHand'])if(id===extras.avatarHumanoid[key])probes[key]=node;
      });
      const rawHit=authored?createPlanaHitTest(asset,camera,canvas,{wholeBody:desktopPet}):null;
      const ray=new T.Raycaster(),point=new T.Vector2();
      const hit=event=>{
        const part=rawHit?.(event);if(part)return part;
        if(!desktopPet)return;
        const rect=canvas.getBoundingClientRect();
        point.set((event.clientX-rect.left)/rect.width*2-1,1-(event.clientY-rect.top)/rect.height*2);
        ray.setFromCamera(point,camera);
        return ray.intersectObject(root,true).some(item=>item.object.visible)?'Pickup':undefined;
      };
      const umbrella=root.getObjectByName('AvatarUmbrella');
      const look=desktopPet&&!reduced&&probes.head&&readDesktopPetPointer
        ? createDesktopPetLook(probes.head,camera,readDesktopPetPointer)
        : null;
      function select(key,{restart=false,once=false}={}){const clip=find(key)??asset.animations.find(c=>/idle/i.test(c.name))??asset.animations[0];
        if(!clip)return;const next=mixer.clipAction(clip);if(a.action===next&&!restart)return;
        const transition=a.action&&a.action!==next;
        if(transition){
          if(reduced)a.action.stop();
          else {a.action.paused=false;a.action.fadeOut(.16)}
        }
        next.reset().setEffectiveWeight(1).setLoop(once?T.LoopOnce:T.LoopRepeat,once?1:Infinity);
        next.clampWhenFinished=once;
        next.play();if(transition&&!reduced)next.fadeIn(.16);a.action=next;
        if(umbrella)umbrella.visible=key.startsWith('Umbrella');
      }
      const a={slot,root,parent,probes,look,edge,find,size,center,mixer,props,face,pickup,feet,hit,select,action:null,until:0,lastIdle:'',state:'',social:null,presentationTime:0,selectPresentation:createPetMotionSelector()};
      if(desktopPet){
        const animations=asset.animations.map(clip=>({id:clip.name,label:animationStateName(clip.name)}));
        a.morphs=new Map();root.traverse(node=>{for(const [name,index] of Object.entries(node.morphTargetDictionary??{})){if(face||!/(?:blink|smile|happy|sad|angry|surpris|mouth|eye|brow|wink|neutral|joy|sorrow|shy|relax|瞳|目|眉|口|笑|怒|泣)/iu.test(name))continue;if(!a.morphs.has(name))a.morphs.set(name,[]);a.morphs.get(name).push({node,index});}});
        const faces=face?['neutral','happy','shy','sad','angry','surprised','confused','sleepy','rest']:[];
        onCapabilities?.({states:animations.filter(item=>isPersistentPetState(item.id)),animations,
          expressions:[...faces.map(id=>({id,label:id})),...[...a.morphs.keys()].map(id=>({id:'morph:'+id,label:id}))]});
      }
      if(desktopPet){
        const presets=bodyPresets.filter(key=>find(key));
        let nextPreset=0;
        bindDesktopPetGesture(canvas,{
          signal:events.signal,hit,moveWindow:moveDesktopPet,doubleTap:onDoubleTap,
          tap(part){
            onTouch?.(part==='HeadRub'?'head':part==='HoldHands'||part==='HoldRight'?'hand':'body');
            const key=part==='HeadRub'?'Headpat':part==='HoldHands'||part==='HoldRight'?(find(part)?part:'HoldHands'):presets[nextPreset++%presets.length];
            if(!key || !find(key))return;
            // Another deliberate click may interrupt a landing or a one-shot.
            look?.restore();a.pickup?.end();
            select(key,{restart:true,once:true});
            a.reactionTime=reduced ? .24 : a.action.getClip().duration;
            if(reduced)a.action.time=a.action.getClip().duration*.42;
          },
          lift(){
            a.edge?.set(0);a.reactionTime=0;a.windowDrag=true;canvas.dataset.petDragging='';
            look?.restore();
            if(!reduced)a.pickup?.end();
            if((reduced || !a.pickup?.start(0)) && find('Pickup')){
              select('Pickup',{restart:true});
              if(reduced)a.action.time=a.action.getClip().duration*.25;
            }
          },
          drop(){
            a.windowDrag=false;delete canvas.dataset.petDragging;a.pickup?.release();a.until=0;a.state='';
          }
        });
      }
      a.desktopPet=desktopPet;
      cast.push(a);select('Idle');mixer.update(0);
      // Interaction offsets and probes use model coordinates; place the whole actor afterwards.
      if(room){parent.position.fromArray(slot.position);parent.rotation.y=slot.yaw??0;parent.scale.setScalar(1.8/(size.y||1.8))}
    }
    function mood(a,dt){
      const s=input(a.slot.id)??{},key=emotionKey(s.emotion),cue=resolveSunaCue({state:key,expression:key});
      const presentation=s.presentation;
      if(a.edge){
        const direction=s.side==='st_side_left'?-1:s.side==='st_side_right'?1:0;
        const fallback=direction&&!a.find(s.side)?direction:0;
        if(a.edge.side!==fallback)a.edge.set(fallback);
        if(fallback){const state=presentation?.state&&a.find(presentation.state)?presentation.state:s.working&&a.find('MacBook')?'MacBook':'Idle';a.select(state);a.state='edge';return 'auto';}
      }
      a.presentationTime+=dt;
      const selected=a.desktopPet?a.selectPresentation(presentation,s.side,id=>Boolean(a.find(id)),a.presentationTime):null;
      if(selected){a.select(selected);a.state='manual';return presentation?.expression??'auto';}
      if(s.working){a.select('MacBook');a.state='working';return cue?.face??'auto'}
      const expressive=!['idle','neutral','calm'].includes(key);
      if(a.key!==key||a.state==='working'){
        a.key=key;a.expressionTime=expressive&&cue?.motion?(a.find(cue.motion.slice(prefix.length))?.duration??0):0;
      }
      if(a.expressionTime>0&&cue?.motion){
        a.select(cue.motion.slice(prefix.length));a.expressionTime-=dt;a.state='expression';a.social=null;return cue.face;
      }
      if(a.social){
        a.social.delay-=dt;
        if(a.social.delay<=0){a.social.time-=dt;if(a.social.time>0){a.select(a.social.key);return 'auto'}}
        if(a.social.time<=0){a.social=null;a.until=0}
      }
      if(a.state!=='idle')a.until=0;
      a.state='idle';a.until-=dt;
      if(a.until<=0){const pool=idlePool.filter(k=>k!==a.lastIdle&&(a.root.getObjectByName('AvatarUmbrella')||!k.startsWith('Umbrella')));
        const key=a.lastIdle?pool[Math.floor(Math.random()*pool.length)]:'Idle';a.lastIdle=key;a.select(key);a.until=(a.action?.getClip().duration??4)*(1+Math.floor(Math.random()*2))}
      return s.speaking?'speaking':cue?.face??'auto';
    }
    function release(event){
      if(!held||event?.pointerId!==undefined&&held.id!==event.pointerId)return;
      const {a,kind,id}=held;held=null;
      if(canvas.hasPointerCapture(id))canvas.releasePointerCapture(id);
      if(kind==='Pickup')a.pickup.release();
      else if(kind==='HoldHands'||kind==='HoldRight'){a.feet.release();a.settling=true}
      else {a.until=0;a.action.paused=false}
    }
    function down(e){
      if(held||e.button!==0||reduced)return;
      for(const a of cast){if(a.desktopPet||a.settling||a.pickup?.active)continue;
        const kind=a.hit?.(e);if(!kind)continue;
        if(kind==='Pickup'&&!a.pickup?.start(e.clientY))continue;
        held={id:e.pointerId,a,kind,x:e.clientX,y:e.clientY,stroke:0,travel:0};
        if(kind==='HoldHands'||kind==='HoldRight'){a.select(kind);a.feet.begin(kind==='HoldRight')}
        a.social=null;canvas.setPointerCapture(e.pointerId);e.preventDefault();e.stopImmediatePropagation();break;
      }
    }
    function move(e){
      if(!held||e.pointerId!==held.id)return;
      const {a,kind}=held,dx=e.clientX-held.x,dy=e.clientY-held.y;held.x=e.clientX;held.y=e.clientY;
      if(kind==='Pickup')return a.pickup.move(e.clientY);
      if(kind==='HeadRub'){held.travel+=Math.hypot(dx,dy);if(held.travel<4)return;
        a.select(kind);held.stroke=clamp(held.stroke+(dx-.3*dy)/44,-1,1);a.action.paused=true;
        a.action.time=((1+Math.asin(held.stroke)/(2*Math.PI))%1)*a.action.getClip().duration;
      }else{
        const angle=Math.atan2(camera.position.x-target.x,camera.position.z-target.z)-a.parent.rotation.y;
        const units=2*camera.position.distanceTo(target)*Math.tan(camera.fov*Math.PI/360)/(canvas.clientHeight*a.parent.scale.x);
        a.feet.pull((dx*Math.cos(angle)+dy*Math.sin(angle))*units,(-dx*Math.sin(angle)+dy*Math.cos(angle))*units);
      }
    }
    for(const [name,fn] of Object.entries({pointerdown:down,pointermove:move,pointerup:release,pointercancel:release,lostpointercapture:release}))canvas.addEventListener(name,fn,{signal:events.signal});
    window.addEventListener('blur',()=>release(),{signal:events.signal});
    if(room){
      controls=new OrbitControls(camera,canvas);controls.enablePan=false;controls.minDistance=2.8;controls.maxDistance=19;
      controls.maxPolarAngle=Math.PI*.489;controls.minPolarAngle=.23;controls.target.copy(target);
      controls.addEventListener('change',render);resources.push(()=>controls.dispose());
    }
    function frame(dt){
      if(dead)return;const elapsed=Math.min(.05,dt);dt=reduced?0:elapsed;
      environment?.update(dt);roomLight?.update(dt);socialClock-=dt;
      if(room&&socialClock<=0){
        const available=cast.every(a=>!input(a.slot.id)?.working&&!a.pickup?.active&&!a.settling&&!held);
        if(available&&cast.length===2){
          const pair=room.exchange[speaker%room.exchange.length];
          cast[speaker%2].social={key:pair[0],time:2.8,delay:0};cast[(speaker+1)%2].social={key:pair[1],time:3.0,delay:.48};speaker++;
        }
        socialClock=9+Math.random()*5;
      }
      for(const a of cast){
        if(room&&!a.settling&&held?.a!==a){
          const peer=cast.find(other=>other!==a), base=a.slot.yaw??0;
          const toward=peer&&a.social?Math.atan2(peer.parent.position.x-a.parent.position.x,peer.parent.position.z-a.parent.position.z):base;
          a.parent.rotation.y=T.MathUtils.damp(a.parent.rotation.y,base+clamp(toward-base,-.52,.52),3.8,dt);
        }
        a.edge?.restore();a.look?.restore();
        let expression='auto',clipName,time,duration;
        if(a.pickup?.active){
          if(a.pickup.update(dt)){clipName=prefix+'Pickup';duration=2.8;time=a.pickup.phase*duration}
          else a.until=0;
        }else{
          a.feet?.restore();
          if(a.reactionTime>0){
            a.reactionTime-=elapsed;
            if(a.reactionTime<=0){a.until=0;a.state=''}
          }else if(!a.windowDrag&&held?.a!==a&&!a.settling)expression=mood(a,dt);
          a.mixer.update(dt);
          if(a.settling||held?.a===a&&['HoldHands','HoldRight'].includes(held.kind)){
            if(a.feet.update(dt)){a.settling=false;a.until=0}
          }
        }
        clipName??=a.action?.getClip().name??'';duration??=a.action?.getClip().duration??1;time??=a.action?.time??0;
        a.props?.update(clipName,time,duration,held?.a===a?held.stroke:undefined,a.pickup?.floor);
        const presentation=input(a.slot.id)?.presentation;
        if(a.desktopPet&&presentation?.expression&&!presentation.expression.startsWith('morph:'))expression=presentation.expression;
        a.face?.update(expression,clipName,time,duration);a.faceKey=expression;
        if(a.desktopPet&&a.morphs){
          if(a.manualMorph)for(const {node,index} of a.morphs.get(a.manualMorph)??[])node.morphTargetInfluences[index]=0;
          a.manualMorph=presentation?.expression?.startsWith('morph:')?presentation.expression.slice(6):null;
          if(a.manualMorph)for(const {node,index} of a.morphs.get(a.manualMorph)??[])node.morphTargetInfluences[index]=1;
        }
        if(a.edge?.side){const rect=canvas.getBoundingClientRect(),edgeX=input(a.slot.id)?.edgeX;
          const boundary=Number.isFinite(edgeX)?clamp(2*(edgeX-rect.left)/rect.width-1,-1,1):a.edge.side;
          a.edge.update(clipName,0,a.props,Math.PI/6,boundary);
        }
        a.look?.update(dt,!a.windowDrag&&!a.pickup?.active&&!(a.reactionTime>0)&&a.state==='idle');
      }
      render();
    }
    resize(canvas.clientWidth||300,canvas.clientHeight||400);frame(0);
    function inspect(){
      function screenPoints(a){
        const rect=canvas.getBoundingClientRect();
        return Object.fromEntries(Object.entries(a.probes).map(([name,bone])=>{
          const v=bone.getWorldPosition(new T.Vector3());
          if(name==='head')v.y+=.2*a.parent.scale.y;
          v.project(camera);return [name,[rect.left+(1+v.x)*rect.width/2,rect.top+(1-v.y)*rect.height/2]];
        }));
      }
      return {room:room?.id??null,actors:cast.map(a=>({id:a.slot.id,motion:a.pickup?.active?'Pickup':a.action?.getClip().name,face:a.faceKey,
        edge:a.edge?{side:a.edge.side,rim:a.edge.rim,tabletVisible:Boolean(a.props?.tablet?.visible),stoolVisible:Boolean(a.props?.stool?.visible)}:null,hand:held?.a===a?held.kind:null,dragging:Boolean(a.windowDrag),headLook:a.look?.angles(),settling:Boolean(a.settling),position:a.root.position.toArray(),screen:screenPoints(a)}))};
    }
    return {resize,frame,render,inspect,dispose:close};
  }catch(error){close();throw error}
}
