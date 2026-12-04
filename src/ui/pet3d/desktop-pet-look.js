import { MathUtils, Quaternion, Vector3 } from 'three';

export function createDesktopPetLook(head, camera, readPointer) {
  const original = new Quaternion(), parentFromCamera = new Quaternion();
  const turn = new Quaternion(), tilt = new Quaternion();
  const up = new Vector3(), right = new Vector3();
  let point, applied = false, waiting = false, untilSample = 0;
  let yaw = 0, pitch = 0;

  function restore() {
    if (applied) head.quaternion.copy(original);
    applied = false;
  }

  function update(dt, enabled) {
    if (!enabled) {
      yaw = 0;
      pitch = 0;
      untilSample = 0;
      return;
    }
    untilSample -= dt;
    if (untilSample <= 0 && !waiting) {
      untilSample = .05;
      waiting = true;
      readPointer().then(value => { point = value }, () => { point = undefined })
        .finally(() => { waiting = false });
    }
    if (!point) return;
    yaw = MathUtils.damp(yaw, MathUtils.clamp((point.x - .5) * .72, -.35, .35), 10, dt);
    pitch = MathUtils.damp(pitch, MathUtils.clamp((point.y - .34) * .50, -.22, .22), 10, dt);

    // Camera-relative directions keep screen left/right correct regardless of
    // the model's head bind axes and current body animation.
    original.copy(head.quaternion);
    head.parent.getWorldQuaternion(parentFromCamera).invert().multiply(camera.quaternion);
    up.set(0, 1, 0).applyQuaternion(parentFromCamera);
    right.set(1, 0, 0).applyQuaternion(parentFromCamera);
    turn.setFromAxisAngle(up, yaw);
    tilt.setFromAxisAngle(right, pitch);
    head.quaternion.premultiply(turn.multiply(tilt));
    applied = true;
  }

  return { restore, update, angles: () => [yaw, pitch] };
}
