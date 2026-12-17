import test from "node:test";
import assert from "node:assert/strict";
import { references } from "./fixtures/neutral-synthetic.mjs";
import { assessSidePose, NeutralHold, quaternionDistance, NEUTRAL_DEFAULTS } from "../js/neutral-pose.js";

function sidePose({ mirror = false, pitch = NEUTRAL_DEFAULTS.targetPitch, offset = NEUTRAL_DEFAULTS.targetOffset } = {}) {
  const points = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 0 }));
  const set = (i, x, y) => { points[i] = { x: mirror ? 1 - x : x, y, visibility: 0.99, presence: 0.99 }; };
  set(7, 0.5 + offset * 0.17, 0.25);
  set(2, 0.56 + offset * 0.17, 0.25 - Math.tan(pitch * Math.PI / 180) * 0.06);
  set(0, 0.6 + offset * 0.17, 0.27); set(11, 0.5, 0.42);
  return points;
}
const assess = (points, options) => assessSidePose([points], 720, 720, options);
const q = { w: 1, x: 0, y: 0, z: 0 };
const aligned = () => assess(sidePose());
function imu(at, { sequence = at, sourceEpoch = 1, live = true, rotation = q } = {}) {
  return { live, at, snapshot: { sequence, sourceEpoch,
    samples: Object.fromEntries(["C0", "C4", "C7"].map((node) => [node, { q: rotation, valid: true }])) } };
}

test("both side orientations yield identical pitch and forward displacement", () => {
  const a = assess(sidePose({ pitch: 34, offset: 0.1 }));
  const b = assess(sidePose({ pitch: 34, offset: 0.1, mirror: true }));
  assert.equal(a.ok, true); assert.equal(b.ok, true);
  assert.ok(Math.abs(a.metrics.pitch - b.metrics.pitch) < 1e-10);
  assert.ok(Math.abs(a.metrics.offset - b.metrics.offset) < 1e-10);
});
test("pitch and translation produce different corrective guidance", () => {
  assert.equal(assess(sidePose({ pitch: 10 })).code, "extend");
  assert.equal(assess(sidePose({ pitch: 50 })).code, "flex");
  assert.equal(assess(sidePose({ offset: 0.3 })).code, "retract");
  assert.equal(assess(sidePose({ offset: -0.2 })).code, "forward");
  assert.equal(assess(sidePose({ pitch: 15 }), { targetPitch: 15 }).ok, true);
});
test("missing, occluded, offscreen and multiple subjects never qualify", () => {
  assert.equal(assessSidePose([], 720, 720).ok, false);
  assert.equal(assessSidePose([sidePose(), sidePose()], 720, 720).ok, false);
  const points = sidePose(); points[7].visibility = 0.3;
  assert.equal(assess(points).code, "occluded");
  points[7].visibility = 1; points[7].x = 0.99;
  assert.equal(assess(points).ok, false);
  assert.equal(assessSidePose([sidePose()], 0, 0).ok, false);
});
test("frontal shoulders, turned face and insufficient head/shoulder framing are rejected", () => {
  const frontal = sidePose(); frontal[12] = { ...frontal[11], x: 0.75 };
  assert.equal(assess(frontal).code, "side");
  const face = sidePose(); face[5] = { ...face[2], x: 0.46 };
  assert.equal(assess(face).code, "side");
  const small = sidePose(); small[11].y = 0.27;
  assert.equal(assess(small).code, "framing");
});
test("hips and lower body do not participate even when offscreen or guessed incorrectly", () => {
  const points = sidePose();
  assert.equal(assess(points).ok, true);
  for (const index of [23, 24]) points[index] = { x: -7, y: -9, visibility: 0.99 };
  assert.equal(assess(points).ok, true);
});
test("synthetic neutral poses match known angles without hips, including mirrored and scaled views", () => {
  for (const reference of references) {
    const { landmarks, width, height, name } = reference;
    const result = assessSidePose(landmarks, width, height);
    assert.equal(result.ok, true, name);
    assert.equal(result.side, "right");
    assert.ok(Math.abs(result.metrics.pitch - reference.pitch) < 1e-10);
    assert.ok(Math.abs(result.metrics.offset - reference.offset) < 1e-10);
    for (const scale of [0.5, 1.5]) {
      const scaled = assessSidePose(landmarks, width * scale, height * scale);
      assert.equal(scaled.ok, true, name);
      assert.ok(Math.abs(scaled.metrics.pitch - result.metrics.pitch) < 1e-10);
      assert.ok(Math.abs(scaled.metrics.offset - result.metrics.offset) < 1e-10);
    }
    const mirrored = landmarks.map((pose) => pose.map((point) => ({ ...point, x: 1 - point.x })));
    const flipped = assessSidePose(mirrored, width, height);
    assert.equal(flipped.ok, true, name);
    assert.ok(Math.abs(flipped.metrics.offset - result.metrics.offset) < 1e-10);
  }
});
test("out-of-range pitch and forward head translation still fail against photograph standard", () => {
  const reference = references[2];
  for (const [pitch, code] of [[15, "extend"], [48, "flex"]]) {
    const poses = structuredClone(reference.landmarks), [ear, eye] = [poses[0][8], poses[0][5]];
    eye.y = ear.y - Math.tan(pitch * Math.PI / 180) * Math.abs(eye.x - ear.x) * reference.width / reference.height;
    assert.equal(assessSidePose(poses, reference.width, reference.height).code, code);
  }
  const poses = structuredClone(reference.landmarks);
  for (const i of [0, 2, 5, 7, 8]) poses[0][i].x += 0.08;
  assert.equal(assessSidePose(poses, reference.width, reference.height).code, "retract");
});
test("stable live IMU plus camera commits only after three seconds and enough new frames", () => {
  const hold = new NeutralHold(); let value;
  for (let t = 0; t < 3000; t += 100) { value = hold.update(aligned(), imu(t), t); assert.equal(value.ready, false); }
  assert.equal(hold.update(aligned(), imu(3000), 3000).ready, true);
});
test("simulation, playback, partial and stale IMU cannot qualify", () => {
  const hold = new NeutralHold();
  for (let t = 0; t <= 4000; t += 100) assert.equal(hold.update(aligned(), imu(t, { live: false }), t).ready, false);
  assert.equal(hold.update(aligned(), imu(0), 600).progress, 0);
  const missing = imu(500); delete missing.snapshot.samples.C4;
  assert.equal(hold.update(aligned(), missing, 500).progress, 0);
});
test("motion, source changes, tracking loss and time gaps reset the full hold", () => {
  for (const kind of ["motion", "source", "camera", "gap"]) {
    const hold = new NeutralHold();
    for (let t = 0; t < 3000; t += 100) hold.update(aligned(), imu(t), t);
    let at = 3000, pose = aligned(), frame = imu(at);
    if (kind === "motion") frame.snapshot.samples.C4.q = { w: Math.cos(0.1), x: Math.sin(0.1), y: 0, z: 0 };
    if (kind === "source") frame.snapshot.sourceEpoch = 2;
    if (kind === "camera") pose = { ok: false, message: "失踪" };
    if (kind === "gap") { at = 4200; frame = imu(at); }
    assert.equal(hold.update(pose, frame, at).progress, 0, kind);
  }
});
test("ordinary in-range landmark jitter and small IMU fluctuations do not restart three-second hold", () => {
  const hold = new NeutralHold(); let held;
  for (let t = 0; t <= 3000; t += 100) {
    const sign = (t / 100) % 2 ? -1 : 1;
    const pose = assess(sidePose({ pitch: NEUTRAL_DEFAULTS.targetPitch + sign * 3.8,
      offset: NEUTRAL_DEFAULTS.targetOffset + sign * 0.06 }));
    const halfAngle = sign * 1.5 * Math.PI / 360;
    held = hold.update(pose, imu(t, { rotation: { w: Math.cos(halfAngle), x: Math.sin(halfAngle), y: 0, z: 0 } }), t);
  }
  assert.equal(held.ready, true); assert.equal(held.phase, "ready");
});
test("low camera frame rate still completes at three seconds without requiring twenty inference frames", () => {
  const hold = new NeutralHold(); let held;
  for (let t = 0; t <= 3000; t += 250) held = hold.update(aligned(), imu(t), t);
  assert.equal(held.ready, true); assert.equal(hold.frames, 13);
});
test("pending reasons distinguish missing nodes, stale input and actual IMU motion", () => {
  const hold = new NeutralHold();
  const missing = imu(0); missing.snapshot.samples.C4.q = null;
  assert.match(hold.update(aligned(), missing, 0).message, /C4/);
  assert.match(hold.update(aligned(), imu(0), 1000).message, /停止更新/);
  hold.update(aligned(), imu(1000), 1000);
  const half = 10 * Math.PI / 360;
  const moved = imu(1100); moved.snapshot.samples.C7.q = { w: Math.cos(half), x: Math.sin(half), y: 0, z: 0 };
  const result = hold.update(aligned(), moved, 1100);
  assert.equal(result.phase, "moving-imu"); assert.match(result.message, /C7.*10\.0°/); assert.equal(result.progress, 0);
});
test("repeated sequence and invalid quaternions do not satisfy the hold", () => {
  const hold = new NeutralHold();
  for (let t = 0; t < 5000; t += 100) assert.equal(hold.update(aligned(), imu(t, { sequence: 1 }), t).ready, false);
  assert.equal(quaternionDistance(q, { w: -1, x: 0, y: 0, z: 0 }), 0);
  assert.equal(quaternionDistance(q, { w: NaN, x: 0, y: 0, z: 0 }), Infinity);
});
