import test from "node:test";
import assert from "node:assert/strict";
import { eulerDegreesToQuaternion, normalizeQuaternion, quaternionAngleDegrees, slerpQuaternion } from "../js/math.js";
import {
  alignFrames, clockPairsFromFrames, fitAffineClock, fitClockFromFrames, TimeAligner,
} from "../js/time-align.js";

const close = (a, b, tolerance = 1e-6) => assert.ok(
  Math.abs(a - b) <= tolerance, `${a} != ${b} (tolerance ${tolerance})`,
);
const yaw = (degrees) => eulerDegreesToQuaternion(0, 0, degrees);
const identityClock = { a: 1, b: 0, toHost: (deviceUs) => deviceUs };
const RATE_DEG_PER_US = 0.00012; // 120 deg/s
const OFFSETS_US = { C0: 0, C4: 5000, C7: 10000 };

function imuFrames(durationUs = 1_000_000, periodUs = 20_000) {
  const frames = [];
  let sequence = 0;
  for (let t = 0; t < durationUs; t += periodUs) {
    const samples = Object.entries(OFFSETS_US).map(([node, offset]) => {
      const timestampUs = t + offset;
      return { node, timestampUs, q: yaw(RATE_DEG_PER_US * timestampUs), valid: true };
    });
    frames.push({ sequence: sequence++, timestampUs: t + OFFSETS_US.C4, samples, receivedAt: t / 1000 + 20 });
  }
  return frames;
}

function cameraFrames(durationUs = 960_000, periodUs = 33333.333) {
  const frames = [];
  // Start after the slowest node's first sample (C7 at 10 ms); otherwise an
  // edge read is expected and is intentionally not an interpolation test.
  for (let t = 20_000; t < durationUs; t += periodUs) frames.push({ timestampUs: t });
  return frames;
}

test("SLERP picks the shortest arc even when the input quaternion is negated", () => {
  const target = yaw(10);
  const result = slerpQuaternion({ w: 1, x: 0, y: 0, z: 0 }, { w: -target.w, x: -target.x, y: -target.y, z: -target.z }, 0.5);
  close(quaternionAngleDegrees(result), 5, 1e-6);
});

test("the shared quaternion normalizer keeps the upstream near-zero cutoff", () => {
  assert.deepEqual(normalizeQuaternion({ w: 0, x: 1e-13, y: 0, z: 0 }), { w: 1, x: 0, y: 0, z: 0 });
  assert.deepEqual(normalizeQuaternion({ w: 0, x: 2, y: 0, z: 0 }), { w: 0, x: 1, y: 0, z: 0 });
});

test("affine clock fit recovers a known scale and offset", () => {
  const a = 1.000025;
  const b = 123_456_789;
  const pairs = Array.from({ length: 40 }, (_, i) => {
    const deviceUs = 1_000_000 + i * 500_000;
    return { deviceUs, hostUs: a * deviceUs + b };
  });
  const clock = fitAffineClock(pairs);
  close(clock.a, a, 1e-9);
  close(clock.b, b, 1e-3);
  close(clock.toHost(pairs[10].deviceUs), pairs[10].hostUs, 1e-3);
});

test("arrival lower envelope rejects the high-latency tail", () => {
  const frames = [];
  let sequence = 0;
  for (let t = 0; t < 60_000_000; t += 20_000) {
    const jitterMs = (sequence % 7) * 0.8;
    frames.push({
      sequence: sequence++,
      samples: [{ node: "C4", timestampUs: t, q: yaw(0), valid: true }],
      receivedAt: t / 1000 + 20 + jitterMs,
    });
  }
  const clock = fitClockFromFrames(frames, { binSeconds: 2 });
  assert.ok(clock.count >= 6);
  close(clock.toHost(30_000_000) - (30_000_000 + 20_000), 0, 3000);
});

test("three sequential node offsets are removed by per-node SLERP", () => {
  const frames = imuFrames();
  const cameras = cameraFrames();
  const { aligned } = alignFrames(frames, cameras, { clock: identityClock, strategy: "slerp", maxGapMs: 60 });
  assert.equal(aligned.length, cameras.length);
  for (const frame of aligned) {
    assert.equal(frame.valid, true);
    assert.equal(frame.stale, false);
    for (const node of ["C0", "C4", "C7"]) close(quaternionAngleDegrees(frame.samples[node].q), RATE_DEG_PER_US * frame.timestampUs, 1e-4);
  }
});

test("nearest baseline leaves a measurable offset while SLERP does not", () => {
  const frames = imuFrames();
  const cameras = cameraFrames();
  const nearest = alignFrames(frames, cameras, { clock: identityClock, strategy: "nearest" });
  const slerp = alignFrames(frames, cameras, { clock: identityClock, strategy: "slerp" });
  let nearestC7 = 0;
  let slerpC7 = 0;
  for (let i = 0; i < cameras.length; i += 1) {
    const truth = RATE_DEG_PER_US * cameras[i].timestampUs;
    nearestC7 += Math.abs(quaternionAngleDegrees(nearest.aligned[i].samples.C7.q) - truth);
    slerpC7 += Math.abs(quaternionAngleDegrees(slerp.aligned[i].samples.C7.q) - truth);
  }
  assert.ok(nearestC7 / cameras.length > 0.3);
  assert.ok(slerpC7 / cameras.length < 1e-3);
});

test("per-node ages reflect the sequential read order", () => {
  const aligner = new TimeAligner({ clock: identityClock, strategy: "nearest", maxGapMs: 60 });
  for (const frame of imuFrames(100_000, 20_000)) aligner.pushFrame(frame);
  const result = aligner.align({ timestampUs: 50_000 });
  assert.ok(result.samples.C0.sampleTimestampUs <= result.samples.C4.sampleTimestampUs);
  assert.ok(result.samples.C4.sampleTimestampUs <= result.samples.C7.sampleTimestampUs);
  assert.ok(result.samples.C7.ageMs >= 0);
});

test("stale camera frames are flagged instead of silently extrapolated", () => {
  const aligner = new TimeAligner({ clock: identityClock, strategy: "slerp", maxGapMs: 30 });
  for (const frame of imuFrames(100_000, 20_000)) aligner.pushFrame(frame);
  const result = aligner.align({ timestampUs: 200_000 });
  assert.equal(result.stale, true);
  assert.equal(result.quality, 0);
});

test("invalid sensor samples do not enter the buffer", () => {
  const aligner = new TimeAligner({ clock: identityClock, strategy: "slerp", maxGapMs: 60 });
  aligner.pushFrame({ samples: [
    { node: "C0", timestampUs: 0, q: yaw(0), valid: false },
    { node: "C4", timestampUs: 0, q: yaw(0), valid: true },
  ] });
  const result = aligner.align({ timestampUs: 0 });
  assert.equal(result.valid, false);
  assert.equal(result.samples.C0, null);
  assert.ok(result.samples.C4.q);
});

test("clock pairs and batch helper accept HostApp snapshot objects", () => {
  const frames = imuFrames(500_000, 20_000);
  const snapshotFrames = frames.map((frame) => ({
    sequence: frame.sequence,
    receivedAt: frame.receivedAt,
    samples: Object.fromEntries(frame.samples.map((sample) => [sample.node, sample])),
  }));
  assert.equal(clockPairsFromFrames(snapshotFrames).length, snapshotFrames.length);
  const { aligned } = alignFrames(snapshotFrames, cameraFrames(500_000), { strategy: "slerp" });
  assert.ok(aligned.length >= 14 && aligned.length <= 16);
  assert.ok(aligned.every((frame) => frame.quality >= 0 && frame.quality <= 1));
});

test("SLERP rejects a long internal gap but keeps an exact sample at its boundary", () => {
  const aligner = new TimeAligner({ clock: identityClock, maxGapMs: 60 });
  for (const t of [0, 1_000_000, 1_020_000]) {
    aligner.pushFrame({ samples: ["C0", "C4", "C7"].map(node => ({ node, timestampUs: t, q: yaw(20) })) });
  }
  const gap = aligner.align({ timestampUs: 500_000 });
  assert.equal(gap.stale, true);
  assert.equal(gap.quality, 0);
  assert.equal(gap.samples.C0, null);
  const exact = aligner.align({ timestampUs: 1_000_000 });
  assert.equal(exact.stale, false);
  assert.equal(exact.samples.C0.mode, "exact");
});

test("offline alignment retains early camera frames beyond the live buffer capacity", () => {
  const frames = imuFrames(12_000_000);
  const { aligned } = alignFrames(frames, [{ timestampUs: 20_000 }, { timestampUs: 11_950_000 }],
    { clock: identityClock });
  assert.ok(aligned.every(frame => frame.valid && !frame.stale));
});

test("missing time and malformed quaternions do not become valid poses", () => {
  const aligner = new TimeAligner({ clock: identityClock });
  assert.equal(aligner.pushFrame({ samples: [
    null,
    { node: "C0", timestampUs: 0, q: [0, 0, 0, 0] },
    { node: "C4", timestampUs: 0, q: ["1", 0, 0, 0] },
    { node: "C7", timestampUs: 0, sampleTimeKnown: false, q: yaw(0) },
  ] }), 0);
});

test("direct sync fits all pairs even within a single arrival bin", () => {
  const clock = fitAffineClock([[0, 10_000], [20_000, 30_010], [40_000, 50_020]]);
  assert.equal(clock.count, 3);
  close(clock.a, 1.0005, 1e-9);
  close(clock.b, 10_000, 1e-6);
});

test("batch alignment rejects mixed device sessions", () => {
  const frames = imuFrames(60_000);
  frames[0].sourceEpoch = 1;
  frames[1].sourceEpoch = 2;
  assert.throws(() => alignFrames(frames, [], { clock: identityClock }), /session/);
});
