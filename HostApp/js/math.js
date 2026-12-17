export function multiplyQuaternion(a, b) {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  };
}

// A quaternion with no usable direction falls back to identity.
export function normalizeQuaternion(q) {
  const norm = Math.hypot(q.w, q.x, q.y, q.z);
  if (!Number.isFinite(norm) || norm < 1e-12) return { w: 1, x: 0, y: 0, z: 0 };
  return { w: q.w / norm, x: q.x / norm, y: q.y / norm, z: q.z / norm };
}

export function inverseQuaternion(q) {
  const normSquared = q.w * q.w + q.x * q.x + q.y * q.y + q.z * q.z;
  return { w: q.w / normSquared, x: -q.x / normSquared, y: -q.y / normSquared, z: -q.z / normSquared };
}

export function relativeQuaternion(from, to) {
  return multiplyQuaternion(inverseQuaternion(from), to);
}

export function quaternionAngleDegrees(q) {
  const scalar = Math.abs(q.w), vector = Math.hypot(q.x, q.y, q.z);
  if (!Number.isFinite(scalar) || !Number.isFinite(vector) || scalar + vector === 0) return NaN;
  return (2 * Math.atan2(vector, scalar) * 180) / Math.PI;
}

export function quaternionToEulerDegrees(q) {
  const sinRoll = 2 * (q.w * q.x + q.y * q.z);
  const cosRoll = 1 - 2 * (q.x * q.x + q.y * q.y);
  const roll = Math.atan2(sinRoll, cosRoll);

  const sinPitch = 2 * (q.w * q.y - q.z * q.x);
  const pitch = Math.abs(sinPitch) >= 1 ? Math.sign(sinPitch) * Math.PI / 2 : Math.asin(sinPitch);

  const sinYaw = 2 * (q.w * q.z + q.x * q.y);
  const cosYaw = 1 - 2 * (q.y * q.y + q.z * q.z);
  const yaw = Math.atan2(sinYaw, cosYaw);
  const scale = 180 / Math.PI;
  return { roll: roll * scale, pitch: pitch * scale, yaw: yaw * scale };
}

// Anatomical cervical decomposition in the driver scene frame (+X left, +Y up, +Z forward):
// R = Ry(axial) * Rz(-lateral) * Rx(flexion)
// - flexion > 0: forward flexion (前屈), < 0: extension (后仰)
// - lateral > 0: left lateral bending (左侧倾), < 0: right lateral bending (右侧倾)
// - axial   > 0: left axial rotation (左转), < 0: right axial rotation (右转)
export function quaternionToAnatomicalDegrees(q, allowSingularPose = true) {
  const { w, x, y, z } = normalizeQuaternion(q);
  const r02 = 2 * (x * z + w * y);
  const r10 = 2 * (x * y + w * z);
  const r11 = 1 - 2 * (x * x + z * z);
  const r12 = 2 * (y * z - w * x);
  const r22 = 1 - 2 * (x * x + y * y);
  const r00 = 1 - 2 * (y * y + z * z);
  const r20 = 2 * (x * z - w * y);
  const cosLat = Math.hypot(r11, r12);
  const scale = 180 / Math.PI;
  const lateral = -Math.atan2(r10, cosLat) * scale;
  if (cosLat <= 1e-6) {
    // Only a renderer may choose a representative at the singularity.
    return allowSingularPose ? { flexion: 0, lateral, axial: Math.atan2(r02, r22) * scale } : null;
  }
  return { flexion: Math.atan2(-r12, r11) * scale, lateral, axial: Math.atan2(-r20, r00) * scale };
}

export function anatomicalDegreesToQuaternion(flexionDeg, lateralDeg, axialDeg) {
  const half = Math.PI / 360;
  const [f, l, a] = [flexionDeg * half, -lateralDeg * half, axialDeg * half];
  const qa = { w: Math.cos(a), x: 0, y: Math.sin(a), z: 0 };
  const qf = { w: Math.cos(f), x: Math.sin(f), y: 0, z: 0 };
  const ql = { w: Math.cos(l), x: 0, y: 0, z: Math.sin(l) };
  return normalizeQuaternion(multiplyQuaternion(multiplyQuaternion(qa, ql), qf));
}

export function applyNeutral(q, neutral) {
  return neutral ? relativeQuaternion(neutral, q) : q;
}

// Mounting presets transform sensor-frame rotations into the driver scene frame
// (+X left, +Y up, +Z forward) via proper SO(3) similarity transform: q_m * q * q_m^-1.
export const MOUNTING_PRESETS = Object.freeze({
  "back-neck": {
    label: "后颈贴附（芯片朝后）",
    description: "BNO055 贴于后颈、芯片面朝后（+Y上 / +Z后），前屈与侧倾与实测一致",
    q: { w: 0, x: 0, y: 1, z: 0 }, // RotY(180°): X->-X, Y->+Y, Z->-Z
  },
  "back-neck-inverted": {
    label: "后颈倒贴（排线朝上）",
    description: "BNO055 贴于后颈且上下颠倒（+Y下 / +Z后）",
    q: { w: 0, x: 1, y: 0, z: 0 }, // RotX(180°): X->+X, Y->-Y, Z->-Z
  },
  "flat-up": {
    label: "水平平放（芯片朝上）",
    description: "BNO055 平放桌面、芯片面朝上（+X右 / +Y前 / +Z上）",
    q: { w: 0, x: 0, y: Math.SQRT1_2, z: Math.SQRT1_2 }, // X->-X, Y->+Z, Z->+Y
  },
  "body-s06": {
    label: "S06 身体系（X前Y左Z上）",
    description: "输入已对齐 S01/S06 身体坐标系（+X前 / +Y左 / +Z上）",
    q: { w: 0.5, x: -0.5, y: -0.5, z: -0.5 }, // X->+Z, Y->+X, Z->+Y
  },
  identity: {
    label: "原始坐标（芯片朝前）",
    description: "不旋转坐标轴，传感器轴直接对应模型（+X左 / +Y上 / +Z前）",
    q: { w: 1, x: 0, y: 0, z: 0 },
  },
});

export const DEFAULT_MOUNTING = Object.freeze({
  preset: "back-neck",
  invertFlexion: false,
  invertLateral: false,
  invertAxial: false,
});

export function conjugateByMount(q, mountQ) {
  if (!mountQ || (mountQ.w === 1 && mountQ.x === 0 && mountQ.y === 0 && mountQ.z === 0)) return normalizeQuaternion(q);
  return normalizeQuaternion(multiplyQuaternion(multiplyQuaternion(mountQ, q), inverseQuaternion(mountQ)));
}

// Pure SO(3) mounting alignment without Euler reflection.
export function mountQuaternion(q, mounting = DEFAULT_MOUNTING) {
  const preset = MOUNTING_PRESETS[mounting?.preset] ?? MOUNTING_PRESETS.identity;
  return conjugateByMount(q, preset.q);
}

// Apply single-axis display sign toggles ONLY to final decomposed angles so
// reflecting one axis never couples into the other two axes during SO(3) math.
export function applyAngleSigns(angles, mounting = DEFAULT_MOUNTING) {
  return {
    flexion: mounting?.invertFlexion ? -angles.flexion : angles.flexion,
    lateral: mounting?.invertLateral ? -angles.lateral : angles.lateral,
    axial: mounting?.invertAxial ? -angles.axial : angles.axial,
  };
}

// Compute a single node's display pose (angles + 3D mesh quaternion).
// The display quaternion is for rendering only and must never feed pair relative math.
export function nodeDisplayPose(q, neutral = null, mounting = DEFAULT_MOUNTING) {
  const qMounted = mountQuaternion(applyNeutral(q, neutral), mounting);
  const rawAngles = quaternionToAnatomicalDegrees(qMounted, false);
  if (!rawAngles) return { q: qMounted, mountedQ: qMounted, angles: { flexion: null, lateral: null, axial: null } };
  const angles = applyAngleSigns(rawAngles, mounting);
  const hasInvert = Boolean(mounting?.invertFlexion || mounting?.invertLateral || mounting?.invertAxial);
  const displayQ = hasInvert ? anatomicalDegreesToQuaternion(angles.flexion, angles.lateral, angles.axial) : qMounted;
  return { q: displayQ, mountedQ: qMounted, angles };
}

export function transformSensorQuaternion(q, neutral = null, mounting = DEFAULT_MOUNTING) {
  return nodeDisplayPose(q, neutral, mounting).q;
}

export function eulerDegreesToQuaternion(roll, pitch, yaw) {
  const [r, p, y] = [roll, pitch, yaw].map((value) => value * Math.PI / 360);
  return {
    w: Math.cos(r) * Math.cos(p) * Math.cos(y) + Math.sin(r) * Math.sin(p) * Math.sin(y),
    x: Math.sin(r) * Math.cos(p) * Math.cos(y) - Math.cos(r) * Math.sin(p) * Math.sin(y),
    y: Math.cos(r) * Math.sin(p) * Math.cos(y) + Math.sin(r) * Math.cos(p) * Math.sin(y),
    z: Math.cos(r) * Math.cos(p) * Math.sin(y) - Math.sin(r) * Math.sin(p) * Math.cos(y),
  };
}

// Shortest-arc SLERP. q and -q describe the same rotation, so the sign is
// fixed before interpolation; the near-identical branch avoids division by a
// vanishing sin(theta).
export function slerpQuaternion(a, b, t) {
  const qa = normalizeQuaternion(a);
  let qb = normalizeQuaternion(b);
  let dot = qa.w * qb.w + qa.x * qb.x + qa.y * qb.y + qa.z * qb.z;
  if (dot < 0) {
    qb = { w: -qb.w, x: -qb.x, y: -qb.y, z: -qb.z };
    dot = -dot;
  }
  if (dot > 0.9995) {
    return normalizeQuaternion({
      w: qa.w + t * (qb.w - qa.w),
      x: qa.x + t * (qb.x - qa.x),
      y: qa.y + t * (qb.y - qa.y),
      z: qa.z + t * (qb.z - qa.z),
    });
  }
  const theta = Math.acos(Math.min(1, Math.max(-1, dot)));
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;
  return normalizeQuaternion({
    w: wa * qa.w + wb * qb.w,
    x: wa * qa.x + wb * qb.x,
    y: wa * qa.y + wb * qb.y,
    z: wa * qa.z + wb * qb.z,
  });
}
