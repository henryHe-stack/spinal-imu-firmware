import { applyAngleSigns, inverseQuaternion, mountQuaternion, multiplyQuaternion, quaternionToAnatomicalDegrees, relativeQuaternion } from "./math.js";
import { NODE_IDS } from "./protocol.js";

// Browser port of workstation/src/host_core/Algorithm/Src/neck_relative.c (S06).
// Inputs are Hamilton active wxyz, q: sensor -> local fusion world.
export const SEGMENTS = Object.freeze({ overall: ["C7", "C0"], upper: ["C4", "C0"], lower: ["C7", "C4"], base: [null, "C7"] });
const unit = { w: 1, x: 0, y: 0, z: 0 };
export const ANGLE_VERSION = 'YZX-left-v2';
const components = ["w", "x", "y", "z"];

function normalized(q, tolerance = 0.001) {
  const values = components.map((axis) => q?.[axis]);
  const norm = Math.hypot(...values);
  if (!values.every(Number.isFinite) || norm === 0 || Math.abs(norm - 1) > tolerance) return null;
  const sign = values.find((v) => v !== 0) < 0 ? -1 : 1;
  return Object.fromEntries(components.map((axis, i) => [axis, (sign * values[i] / norm) || 0]));
}

export function parseRegistration(input) {
  const parse = (row) => Array.isArray(row) && row.length === 4 && normalized(Object.fromEntries(components.map((axis, i) => [axis, row[i]])));
  return Object.fromEntries(NODE_IDS.map((node) => {
    const mount = parse(input?.[node]?.sensorToBody);
    const world = parse(input?.[node]?.fusionToCommon);
    if (!mount || !world) throw new Error(`${node} 需要两个按 [w,x,y,z] 排列的单位四元数`);
    return [node, { mount, world }];
  }));
}

// Body (+X forward, +Y left, +Z up) to scene (+X left, +Y up, +Z forward).
export function bodyAngles({ w, x, y, z }) {
  return quaternionToAnatomicalDegrees({ w, x: y, y: z, z: x }, false);
}

export function segmentPose(snapshot, registration = null, neutral = null, mounting = null) {
  const keys = Object.keys(SEGMENTS);
  const poses = {}, faults = {};
  const scenePreview = !registration && mounting;
  for (const node of NODE_IDS) {
    const sample = snapshot?.samples?.[node];
    const q = normalized(sample?.q);
    if (!sample || sample.valid === false || !q) faults[node] = "节点不可用";
    else if (sample.quaternionNorm !== undefined &&
      (!Number.isFinite(sample.quaternionNorm) || Math.abs(sample.quaternionNorm - 1) > 0.001))
      faults[node] = "四元数模长异常";
    else if (sample.sampleTimeKnown === false || !Number.isFinite(sample.timestampUs) || !Number.isFinite(snapshot.timestampUs)) faults[node] = "无设备时间";
    else if (sample.timestampUs > snapshot.timestampUs) faults[node] = "节点时间异常";
    else if (!scenePreview && snapshot.timestampUs - sample.timestampUs > 30_000) faults[node] = "节点数据过旧";
    else if (scenePreview) poses[node] = mountQuaternion(q, mounting);
    else {
      const { mount, world } = registration?.[node] ?? { mount: unit, world: unit };
      poses[node] = normalized(multiplyQuaternion(world, multiplyQuaternion(q, inverseQuaternion(mount))));
    }
  }
  return Object.fromEntries(keys.map((key) => {
    const [ref, target] = SEGMENTS[key];
    const fault = faults[target] || (ref && faults[ref]);
    if (fault) return [key, { reason: fault }];
    // Unregistered scene previews still show angles; registered measurements
    // use the upstream frame-age gate above.
    const raw = ref ? normalized(relativeQuaternion(poses[ref], poses[target])) : poses[target];
    const q = neutral?.[key] ? normalized(relativeQuaternion(neutral[key], raw)) : raw;
    const components = scenePreview ? quaternionToAnatomicalDegrees(q, false) : bodyAngles(q);
    const signed = components ? applyAngleSigns(components, mounting) : null;
    const nearSingular = !!signed && Math.abs(signed.lateral) >= 75 - 1e-9;
    return [key, { raw, q, signed, nearSingular, reason: !signed ? "欧拉角奇异" : nearSingular ? "接近侧屈奇异位" : "" }];
  }));
}

export function captureSegmentReference(snapshot, registration, mounting = null) {
  const pairs = Object.entries(segmentPose(snapshot, registration, null, mounting));
  return pairs.every(([, pair]) => pair.raw) ? Object.fromEntries(pairs.map(([id, pair]) => [id, pair.raw])) : null;
}

export function qualityFlags(snapshot, signed, reference, registered) {
  if (!snapshot) return ["INCOMPLETE"];
  const flags = [];
  const samples = NODE_IDS.flatMap(id => [snapshot.samples[id], reference?.samples?.[id]].filter(Boolean));
  if (samples.some(s => s.node !== "C4" && s.calibration === 0)) flags.push("ENDPOINT_SYS0");
  if (samples.some(s => s.node === "C4" && s.calibration === 0)) flags.push("C4_SYS0");
  if (samples.some(s => s.calibration === 1 || s.calibration === 2)) flags.push("SYS_PARTIAL");
  if (samples.some(s => s.flags & 8)) flags.push("CAL_SUBITEM");
  if (samples.some(s => s.systemError || s.valid === false)) flags.push("NODE_ERROR");
  if (!signed || ![signed.flexion, signed.lateral, signed.axial].every(Number.isFinite)) flags.push("NO_ANGLES");
  else {
    if (Math.abs(signed.lateral) >= 75 - 1e-9) flags.push("NEW_NEAR_LOCK");
    if (Math.abs(signed.flexion) >= 75 - 1e-9) flags.push("EXTREME_FLEX");
  }
  if (!snapshot.simulated && !snapshot.nativeFrame && !registered) flags.push("NO_REGISTRATION");
  if (!reference && !snapshot.nativeFrame) flags.push("NO_ZERO");
  if (snapshot.nativeFrame) flags.push(snapshot.nativeCorrected ? "D0_ZERO" : "D0_NO_ZERO");
  return flags;
}
