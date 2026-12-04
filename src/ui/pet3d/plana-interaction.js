import { MathUtils, Matrix4, PropertyBinding, Quaternion, Vector3 } from 'three';
import { bindHair, stepHair } from './plana-hair-physics.js';

import { drivenAncestor, shoeMaterial } from './actor-rig.js';

const { clamp, smoothstep } = MathUtils;
const up = new Vector3(0, 1, 0);
const right = new Vector3(1, 0, 0);
const forward = new Vector3(0, 0, 1);
const emptyStrands = (items) => items.map(() => ({ points: [], previous: [], anchor: null }));

export function createPlanaInteraction(asset, pickupClip, { hangHeight = .355 } = {}) {
  const { avatarPhysics: config, avatarHumanoid: body } = asset.parser.json.asset.extras ?? {};
  if (!config || !pickupClip) return null;
  const frame = asset.scene;
  const lookup = new Map();
  let feet, hairMesh, tailoredCoat;
  frame.traverse((node) => {
    const index = asset.parser.associations.get(node)?.nodes;
    if (index !== undefined) lookup.set(index, node);
    if (node.name === 'Plana_TailoredCoat') tailoredCoat = node;
    if (shoeMaterial(node.material?.name)) feet = node;
    if (node.material?.name === 'mat_plana_Plana_Original_Hair_f3d' || node.name==='hr_braid') hairMesh = node;
  });
  const joint = (id) => lookup.get(id);
  const root = joint(config.root);
  if (!root || !feet?.isSkinnedMesh || !hairMesh?.isSkinnedMesh) return null;
  const position = (id) => frame.worldToLocal(joint(id).getWorldPosition(new Vector3()));
  const orientation = (id) => frame.getWorldQuaternion(new Quaternion()).invert()
    .multiply(joint(id).getWorldQuaternion(new Quaternion()));
  const access = {
    position, orientation,
    place(id, point, rotation) {
      const node = joint(id);
      node.position.copy(node.parent.worldToLocal(frame.localToWorld(point.clone())));
      node.quaternion.copy(node.parent.getWorldQuaternion(new Quaternion()).invert()
        .multiply(frame.getWorldQuaternion(new Quaternion())).multiply(rotation));
    },
  };
  frame.updateWorldMatrix(true, true);
  const bindPose = new Map([...lookup].filter(([, n]) => (n.isBone || n.name.startsWith('Motion_'))).map(([id, n]) =>
    [id, { position: n.position.clone(), quaternion: n.quaternion.clone() }]));
  const strands = config.hair.map(def => bindHair(def, orientation));
  const secondary = new Set([...config.coat.flat(), ...config.hair.flatMap(({ ids }) => ids)]);
  const restingForward = forward.clone().applyQuaternion(orientation(body.chest).invert());
  const arms = ['left', 'right'].flatMap(side => [
    [body[side + 'UpperArm'], body[side + 'LowerArm'], .072],
    [body[side + 'LowerArm'], body[side + 'Hand'], .078],
  ]);
  const feetBones = new Set([body.leftFoot, body.rightFoot]);
  const footVertices = [];
  const hairVertices = [];
  const { position: footSource, skinIndex: footSkin } = feet.geometry.attributes;
  for (let i = 0; i < footSource.count; i++) {
    if (footSource.getY(i) < .045 && feetBones.has(drivenAncestor(asset,feet.skeleton.bones[footSkin.getX(i)]))) footVertices.push(i);
  }
  const hairSource = hairMesh.geometry.attributes.position;
  for (let i = 0; i < hairSource.count; i++) {
    if (i % 3 === 0 && hairSource.getY(i) < .19) hairVertices.push(i);
  }
  const rootInModel = new Matrix4();
  const sampledVertex = new Vector3();
  function floorOf(mesh, vertices) {
    rootInModel.copy(frame.matrixWorld).invert().multiply(mesh.matrixWorld);
    let floor = Infinity;
    for (const i of vertices) {
      mesh.getVertexPosition(i, sampledVertex);
      floor = Math.min(floor, sampledVertex.applyMatrix4(rootInModel).y);
    }
    return floor;
  }

  const tracks = new Map();
  for (const track of pickupClip.tracks) {
    const { nodeName, propertyName } = PropertyBinding.parseTrackName(track.name);
    const node = frame.getObjectByName(nodeName);
    const id = asset.parser.associations.get(node)?.nodes;
    if (id === undefined || secondary.has(id)) continue;
    if (propertyName !== 'position' && propertyName !== 'quaternion') continue;
    const interpolant = track.createInterpolant();
    if (!tracks.has(id)) tracks.set(id, new Map());
    tracks.get(id).set(propertyName, interpolant);
  }
  if (!tracks.has(config.root) || !footVertices.length) return null;

  let strandState, lastBody, coatState, live = false, lift = null, floor = 0;
  const poseVector = new Vector3(), poseQuaternion = new Quaternion();
  function resetPhysics() {
    strandState = emptyStrands(strands);
    lastBody = null;
    coatState = config.coat.map(chain => chain.map(() => ({ pitch: 0, flap: 0, vPitch: 0, vFlap: 0 })));
    live = false;
  }
  resetPhysics();

  function moveCloth(dt, hips, chestAxis) {
    const velocity = lastBody ? hips.clone().sub(lastBody.hips).divideScalar(dt) : new Vector3();
    const acceleration = lastBody ? velocity.clone().sub(lastBody.velocity).divideScalar(dt) : new Vector3();
    lastBody = { hips, velocity };
    const pitch = Math.atan2(-chestAxis.y, chestAxis.z);
    for (const [side, chain] of config.coat.entries()) {
      const sign = side === 0 ? 1 : -1;
      const knee = position(body[(side === 0 ? 'left' : 'right') + 'LowerLeg']);
      const clearance = clamp((knee.z - hips.z - .13) * .90, 0, .125);
      chain.forEach((id, i) => {
        const state = coatState[side][i];
        const goalPitch = clamp(-.022 * acceleration.z - .006 * acceleration.y + pitch * .26, -.17, .17);
        const goalFlap = sign * clamp(clearance + .023 * Math.abs(acceleration.x), 0, .16);
        const steps = Math.max(1, Math.ceil(dt * 120));
        const step = dt / steps;
        const strength = i === 0 ? 245 : 170;
        for (let j = 0; j < steps; j++) {
          state.vPitch += ((goalPitch - state.pitch) * strength - 17 * state.vPitch) * step;
          state.vFlap += ((goalFlap - state.flap) * strength - 16 * state.vFlap) * step;
          state.pitch += state.vPitch * step;
          state.flap += state.vFlap * step;
        }
        const node = joint(id);
        node.quaternion.copy(bindPose.get(id).quaternion);
        const rotation = new Quaternion().setFromAxisAngle(right, state.pitch)
          .multiply(new Quaternion().setFromAxisAngle(forward, state.flap));
        access.place(id, position(id), rotation.multiply(orientation(id)));
      });
    }
  }

  function stepPhysics(delta) {
    if (delta <= 0) return;
    const dt = clamp(delta, 1 / 180, .045);
    frame.updateMatrixWorld(true);
    const hips = position(body.hips), chest = position(body.chest);
    const chestAxis = restingForward.clone().applyQuaternion(orientation(body.chest));
    moveCloth(dt, hips, chestAxis);
    const state = { chest, hips, chestAxis, arms: arms.map(([a, b, radius]) => [position(a), position(b), radius]) };
    strands.forEach((strand, lane) => stepHair(strand, strandState[lane], state, access, dt, lane));
    frame.updateMatrixWorld(true);
    const bottom = floorOf(hairMesh, hairVertices);
    if (bottom < .013) {
      for (const { ids } of strands) {
        const id = ids.at(-2);
        access.place(id, position(id).addScaledVector(up, .013 - bottom), orientation(id));
      }
    }
    live = true;
  }

  function stopPhysics() {
    if (live) {
      for (const id of secondary) {
        joint(id).position.copy(bindPose.get(id).position);
        joint(id).quaternion.copy(bindPose.get(id).quaternion);
      }
    }
    resetPhysics();
  }

  function start(clientY) {
    if (lift) {
      if (lift.held) return false;
      lift.held = true;
      lift.origin = clientY;
      lift.target = hangHeight;
      lift.recovery = 0;
      return true;
    }
    frame.updateMatrixWorld(true);
    const saved = new Map([...bindPose.keys()].map(id => {
      const { position, quaternion } = joint(id);
      return [id, { position: position.clone(), quaternion: quaternion.clone() }];
    }));
    const startingHeight = clamp(floorOf(feet, footVertices), 0, .48);
    resetPhysics();
    lift = { held: true, saved, hem: tailoredCoat?.morphTargetInfluences?.slice(), height: startingHeight, velocity: 0, target: hangHeight, origin: clientY,
      phase: 0, elapsed: 0, recovery: 0, falling: 0 };
    floor = startingHeight;
    return true;
  }

  function move(clientY) {
    if (lift?.held) lift.target = clamp(hangHeight + (lift.origin - clientY) * .0013, .18, .46);
  }

  function release() {
    if (!lift?.held) return;
    lift.held = false;
    lift.velocity = Math.min(0, lift.velocity);
    lift.falling = 0;
    lift.recovery = 0;

  }

  function end() {
    if (!lift) return;
    for (const [id, { position, quaternion }] of lift.saved) {
      joint(id).position.copy(position);
      joint(id).quaternion.copy(quaternion);
    }
    lift.hem?.forEach((w,i)=>{tailoredCoat.morphTargetInfluences[i]=w;});
    lift = null;
    resetPhysics();
  }

  function pose(phase, blend) {
    const seconds = phase * pickupClip.duration;
    lift.hem?.forEach((w,i)=>{tailoredCoat.morphTargetInfluences[i]=w*(1-blend);});
    for (const [id, reference] of bindPose) {
      if (secondary.has(id)) continue;
      const node = joint(id), snapshot = lift.saved.get(id), animated = tracks.get(id);
      const translation = animated?.get('position');
      const rotation = animated?.get('quaternion');
      if (translation) poseVector.fromArray(translation.evaluate(seconds));
      else poseVector.copy(reference.position);
      if (rotation) poseQuaternion.fromArray(rotation.evaluate(seconds));
      else poseQuaternion.copy(reference.quaternion);
      node.position.copy(snapshot.position).lerp(poseVector, blend);
      node.quaternion.copy(snapshot.quaternion).slerp(poseQuaternion, blend);
    }
    frame.updateMatrixWorld(true);
    const sole = floorOf(feet, footVertices);
    root.position.y += lift.height - sole;
    floor = lift.height;
    frame.updateMatrixWorld(true);
  }

  function update(delta) {
    if (!lift) return false;
    const dt = clamp(delta, 0, .05);
    lift.elapsed += dt;
    lift.phase = (lift.phase + dt / pickupClip.duration) % 1;
    if (lift.held) {
      // A critically damped rise keeps the model under the pointer without overshooting.
      const steps = Math.max(1, Math.ceil(dt * 120));
      const step = dt / steps;
      for (let j = 0; j < steps; j++) {
        lift.velocity += ((lift.target - lift.height) * 240 - 27 * lift.velocity) * step;
        lift.height = clamp(lift.height + lift.velocity * step, 0, .48);
      }

    } else {
      lift.falling += dt;
      if (lift.height > 0) {
        lift.velocity -= 3.15 * dt;
        lift.height = Math.max(0, lift.height + lift.velocity * dt);
      }
      if (lift.height <= 0) {
        lift.height = 0;
        lift.recovery += dt;
      }

    }
    // Extend the feet on the descent; finish restoring the previous pose after contact.
    const descent = lift.held ? 1 : 1-.55*smoothstep(lift.falling,0,.33);
    const blend = smoothstep(lift.elapsed, 0, .16)*descent*(1-smoothstep(lift.recovery,0,.36));
    pose(lift.phase, blend);
    stepPhysics(dt);
    if (lift.recovery > .17) {
      const restore = smoothstep(lift.recovery, .17, .40);
      // Keep the trailing motion continuous as the previous clip takes over.
      for (const id of secondary) {
        joint(id).position.lerp(lift.saved.get(id).position, restore);
        joint(id).quaternion.slerp(lift.saved.get(id).quaternion, restore);
      }
    }
    if (lift.recovery >= .4) {
      end();
      return false;
    }
    return true;
  }

  return {
    start, move, release, end, update, stepPhysics, stopPhysics,
    get active() { return Boolean(lift); },
    get held() { return lift?.held === true; },
    get phase() { return lift?.phase ?? 0; },
    get floor() { return floor; },
    get state() { return lift ? lift.held ? 'held' : lift.height > 0 ? 'falling' : 'landing' : 'idle'; },
  };
}
