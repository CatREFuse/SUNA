import { Raycaster, Vector2, Vector3 } from 'three';
import { drivenAncestor } from './actor-rig.js';
import { isHaloMesh } from './ba-rendering.js';

// Use the nearest visible surface. Bind-space coordinates stay attached to the
// same part even when the character sits, lies down, or borrows another pose.
export function createPlanaHitTest(asset, camera, canvas, { wholeBody = false } = {}) {
  const ray = new Raycaster(), pointer = new Vector2(), bind = new Vector3();
  const bones = asset.parser.json.asset.extras.avatarHumanoid;
  const candidates = [],palms=[];
  asset.scene.traverse(n=>{
    const id=asset.parser.associations.get(n)?.nodes;
    if(id===bones.leftHand||id===bones.rightHand)palms.push({node:n,kind:id===bones.leftHand?'HoldHands':'HoldRight'});
  });
  asset.scene.traverse(object => { if (object.isMesh) candidates.push(object); });
  return event => {
    const rect = canvas.getBoundingClientRect();
    pointer.set(2*(event.clientX-rect.left)/rect.width-1,1-2*(event.clientY-rect.top)/rect.height);
    camera.updateMatrixWorld();
    asset.scene.updateWorldMatrix(true,true);
    ray.setFromCamera(pointer,camera);
    const visible=candidates.filter(object=>{
      for (let n=object;n;n=n.parent) if(!n.visible || n.userData.pointerTransparent) return false;
      if(object.isSkinnedMesh) object.computeBoundingSphere();
      return !isHaloMesh(object) && object.material.opacity!==0;
    });
    const hit=ray.intersectObjects(visible,false)[0];
    // Small hands often sit just inside a flared cuff. Allow a fingertip-sized
    // contact area around the wrist, respecting the depth of the visible surface.
    const scale=asset.scene.getWorldScale(new Vector3()).x;
    const margin=2*Math.tan(camera.fov*Math.PI/360)/rect.height;
    for(const {node,kind} of palms){
      const palm=node.getWorldPosition(new Vector3()),depth=ray.ray.origin.distanceTo(palm);
      const radius=Math.min(.102*scale,Math.max(.056*scale,9*margin*depth));
      if(ray.ray.distanceToPoint(palm)<=radius&&(!hit||depth-hit.distance<.145*scale))return kind;
    }
    if(!hit?.object.isSkinnedMesh || !hit.face) return;
    const { object,face }=hit, {position,skinIndex}=object.geometry.attributes;
    const weights=hit.barycoord ?? {x:1/3,y:1/3,z:1/3};
    bind.set(0,0,0);
    const tri=[face.a,face.b,face.c], influence=[weights.x,weights.y,weights.z];
    for(let i=0;i<3;i++) bind.addScaledVector(new Vector3().fromBufferAttribute(position,tri[i]),influence[i]);
    const vertex=tri[influence.indexOf(Math.max(...influence))];
    const bone=object.skeleton.bones[skinIndex.getX(vertex)];
    const id=drivenAncestor(asset,bone);
    if(asset.parser.json.asset.extras.avatarActor==='arona'){
      if(id===bones.head)return 'HeadRub';
      if(id===bones.leftHand||id===bones.rightHand)return id===bones.leftHand?'HoldHands':'HoldRight';
      return 'Pickup';
    }
    if(id===bones.leftHand || id===bones.rightHand) return id===bones.leftHand?'HoldHands':'HoldRight';
    if(bind.y>=1.00 && (id===bones.head || bind.y>1.095)) return 'HeadRub';
    if(wholeBody) return 'Pickup';
    if(bind.y>.42 && bind.y<1.09 && !object.material.name.includes('Hair')) return 'Pickup';
  };
}
