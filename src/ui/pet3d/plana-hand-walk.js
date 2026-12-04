import { MathUtils, Quaternion, Vector3 } from 'three';

import { drivenAncestor, shoeMaterial } from './actor-rig.js';

const up = new Vector3(0,1,0);
const forward = new Vector3(0,0,1);
const pitchAxis = new Vector3(1,0,0);
const rollAxis = new Vector3(0,0,1);
const ease = t => t*t*(3-2*t);

// Footprints are stored in stage space; the rig is solved in character space after
// the hand-holding clip is sampled. The stance shoe never inherits body translation.
export function createHandWalk(asset) {
  const frame=asset.scene, config=asset.parser.json.asset.extras;
  const byId=new Map();
  let shoeMesh;
  frame.traverse(n=>{
    const id=asset.parser.associations.get(n)?.nodes;
    if(id!==undefined)byId.set(id,n);
    if(shoeMaterial(n.material?.name))shoeMesh=n;
  });
  const bone=name=>byId.get(config.avatarHumanoid[name]);
  const point=n=>frame.worldToLocal(n.getWorldPosition(new Vector3()));
  const basis=()=>frame.getWorldQuaternion(new Quaternion());
  const rotation=n=>basis().invert().multiply(n.getWorldQuaternion(new Quaternion()));
  function orient(n,q) {
    n.quaternion.copy(n.parent.getWorldQuaternion(new Quaternion()).invert().multiply(basis()).multiply(q));
  }
  function aim(n,tip,goal) {
    const pivot=point(n);
    const correction=new Quaternion().setFromUnitVectors(point(tip).sub(pivot).normalize(),goal.clone().sub(pivot).normalize());
    orient(n,correction.multiply(rotation(n)));
  }
  const root=byId.get(config.avatarPhysics.root);
  const legs=['left','right'].map(side=>{
    const hip=bone(side+'UpperLeg'), knee=bone(side+'LowerLeg'), shoe=bone(side+'Foot');
    const rest=point(shoe), vertex=new Vector3();
    const skin=shoeMesh.geometry.attributes.skinIndex;
    let sole=Infinity;
    for(let i=0;i<skin.count;i++){
      if(drivenAncestor(asset,shoeMesh.skeleton.bones[skin.getX(i)])!==config.avatarHumanoid[side+'Foot'])continue;
      shoeMesh.getVertexPosition(i,vertex);
      sole=Math.min(sole,frame.worldToLocal(shoeMesh.localToWorld(vertex)).y);
    }
    rest.y-=sole;
    return {hip,knee,shoe,rest,flat:rotation(shoe),a:point(hip).distanceTo(point(knee)),
      b:point(knee).distanceTo(point(shoe)),offset:new Vector3()};
  });
  const head=bone('head'), headForward=forward.clone().applyQuaternion(rotation(head).invert());
  const panels=config.avatarPhysics.coat.map(chain=>chain.map(id=>byId.get(id)));
  const locks=config.avatarPhysics.hair.map(lane=>byId.get(lane.ids[1]));
  const controlled=[root,head,...legs.flatMap(l=>[l.hip,l.knee,l.shoe]),...panels.flat(),...locks];
  const baseline=controlled.map(n=>({n,p:new Vector3(),q:new Quaternion()}));
  const origin=new Vector3(), target=new Vector3(), center=new Vector3();
  let step,next=0,released=false,saved=false,age=0,quiet=0,heldHand;
  function restore() {
    if(!saved)return;
    for(const {n,p,q} of baseline){n.position.copy(p);n.quaternion.copy(q);}
    saved=false;
  }
  function begin(right) {
    restore();
    heldHand=bone(right?'rightHand':'leftHand');
    origin.copy(frame.position); target.set(0,0,0);center.set(0,0,0);
    legs.forEach(l=>l.offset.set(0,0,0));
    step=null;released=false;next=right?1:0;age=quiet=0;
  }
  function pull(dx,dz) {
    if(released)return;
    target.x=MathUtils.clamp(origin.x+target.x+dx,-.91,.91)-origin.x;
    target.z=MathUtils.clamp(origin.z+target.z+dz,-.72,.72)-origin.z;
  }
  function release() {
    released=true;quiet=0;
    // Finish the committed footfall, then bring the other shoe into that stance.
    target.copy(step ? step.to : center);
  }
  function chooseStep() {
    const gaps=legs.map(l=>target.clone().sub(l.offset));
    const threshold=released ? .001 : .012;
    if(gaps.every(g=>g.length()<threshold))return;
    let which=next;
    if(Math.abs(gaps[0].length()-gaps[1].length())>.018) which=gaps[0].length()>gaps[1].length()?0:1;
    else if(Math.abs(gaps[0].x)>.035) which=gaps[0].x>0?0:1;
    if(gaps[which].length()<threshold)which=1-which;
    const from=legs[which].offset.clone(), delta=gaps[which].clampLength(0,.155);
    step={which,from,to:from.clone().add(delta),t:0,duration:.16+.65*delta.length(),
      height:Math.min(.052,.009+.27*delta.length())};
    next=1-which;
  }
  function placeLeg(l,goal) {
    const pivot=point(l.hip), axis=goal.clone().sub(pivot);
    const length=MathUtils.clamp(axis.length(),Math.abs(l.a-l.b)+1e-5,l.a+l.b-.00001);
    axis.normalize();
    const along=(l.a*l.a-l.b*l.b+length*length)/(2*length);
    const pole=forward.clone().addScaledVector(axis,-forward.dot(axis)).normalize();
    const knee=pivot.clone().addScaledVector(axis,along).addScaledVector(pole,Math.sqrt(Math.max(0,l.a*l.a-along*along)));
    aim(l.hip,l.knee,knee);aim(l.knee,l.shoe,goal);orient(l.shoe,l.flat.clone());
  }
  function update(dt) {
    age+=dt;
    if(age<.17)return false; // allow seated or borrowed poses to blend to standing
    if(!step)chooseStep();
    let lift=0, side=0, dx=0, dz=0;
    if(step) {
      step.t=Math.min(1,step.t+dt/step.duration);
      const t=step.t, swing=Math.sin(t*Math.PI)**2;
      legs[step.which].offset.lerpVectors(step.from,step.to,ease(t));
      lift=step.height*swing;side=step.which===0?1:-1;
      dx=(step.to.x-step.from.x)*swing; dz=(step.to.z-step.from.z)*swing;
    }
    center.addVectors(legs[0].offset,legs[1].offset).multiplyScalar(.5);
    frame.position.copy(origin).add(center);
    for(const state of baseline){state.p.copy(state.n.position);state.q.copy(state.n.quaternion);}
    saved=true;
    const goals=legs.map((l,i)=>{
      const goal=l.rest.clone().add(l.offset).sub(center);
      if(i===step?.which)goal.y+=lift;
      return goal;
    });
    // Shift onto the support leg and leave enough knee flexion for the longest reach.
    root.position.x-=side*lift*.12;
    let lower=lift*.17;
    legs.forEach((l,i)=>{
      const h=point(l.hip),g=goals[i],span=l.a+l.b-.00003;
      const rise=Math.sqrt(Math.max(0,span*span-(h.x-g.x)**2-(h.z-g.z)**2));
      lower=Math.max(lower,h.y-g.y-rise);
    });
    root.position.y-=lower;
    legs.forEach((l,i)=>placeLeg(l,goals[i]));
    const gaze=point(heldHand).sub(point(head));
    const yaw=MathUtils.clamp(Math.atan2(gaze.x,gaze.z),-.76,.76);
    const pitch=MathUtils.clamp(Math.atan2(-gaze.y,Math.hypot(gaze.x,gaze.z)),0,.49);
    const desired=forward.clone().applyAxisAngle(pitchAxis,pitch).applyAxisAngle(up,yaw);
    const q=rotation(head);
    const follow=new Quaternion().setFromUnitVectors(headForward.clone().applyQuaternion(q),desired);
    orient(head,new Quaternion().slerp(follow,.72).multiply(q));
    panels.forEach((chain,i)=>chain.forEach((n,j)=>{
      const flare=(i===0?1:-1)*lift*(j ? .22 : .40);
      orient(n,new Quaternion().setFromAxisAngle(rollAxis,flare+dx*.14)
        .multiply(new Quaternion().setFromAxisAngle(pitchAxis,-dz*.29)).multiply(rotation(n)));
    }));
    for(const n of locks)orient(n,new Quaternion().setFromAxisAngle(rollAxis,dx*.14)
      .multiply(new Quaternion().setFromAxisAngle(pitchAxis,-dz*.13)).multiply(rotation(n)));
    if(step?.t===1)step=null;
    if(released && !step && legs.every(l=>l.offset.distanceTo(target)<.001))quiet+=dt;
    return released && quiet>=.10;
  }
  return {begin,pull,release,restore,update};
}
