import { normalizeQuaternion, inverseQuaternion, multiplyQuaternion, quaternionAngleDegrees, relativeQuaternion } from "./math.js";
import { captureSegmentReference, segmentPose } from "./neck-relative.js";
import { NODE_IDS } from "./protocol.js";

const SECOND = 1_000_000;
const MAX_GAP = 200_000;
const STILL_LIMIT = 2;
const ANGLE_ROUNDOFF_DEG = 1e-9;
const degrees = 180 / Math.PI;

function c4Gravity(snapshot, registration) {
  const a = snapshot.samples.C4.acceleration;
  if (!a?.every(Number.isFinite) || a.length !== 3 || snapshot.vectorUnits !== "SI") return null;
  const mount = registration?.C4.mount;
  let v = {w: 0, x: a[0], y: a[1], z: a[2]};
  if (mount) v = multiplyQuaternion(multiplyQuaternion(mount, v), inverseQuaternion(mount));
  const norm = Math.hypot(v.x, v.y, v.z);
  return norm >= 8 && norm <= 12 && v.z > 0 ? [v.x, v.y, v.z] : null;
}

function tilt([x, y, z]) {
  const horizontal = Math.hypot(x, y);
  return {
    flexion: horizontal < 1e-6 ? 0 : Math.abs(x) < 1e-6 ? null : -Math.sign(x) * degrees * Math.atan2(horizontal, z),
    lateral: -degrees * Math.atan2(y, Math.hypot(x, z)),
  };
}

// Each direction and severity needs its own uninterrupted interval.
// Looking left and then right must not add the two intervals together.
class Dwell {
  starts = new Map();
  update(angles, time, extension = false) {
    if (!angles) { this.starts.clear(); return {state: "数据不足"}; }
    const rules = [
      ["前屈", angles.flexion, 15, 30, true],
      ["左侧屈", angles.lateral, 5, 10, false],
      ["右侧屈", -angles.lateral, 5, 10, false],
    ];
    if (extension && angles.flexion != null) rules.push(["后伸", -angles.flexion, 0, Infinity, false]);
    let best = {state: "范围内", rank: 0};
    for (const [direction, angle, low, high, inclusive] of rules) {
      for (const [threshold, severe] of [[low, false], [high, true]]) {
        const key = direction + threshold;
        const beyond = inclusive || severe ? angle >= threshold - ANGLE_ROUNDOFF_DEG :
          angle > threshold + ANGLE_ROUNDOFF_DEG;
        if (angle == null || !beyond) {
          this.starts.delete(key);
          continue;
        }
        if (!this.starts.has(key)) this.starts.set(key, time);
        const seconds = (time - this.starts.get(key)) / SECOND;
        const rank = seconds >= 10 ? (severe ? 3 : 2) : 1;
        if (rank > best.rank || (rank === best.rank && seconds > best.seconds))
          best = {state: rank === 1 ? "计时中" : severe ? "二级预警" : "一级预警", rank, direction, angle, seconds};
      }
    }
    return best;
  }
}

// Stable frames only. Resolve the q/-q ambiguity before averaging on S³.
export function meanNeutral(frames) {
  const last = frames.at(-1);
  const samples = {};
  for (const node of NODE_IDS) {
    const a = frames[0].samples[node].q;
    const sum = { w: 0, x: 0, y: 0, z: 0 };
    for (const frame of frames) {
      const q = frame.samples[node].q;
      const sign = a.w*q.w + a.x*q.x + a.y*q.y + a.z*q.z < 0 ? -1 : 1;
      for (const axis of Object.keys(sum)) sum[axis] += sign * q[axis];
    }
    samples[node] = { ...last.samples[node], q: normalizeQuaternion(sum) };
  }
  return { ...last, samples, neutralFrames: frames.length };
}

export function cameraNeutral(history) {
  const last = history.at(-1), frames = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const frame = history[i], next = frames.at(-1);
    if (frame.sourceEpoch !== last.sourceEpoch || frame.resultOnly ||
        last.timestampUs - frame.timestampUs > SECOND / 2 ||
        next && (next.dataGap || next.timestampUs <= frame.timestampUs || next.timestampUs - frame.timestampUs > MAX_GAP)) break;
    if (NODE_IDS.some(n => {
      const s = frame.samples[n];
      return !s?.q || s.valid === false || s.systemError || s.calibration === 0 ||
        quaternionAngleDegrees(relativeQuaternion(last.samples[n].q, s.q)) > STILL_LIMIT;
    })) break;
    frames.push(frame);
  }
  if (frames.length < 3 || last.timestampUs - frames.at(-1).timestampUs < 200_000)
    throw new Error("请检查三节点校准，保持静止后再归零");
  return meanNeutral(frames.reverse());
}

export class DrivingMonitor {
  main = new Dwell();
  comparison = new Dwell();
  reset() {
    this.reference = null;
    this.wantNeutral = false;
    this.breakContinuity();
  }
  requestNeutral() { this.reset(); this.wantNeutral = true; }
  useNeutral(snapshot, registration, mounting = null) {
    const pairs = captureSegmentReference(snapshot, registration, mounting);
    if (!pairs || !this.validNodes(snapshot)) return false;
    this.reset();
    this.reference = {pairs, c4: this.gravityTilt(snapshot, registration)};
    return true;
  }
  validNodes(snapshot) {
    return NODE_IDS.every(n => {
      const sample = snapshot.samples?.[n];
      return sample && sample.valid !== false && !sample.systemError && !(sample.flags & 12) && sample.calibration === 3;
    });
  }
  gravityTilt(snapshot, registration) {
    const vector = c4Gravity(snapshot, registration);
    return vector && tilt(vector);
  }
  breakContinuity() {
    this.previous = null;
    this.window = null;
    this.gravity = null;
    this.main.starts.clear();
    this.comparison.starts.clear();
  }
  step(snapshot, registration = null, mounting = null) {
    const t = snapshot.timestampUs;
    if (this.previous != null && t < this.previous) this.reset();
    if (snapshot.dataGap || this.previous == null || t === this.previous || t - this.previous > MAX_GAP)
      this.breakContinuity();
    const dt = this.previous == null ? 0 : (t - this.previous) / SECOND;
    this.previous = t;
    const pose = segmentPose(snapshot, registration, this.reference?.pairs, mounting);
    if (pose.overall.nearSingular || !pose.overall.signed || !pose.upper.raw || !pose.lower.raw || !this.validNodes(snapshot)) {
      this.breakContinuity();
      return {status: "数据不足"};
    }
    const vector = c4Gravity(snapshot, registration);
    const alpha = 1 - Math.exp(-2 * Math.PI * 0.5 * dt);
    this.gravity = vector && (this.gravity ? vector.map((v, i) => this.gravity[i] + alpha * (v - this.gravity[i])) : vector);
    const c4 = this.gravity && tilt(this.gravity);
    if (this.wantNeutral) {
      const samples = snapshot.samples;
      if (!this.window || NODE_IDS.some(n => quaternionAngleDegrees(relativeQuaternion(this.window.q[n], samples[n].q)) > STILL_LIMIT)) {
        this.window = {start: t, frames: [], q: Object.fromEntries(NODE_IDS.map(n => [n, samples[n].q]))};
      }
      this.window.frames.push(snapshot);
      if (t - this.window.start < SECOND) return {status: "保持中立位静止 1 秒"};
      const averaged = meanNeutral(this.window.frames);
      this.window = null;
      this.reference = {pairs: captureSegmentReference(averaged, registration, mounting), c4, averaged};
      this.wantNeutral = false;
      return {status: "个人中立位已建立"};
    }
    if (!this.reference) return {status: "等待个人中立位"};
    const baseline = this.reference.c4;
    const comparison = c4 && baseline ? {
      flexion: c4.flexion == null || baseline.flexion == null ? null : c4.flexion - baseline.flexion,
      lateral: c4.lateral - baseline.lateral,
    } : null;
    return {main: this.main.update(pose.overall.signed, t), c4: this.comparison.update(comparison, t, true)};
  }
}
