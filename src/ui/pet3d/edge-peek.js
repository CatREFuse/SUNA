import {Group, Matrix4, Vector3, Quaternion} from 'three';

// Pose the parent in camera space. The mixer and the attached props keep their
// original local transforms, including which hand operates the tablet.
// Per-shoulder reach depth, elbow bend direction and grip height. The SM64
// shoulder pivots are asymmetric, so each side of the viewport is fitted separately.
const gripPoses = {
  '-1': {left:[0.323,-0.108,0.71,-0.046,-0.008],right:[0.245,0.413,0.788,-0.137,0.04]},
  '1': {left:[0.247,0.65,0.35,-0.561,0.03],right:[0.283,-0.969,0.036,0.628,0.05]},
};
export function createEdgePeek(scene, figure, camera) {
  const frame = new Group(), point = new Vector3(), dest = new Vector3();
  scene.add(frame);
  frame.add(figure);
  let bones = {}, saved = [], side = 0, rim = 0;
  function restore() {
    for (const [bone,q,p] of saved) {
      bone.quaternion.copy(q);
      if(p) bone.position.copy(p);
    }
    saved = [];
  }
  function bind(asset) {
    bones = {};
    const ids = asset.parser.json.asset.extras.avatarHumanoid;
    asset.scene.traverse(node => {
      const id = asset.parser.associations.get(node)?.nodes;
      for (const [name,index] of Object.entries(ids)) if (id === index) bones[name] = node;
    });
  }
  function set(direction) {
    restore();
    side = direction;
    frame.rotation.set(0,0,0);
    frame.position.set(0,0,0);
    frame.updateMatrixWorld(true);
  }
  function hold(limb, height) {
    const joints = ['LowerArm','UpperArm'].map(part => bones[limb+part]);
    const hand = bones[limb+'Hand'];
    if (!hand || joints.some(joint => !joint)) return;
    for (const joint of joints) saved.push([joint,joint.quaternion.clone(),joint===joints[1]?joint.position.clone():null]);
    // Bring the knuckles in front of the coat. Targeting the wrist at its
    // resting depth buries the palm inside the wide cuff or chest.
    const [lower,upper]=joints;
    // Protract the shoulder towards the grip before bending the elbow.
    const shoulder=upper.getWorldPosition(new Vector3());
    const opposite=bones[(limb==='left'?'right':'left')+'UpperArm'];
    const lateral=shoulder.clone().sub(opposite.getWorldPosition(new Vector3())).normalize();
    shoulder.addScaledVector(lateral,.055*figure.scale.x)
      .addScaledVector(camera.getWorldDirection(new Vector3()),-.064*figure.scale.x);
    upper.position.copy(upper.parent.worldToLocal(shoulder.clone()));
    const elbow=lower.getWorldPosition(new Vector3());
    const wrist=hand.getWorldPosition(new Vector3());
    const a=shoulder.distanceTo(elbow), b=elbow.distanceTo(wrist);
    const cameraShoulder=camera.worldToLocal(shoulder.clone());
    const reach=(a+b)*.994;
    const [depthOffset,bendX,bendY,bendZ,heightOffset]=gripPoses[side][limb];
    const front=depthOffset*figure.scale.x;
    const depth=-cameraShoulder.z-front;
    const halfHeight=depth*Math.tan(camera.fov*Math.PI/360);
    const x=rim*halfHeight*camera.aspect+side*.018*figure.scale.x;
    const dy=Math.sqrt(Math.max(0,reach*reach-front*front-(x-cameraShoulder.x)**2));
    const y=Math.max(cameraShoulder.y-dy,Math.min(cameraShoulder.y+dy,(height+heightOffset)*halfHeight));
    const target=camera.localToWorld(new Vector3(x,y,-depth));
    const line=target.clone().sub(shoulder);
    const length=Math.min(reach,line.length());
    line.normalize();
    const along=(a*a-b*b+length*length)/(2*length);
    const pole=new Vector3(side*bendX,bendY,bendZ).applyQuaternion(camera.quaternion);
    pole.addScaledVector(line,-pole.dot(line)).normalize();
    const bend=shoulder.clone().addScaledVector(line,along)
      .addScaledVector(pole,Math.sqrt(Math.max(0,a*a-along*along)));
    function aim(joint,child,goal) {
      const from=joint.worldToLocal(child.getWorldPosition(new Vector3())).normalize();
      const to=joint.worldToLocal(goal.clone()).normalize();
      joint.quaternion.multiply(new Quaternion().setFromUnitVectors(from,to));
    }
    aim(upper,lower,bend);
    aim(lower,hand,target);
    // The rigid SM64 mittens extend along local +X. Their palm normals
    // have opposite signs because the left and right meshes are mirrored.
    const fingers=new Vector3(-side, height>-.2 ? -.32 : -.16, .52).normalize();
    // Preserve the cuff opening: the hand can bend at the wrist but must
    // extend out of the sleeve rather than folding back through its shell.
    const forearm=hand.getWorldPosition(new Vector3()).sub(lower.getWorldPosition(new Vector3()))
      .normalize().applyQuaternion(camera.quaternion.clone().invert());
    const alignment=fingers.dot(forearm);
    if(alignment<.35) fingers.addScaledVector(forearm,-alignment).normalize()
      .multiplyScalar(Math.sqrt(1-.35**2)).addScaledVector(forearm,.35);
    // Both mittens have their thumb on the local -Y edge; the right mesh
    // mirrors Z, not Y. Align that thumb edge upward on either screen rim.
    const across=new Vector3(0,-1,-.26);
    across.addScaledVector(fingers,-across.dot(fingers)).normalize();
    const normal=new Vector3().crossVectors(fingers,across);
    const orientation=new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(fingers,across,normal));
    saved.push([hand,hand.quaternion.clone()]);
    hand.quaternion.copy(hand.parent.getWorldQuaternion(new Quaternion()).invert())
      .multiply(camera.quaternion).multiply(orientation);
  }
  function update(clip,rub,props,lean=Math.PI/6,boundary=side) {
    rim=boundary;
    if(!side || !bones.head) return;
    const gripping=/^(Plana_Personal_Idle|Stand_Idle|Cafe_Idle)$/.test(clip);
    frame.rotation.order="ZXY";
    frame.rotation.y=gripping ? side*.78 : 0;
    frame.rotation.z = side * (lean + .045*rub);
    frame.position.set(0,0,0);
    frame.updateMatrixWorld(true);
    camera.updateMatrixWorld();
    // Counter-roll in world space so the neck retains the clip's nod and gaze.
    const head=bones.head;
    saved.push([head,head.quaternion.clone()]);
    const parentQ=head.parent.getWorldQuaternion(new Quaternion());
    const counter=new Quaternion().setFromAxisAngle(new Vector3(0,0,1),-frame.rotation.z*.85 + (gripping ? side*Math.PI/36 : 0));
    if(gripping) counter.premultiply(new Quaternion().setFromAxisAngle(new Vector3(0,1,0),-side*.65));
    head.quaternion.premultiply(parentQ.clone().invert().multiply(counter).multiply(parentQ));
    bones.head.getWorldPosition(point);
    dest.copy(point).project(camera);
    // A more upright torso moves the far shoulder away from the rim.
    const reachAllowance = gripping ? Math.max(0, Math.PI/6 - lean) * .16 : 0;
    dest.x = rim-side*Math.min(gripping ? .39 : .46,(gripping ? .28 : .32)/camera.aspect)+side*reachAllowance;
    dest.y = -.04;
    dest.unproject(camera);
    frame.position.copy(dest.sub(point));
    frame.updateMatrixWorld(true);
    const device=props?.edgeDevice;
    if(device) {
      // Crop at the device midpoint, keeping both hands and the prop in the same pose.
      device.getWorldPosition(point);
      dest.copy(point).project(camera);
      dest.x=rim;
      frame.position.add(dest.unproject(camera).sub(point));
      frame.updateMatrixWorld(true);
      props.stool.visible=false;
    }
    if (gripping) {
      hold(side>0?'left':'right',-.09);
      hold(side>0?'right':'left',-.31);
    }
  }
  return {bind,set,restore,update,get side(){return side;},get rim(){return rim;}};
}
