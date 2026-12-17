import { eulerDegreesToQuaternion, inverseQuaternion, multiplyQuaternion } from "./math.js";

function ramp(t, start, end) {
  const u = Math.min(1, Math.max(0, (t - start) / (end - start)));
  return u * u * (3 - 2 * u);
}

// Deterministic 50 Hz samples; body X forward, Y left, Z up.
export function drivingFrame(sequence) {
  const t = (sequence / 50) % 40;
  const leftMirror = ramp(t, 3, 3.35) - ramp(t, 3.65, 4);
  const rightMirror = ramp(t, 4.1, 4.45) - ramp(t, 4.65, 5);
  const mirror = leftMirror - rightMirror;
  const leftBend = ramp(t, 5.1, 5.30) - ramp(t, 5.62, 5.90);
  const rightBend = ramp(t, 6.0, 6.22) - ramp(t, 6.58, 6.90);
  const sideBend = rightBend - leftBend;
  const nod = ramp(t, 7, 8) - ramp(t, 20, 21);
  const lean = ramp(t, 23, 24) - ramp(t, 36, 37);
  const deep = ramp(t, 37.2, 38.1) - ramp(t, 39, 39.8);
  const phase = mirror !== 0 ? "看后视镜" : sideBend < 0 ? "左侧屈" : sideBend > 0 ? "右侧屈" :
    nod > 0 ? "持续低头" : lean > 0 ? "肩背与头颈共同前倾" : deep > 0 ? "大幅低头检查" : "中立坐姿";
  const samples = ["C0", "C4", "C7"].map((node, i) => {
    const q = eulerDegreesToQuaternion(sideBend * [18, 10, 0][i],
      nod * [26, 18, 2][i] + 19 * lean + deep * [78, 50, 17][i], mirror * [42, 16, 2][i]);
    const gravity = multiplyQuaternion(multiplyQuaternion(inverseQuaternion(q), {w:0, x:0, y:0, z:9.81}), q);
    return {node, q, timestampUs: sequence * 20_000 + i * 500,
      acceleration: [gravity.x, gravity.y, gravity.z], calibration: 3, flags: 1};
  });
  return {sequence, phase, protocol: "驾驶模拟", vectorUnits: "SI", samples};
}
