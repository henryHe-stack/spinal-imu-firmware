// Image geometry is a configurable positioning aid, not an anatomical measurement.
import { PHOTO_NEUTRAL_REFERENCE } from "./neutral-reference.js";
export const NEUTRAL_DEFAULTS = Object.freeze({
  targetPitch: PHOTO_NEUTRAL_REFERENCE.targetPitch, pitchTolerance: PHOTO_NEUTRAL_REFERENCE.pitchTolerance,
  targetOffset: PHOTO_NEUTRAL_REFERENCE.targetOffset, offsetTolerance: PHOTO_NEUTRAL_REFERENCE.offsetTolerance,
  holdMs: 3000, maxGapMs: 1000, imuMaxAgeMs: 500, imuTolerance: 5, minImuFrames: 3,
});

export function assessSidePose(poses, width, height, options = {}) {
  const config = { ...NEUTRAL_DEFAULTS, ...options };
  const fail = (code, message) => ({ ok: false, code, message });
  if (poses?.length !== 1) return fail("person", poses?.length > 1 ? "请仅保留一人在画面内" : "请侧身坐好，让头、颈和肩部进入画面");
  if (!(width > 0 && height > 0)) return fail("image", "等待摄像头画面");
  const landmarks = poses[0];
  const visible = (p) => p && Number.isFinite(p.x) && Number.isFinite(p.y) &&
    (p.visibility ?? 0) >= 0.65 && (p.presence ?? 1) >= 0.65 &&
    p.x > 0.02 && p.x < 0.98 && p.y > 0.02 && p.y < 0.98;
  const sides = [[7, 2, 11], [8, 5, 12]].map((ids) => ({
    ids, score: Math.min(...ids.map((i) => visible(landmarks[i]) ? landmarks[i].visibility : 0)),
    depth: landmarks[ids[0]]?.z,
  })).sort((a, b) => {
    if (!a.score || !b.score) return b.score - a.score;
    // Prefer the camera-facing ear/eye/shoulder together. Far-side inferred
    // landmarks may have high confidence and produce a different pitch.
    if (Number.isFinite(a.depth) && Number.isFinite(b.depth) && Math.abs(a.depth - b.depth) > 0.02)
      return a.depth - b.depth;
    return b.score - a.score;
  });
  if (!sides[0].score || !visible(landmarks[0])) return fail("occluded", "请露出侧脸、耳朵和肩部，并改善照明");
  const point = (i) => ({ x: landmarks[i].x * width, y: landmarks[i].y * height });
  const [ear, eye, shoulder] = sides[0].ids.map(point);
  const nose = point(0), headSpan = Math.hypot(nose.x - ear.x, nose.y - ear.y);
  const neckHeight = shoulder.y - ear.y;
  // All geometry uses visible head/shoulder points. Never use inferred hips.
  if (headSpan < height * 0.055 || neckHeight < height * 0.1 ||
      neckHeight / headSpan < 0.6 || neckHeight / headSpan > 4.5)
    return fail("framing", "请像参考照片一样，让头、颈和肩部清楚入镜");
  const face = Math.abs(eye.x - ear.x);
  if (face < headSpan * 0.15 || Math.abs(nose.x - ear.x) < headSpan * 0.6)
    return fail("side", "请将身体和头部侧向摄像头，目视前方");
  if (visible(landmarks[11]) && visible(landmarks[12]) && Math.abs(point(11).x - point(12).x) / headSpan > 1.6)
    return fail("side", "请将身体侧向摄像头，避免正面入镜");
  if (visible(landmarks[2]) && visible(landmarks[5]) && Math.abs(point(2).x - point(5).x) > face * 0.75)
    return fail("side", "请将头部转向身体前方，保持侧脸入镜");
  const direction = Math.sign(nose.x - ear.x);
  if (Math.sign(eye.x - ear.x) !== direction) return fail("side", "请保持侧脸清楚入镜");
  const metrics = {
    pitch: Math.atan2(ear.y - eye.y, face) * 180 / Math.PI,
    offset: direction * (ear.x - shoulder.x) / neckHeight,
  };
  let result;
  if (metrics.pitch < config.targetPitch - config.pitchTolerance) result = fail("extend", "请将脖子稍微后仰一点，目视前方");
  else if (metrics.pitch > config.targetPitch + config.pitchTolerance) result = fail("flex", "请将脖子稍微前倾一点，目视前方");
  else if (metrics.offset > config.targetOffset + config.offsetTolerance) result = fail("retract", "请轻收下巴，将头部向后平移一点");
  else if (metrics.offset < config.targetOffset - config.offsetTolerance) result = fail("forward", "请将头部向前平移一点，保持目视前方");
  else result = { ok: true, code: "aligned", message: "位置合适，请保持不动" };
  return { ...result, metrics, points: { ear, eye, shoulder, nose }, side: sides[0].ids[0] === 7 ? "left" : "right" };
}

function validQuaternion(q) {
  return q && [q.w, q.x, q.y, q.z].every(Number.isFinite) && Math.hypot(q.w, q.x, q.y, q.z) > 0.1;
}

export function quaternionDistance(a, b) {
  if (!validQuaternion(a) || !validQuaternion(b)) return Infinity;
  const dot = (a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z) /
    (Math.hypot(a.w, a.x, a.y, a.z) * Math.hypot(b.w, b.x, b.y, b.z));
  return 2 * Math.acos(Math.min(1, Math.abs(dot))) * 180 / Math.PI;
}

export class NeutralHold {
  constructor(options = {}) { this.config = { ...NEUTRAL_DEFAULTS, ...options }; this.reset(); }
  reset() { this.anchor = null; this.lastAt = null; this.lastSequence = null; this.lastImuAt = null; this.frames = 0; }
  update(pose, imu, now) {
    const nodes = ["C0", "C4", "C7"];
    const waiting = (phase, message) => {
      this.reset();
      return { ready: false, progress: 0, remainingMs: this.config.holdMs, phase, message };
    };
    if (!pose.ok) return waiting("pose", pose.message);
    if (!imu?.live || !imu.snapshot) return waiting("waiting-imu", imu?.reason || "位置合适；等待真实串口的三个有效实时 IMU 节点，请连接并返回实时显示");
    const missing = nodes.filter((node) => imu.snapshot.samples[node]?.valid === false || !validQuaternion(imu.snapshot.samples[node]?.q));
    if (missing.length) return waiting("waiting-imu", `位置合适；等待 ${missing.join("、")} 的有效 IMU 姿态`);
    if (!Number.isFinite(imu.at) || now - imu.at < 0 || now - imu.at > this.config.imuMaxAgeMs)
      return waiting("waiting-imu", "位置合适；IMU 数据已停止更新，请检查串口和三个节点");
    const snapshot = imu.snapshot;
    if (this.anchor && snapshot.sourceEpoch !== this.anchor.snapshot.sourceEpoch)
      return waiting("source", "IMU 数据源已变化，请等待当前来源的新数据后重新计时");
    if (this.lastSequence === snapshot.sequence && now - this.lastImuAt > this.config.imuMaxAgeMs)
      return waiting("waiting-imu", "位置合适；IMU 帧序号未更新，请检查串口输入");
    const movement = this.anchor ? nodes.map((node) => ({ node,
      angle: quaternionDistance(snapshot.samples[node].q, this.anchor.snapshot.samples[node].q) })) : [];
    const moved = movement.find(({ angle }) => angle > this.config.imuTolerance);
    const gap = this.lastAt !== null && now - this.lastAt > this.config.maxGapMs;
    if (!this.anchor || moved || gap) {
      this.anchor = { snapshot: structuredClone(snapshot), at: now };
      this.frames = 0; this.lastSequence = null;
    }
    this.lastAt = now;
    if (snapshot.sequence !== this.lastSequence) {
      this.frames++; this.lastSequence = snapshot.sequence; this.lastImuAt = now;
    }
    const elapsed = now - this.anchor.at;
    const progress = Math.min(1, elapsed / this.config.holdMs);
    const remainingMs = Math.max(0, this.config.holdMs - elapsed);
    const ready = elapsed >= this.config.holdMs && this.frames >= this.config.minImuFrames;
    return { ready, progress, remainingMs, phase: moved ? "moving-imu" : ready ? "ready" : "holding",
      message: moved ? `${moved.node} 的 IMU 姿态变化 ${moved.angle.toFixed(1)}°，请保持不动，重新计时` :
        gap ? "视频采样间隔过长，已重新计时，请保持不动" :
        ready ? "稳定确认完成，正在自动设置 IMU 中立位…" :
        remainingMs === 0 ? `等待 IMU 新帧（${this.frames}/${this.config.minImuFrames}），即将自动设置中立位` :
        `位置合适，请保持不动；还需 ${(remainingMs / 1000).toFixed(1)} 秒（IMU 新帧 ${this.frames}）` };
  }
}
