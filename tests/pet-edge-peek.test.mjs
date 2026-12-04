import test from 'node:test';
import assert from 'node:assert/strict';
import {Group,PerspectiveCamera,Vector3} from 'three';
import {createEdgePeek} from '../src/ui/pet3d/edge-peek.js';
function rig(){
 const scene=new Group(),figure=new Group(),root=new Group(),camera=new PerspectiveCamera(32,340/420,.01,100);figure.add(root);scene.add(figure);camera.position.set(0,1,4);camera.lookAt(0,1,0);camera.updateMatrixWorld();
 const joints={},ids={};let id=1;const node=(name,parent,p)=>{const n=new Group();n.name=name;n.position.fromArray(p);parent.add(n);joints[name]=n;ids[name]=id++;return n};
 node('head',root,[0,1.5,0]);for(const [limb,sign] of [['left',1],['right',-1]]){const upper=node(limb+'UpperArm',root,[.2*sign,1.25,0]),lower=node(limb+'LowerArm',upper,[.25*sign,0,0]);node(limb+'Hand',lower,[.25*sign,0,0]);}
 const assoc=new Map(Object.entries(joints).map(([name,n])=>[n,{nodes:ids[name]}]));scene.updateMatrixWorld(true);
 return {scene,figure,camera,joints,asset:{scene:root,parser:{json:{asset:{extras:{avatarHumanoid:ids}}},associations:assoc}}};
}
test('upstream edge pose mirrors and restores every manipulated joint without accumulating',()=>{
 const r=rig(),original=new Map(Object.values(r.joints).map(n=>[n,{q:n.quaternion.clone(),p:n.position.clone()}])),edge=createEdgePeek(r.scene,r.figure,r.camera);edge.bind(r.asset);
 for(const side of [-1,1]){
  edge.set(side);edge.update('Plana_Personal_Idle',0,undefined,Math.PI/6,side*.62);assert.equal(edge.rim,side*.62);assert.equal(edge.side,side);
  for(const n of Object.values(r.joints))assert.ok([...n.quaternion.toArray(),...n.position.toArray()].every(Number.isFinite));
  const first=r.joints.head.quaternion.clone();edge.restore();edge.update('Plana_Personal_Idle',0,undefined,Math.PI/6,side*.62);assert.ok(r.joints.head.quaternion.angleTo(first)<1e-7);
  edge.set(0);for(const [n,v] of original){assert.ok(n.quaternion.angleTo(v.q)<1e-7);assert.ok(n.position.distanceTo(v.p)<1e-7);}
 }
});
test('physical boundary inside the canvas determines hand targets rather than canvas side',()=>{
 const r=rig(),edge=createEdgePeek(r.scene,r.figure,r.camera);edge.bind(r.asset);edge.set(-1);edge.update('Plana_Personal_Idle',0,undefined,Math.PI/6,-.62);const near=r.joints.rightHand.getWorldPosition(new Vector3()).project(r.camera).x;
 edge.restore();edge.update('Plana_Personal_Idle',0,undefined,Math.PI/6,-1);const outer=r.joints.rightHand.getWorldPosition(new Vector3()).project(r.camera).x;
 assert.ok(near>outer+.2);edge.set(0);
});
