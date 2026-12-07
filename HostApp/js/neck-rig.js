import { inverseQuaternion, multiplyQuaternion } from "./math.js";

// Body axes (forward, left, up) in the mannequin's right-handed scene.
export function sceneRotation(q, calibration, neutral) {
  const aligned = (raw) => calibration
    ? multiplyQuaternion(calibration.world, multiplyQuaternion(raw, inverseQuaternion(calibration.mount)))
    : raw;
  // Compute the change in the common frame. A turn about gravity stays
  // vertical even when the personal neutral has some forward tilt.
  const current = aligned(q);
  const p = neutral ? multiplyQuaternion(current, inverseQuaternion(aligned(neutral))) : current;
  return {x:p.y, y:p.z, z:p.x, w:p.w};
}

// Artist-selected weights within each measured span. For axial turns the
// uppermost joints carry more rotation; nodding uses a smoother distribution.
const lower = [[0,0], [.32,.23], [.69,.56], [1,1]];
const upper = [[0,0], [.24,.10], [.52,.24], [.79,.48], [1,1]];
export function jointWeight(index, axialFraction) {
  const [bend, twist] = index <= 3 ? lower[index] : upper[index - 3];
  return bend + (twist - bend) * axialFraction;
}
