import { MathUtils, Quaternion, Vector3 } from 'three';

const up = new Vector3(0, 1, 0);
const { lerp, smoothstep } = MathUtils;

export function bindHair(definition, orientation) {
  const { ids, points, damping, drift } = definition;
  const guide = points.map(point => new Vector3().fromArray(point));
  return {
    ids, guide, damping, drift,
    rotations: ids.map(orientation),
    lengths: guide.slice(1).map((point, i) => point.distanceTo(guide[i])),
    directions: guide.slice(1).map((point, i) => point.clone().sub(guide[i]).normalize()),
  };
}

function keepBehind(point, body, thickness) {
  if (point.y < .16) return;
  const { chest, hips } = body;
  if (point.y < chest.y + .25) {
    const shoulder = smoothstep(point.y, hips.y, chest.y + .10);
    const pelvis = smoothstep(point.y, .20, hips.y);
    const x = lerp(hips.x, chest.x, shoulder);
    const z = lerp(hips.z, chest.z, shoulder) - .043;
    const width = lerp(.38, .25, shoulder) + thickness;
    const depth = lerp(.24, .165, Math.max(shoulder, pelvis)) + thickness;
    const offset = (point.x - x) / width;
    if (Math.abs(offset) < 1) point.z = Math.min(point.z, z - depth * Math.sqrt(1 - offset * offset));
  }
  for (const [a, b, size] of body.arms ?? []) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = MathUtils.clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) /
      Math.max(1e-6, dx * dx + dy * dy), 0, 1);
    const radius = size + thickness * .65;
    const offset = (point.x - lerp(a.x, b.x, t)) ** 2 + (point.y - lerp(a.y, b.y, t)) ** 2;
    if (offset < radius ** 2) point.z = Math.min(point.z, lerp(a.z, b.z, t) - Math.sqrt(radius ** 2 - offset));
  }
}

export function stepHair(strand, state, body, access, duration, lane) {
  const steps = Math.max(1, Math.ceil(duration * 120 - 1e-6));
  const delta = duration / steps;
  const move = new Vector3(), strain = new Vector3(), direction = new Vector3();
  const twist = new Quaternion(), limited = new Quaternion();
  const tangentLimit = Math.PI * .34;
  const anchor = access.position(strand.ids[0]);
  const yaw = Math.atan2(body.chestAxis.x, body.chestAxis.z);
  const guide = strand.guide.map((point, i) => point.clone().sub(strand.guide[0])
    .applyAxisAngle(up, yaw * (1 - i / strand.guide.length) * .8).add(anchor));
  const { points, previous } = state;
  if (!state.anchor) {
    const initial = strand.ids.map(access.position);
    const end = strand.directions.at(-1).clone()
      .applyQuaternion(access.orientation(strand.ids.at(-1)).multiply(strand.rotations.at(-1).clone().invert()))
      .multiplyScalar(strand.lengths.at(-1)).add(initial.at(-1));
    [...initial, end].forEach((point, i) => {
      points[i] = point.clone();
      previous[i] = point.clone();
    });
    state.anchor = anchor.clone();
  }
  for (let step = 1; step <= steps; step++) {
    points[0].lerpVectors(state.anchor, anchor, step / steps);
    for (let i = 1; i < points.length; i++) {
      const point = points[i];
      const flexibility = i / (points.length - 1);
      move.copy(point).sub(previous[i]).multiplyScalar(strand.damping - .002 * i);
      previous[i].copy(point);
      point.add(move).addScaledVector(direction.copy(guide[i]).sub(point),
        delta * delta * lerp(175, 26, flexibility) * strand.drift);
      point.y -= lerp(3.1, 4, flexibility) * delta * delta;
    }
    for (let pass = 0; pass < 6; pass++) {
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        strain.copy(b).sub(a);
        const length = strain.length();
        const share = i === 1 ? 0 : .35;
        strain.multiplyScalar((length - strand.lengths[i - 1]) / Math.max(length, 1e-6));
        a.addScaledVector(strain, share);
        b.addScaledVector(strain, share - 1);
      }
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], point = points[i], restDirection = strand.directions[i - 1];
        keepBehind(point, body, Math.abs(lane - 2) < 2 ? .054 : .039);
        direction.copy(point).sub(a).normalize();
        const angle = restDirection.angleTo(direction);
        if (angle > tangentLimit) {
          twist.setFromUnitVectors(restDirection, direction);
          limited.identity().slerp(twist, tangentLimit / angle);
          direction.copy(restDirection).applyQuaternion(limited);
          point.copy(a).addScaledVector(direction, strand.lengths[i - 1]);
        }
      }
    }
  }
  state.anchor.copy(anchor);
  strand.ids.forEach((id, i) => {
    const tangent = direction.copy(points[i + 1]).sub(points[i]).normalize();
    const rotation = new Quaternion().setFromUnitVectors(strand.directions[i], tangent);
    access.place(id, points[i], rotation.multiply(strand.rotations[i]));
  });
}
