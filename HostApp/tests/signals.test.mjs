import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MOUNTING,
  MOUNTING_PRESETS,
  anatomicalDegreesToQuaternion,
  conjugateByMount,
  inverseQuaternion,
  multiplyQuaternion,
  quaternionToAnatomicalDegrees,
  transformSensorQuaternion,
} from "../js/math.js";
import { envelopePoints, frameSignals as computeSignals, nearestFrameIndex, sessionPosition } from "../js/signals.js";
import { captureSegmentReference } from "../js/neck-relative.js";
import { parseTelemetryLine } from "../js/protocol.js";

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const invBackNeck = inverseQuaternion(MOUNTING_PRESETS["back-neck"].q);

function timedSnapshot(samples) {
  return { timestampUs: 100_000, samples: Object.fromEntries(Object.entries(samples).map(([node, sample]) =>
    [node, { timestampUs: 100_000, ...sample }])) };
}

function frameSignals(snapshot, neutral = {}, mounting = DEFAULT_MOUNTING) {
  const neutralSamples = Object.fromEntries(Object.entries(neutral).map(([node, q]) => [node, { q }]));
  const reference = captureSegmentReference(timedSnapshot(neutralSamples), null, mounting);
  return computeSignals(timedSnapshot(snapshot.samples), neutral, mounting, { reference });
}

const backNeckSnapshot = {
  samples: {
    C0: { q: conjugateByMount(anatomicalDegreesToQuaternion(30, 12, -18), invBackNeck), acceleration: [0, 9.81, 0], gyroscope: [1, 2, 3] },
    C4: { q: conjugateByMount(anatomicalDegreesToQuaternion(15, 4, -6), invBackNeck), acceleration: [0, 9.81, 0], gyroscope: [1, 2, 3] },
    C7: { q: conjugateByMount(anatomicalDegreesToQuaternion(0, 0, 0), invBackNeck), acceleration: [0, 9.81, 0], gyroscope: [1, 2, 3] },
  },
};

test("back-neck mounting corrects inverted lateral and flexion directions to match physical motion", () => {
  const rawSensorRightTilt = anatomicalDegreesToQuaternion(0, -20, 0);
  const corrected = transformSensorQuaternion(rawSensorRightTilt, null, DEFAULT_MOUNTING);
  const angles = quaternionToAnatomicalDegrees(corrected);
  close(angles.flexion, 0);
  close(angles.lateral, +20);
  close(angles.axial, 0);

  const rawSensorForwardNod = anatomicalDegreesToQuaternion(-18, 0, 0);
  const correctedNod = transformSensorQuaternion(rawSensorForwardNod, null, DEFAULT_MOUNTING);
  const nodAngles = quaternionToAnatomicalDegrees(correctedNod);
  close(nodAngles.flexion, +18);
  close(nodAngles.lateral, 0);
  close(nodAngles.axial, 0);
});

test("rigid-body common rotation after neutral keeps all three relative angles strictly at 0°", () => {
  // Three IMUs fixed on a rigid jig with ~30° initial offset between C0/C4/C7,
  // zeroed at rest, then rotated together by an arbitrary 3D world rotation (~20°).
  const q70 = anatomicalDegreesToQuaternion(10, -5, 8);
  const q40 = multiplyQuaternion(q70, anatomicalDegreesToQuaternion(12, 8, -5));
  const q00 = multiplyQuaternion(q70, anatomicalDegreesToQuaternion(20, 15, 16));
  const commonWorldR = anatomicalDegreesToQuaternion(12, 12, 10);
  const rotatedSnapshot = {
    samples: {
      C0: { q: multiplyQuaternion(commonWorldR, q00) },
      C4: { q: multiplyQuaternion(commonWorldR, q40) },
      C7: { q: multiplyQuaternion(commonWorldR, q70) },
    },
  };
  const neutral = { C0: q00, C4: q40, C7: q70 };

  for (const preset of ["identity", "back-neck", "flat-up", "body-s06"]) {
    const data = frameSignals(rotatedSnapshot, neutral, { ...DEFAULT_MOUNTING, preset });
    for (const pair of ["C0C4", "C4C7", "C0C7"]) {
      close(data.relative[pair].flexion, 0);
      close(data.relative[pair].lateral, 0);
      close(data.relative[pair].axial, 0);
      close(data.relative[pair].total, 0);
    }
  }
});

test("single-axis inversion toggles flip only that axis without cross-axis coupling in combined poses", () => {
  // Base C7 at an arbitrary 3D attitude, C0 with exact relative pose (flexion 10°, lateral 20°, axial 15°).
  const q7 = anatomicalDegreesToQuaternion(25, -18, 30);
  const q0 = multiplyQuaternion(q7, anatomicalDegreesToQuaternion(10, 20, 15));
  const combined = {
    samples: {
      C0: { q: q0 },
      C4: { q: q7 },
      C7: { q: q7 },
    },
  };

  const base = frameSignals(combined, {}, { preset: "identity", invertFlexion: false, invertLateral: false, invertAxial: false });
  close(base.relative.C0C7.flexion, 10);
  close(base.relative.C0C7.lateral, 20);
  close(base.relative.C0C7.axial, 15);

  const flipLateral = frameSignals(combined, {}, { preset: "identity", invertFlexion: false, invertLateral: true, invertAxial: false });
  close(flipLateral.relative.C0C7.flexion, 10);
  close(flipLateral.relative.C0C7.lateral, -20);
  close(flipLateral.relative.C0C7.axial, 15);

  const flipFlexion = frameSignals(combined, {}, { preset: "identity", invertFlexion: true, invertLateral: false, invertAxial: false });
  close(flipFlexion.relative.C0C7.flexion, -10);
  close(flipFlexion.relative.C0C7.lateral, 20);
  close(flipFlexion.relative.C0C7.axial, 15);

  const flipAxial = frameSignals(combined, {}, { preset: "identity", invertFlexion: false, invertLateral: false, invertAxial: true });
  close(flipAxial.relative.C0C7.flexion, 10);
  close(flipAxial.relative.C0C7.lateral, 20);
  close(flipAxial.relative.C0C7.axial, -15);
});

test("relative angles output flexion, lateral and axial separately per node pair", () => {
  const pureFlex = {
    samples: {
      C0: { q: conjugateByMount(anatomicalDegreesToQuaternion(30, 0, 0), invBackNeck), acceleration: [0, 9.81, 0], gyroscope: [1, 2, 3] },
      C4: { q: conjugateByMount(anatomicalDegreesToQuaternion(15, 0, 0), invBackNeck), acceleration: [0, 9.81, 0], gyroscope: [1, 2, 3] },
      C7: { q: conjugateByMount(anatomicalDegreesToQuaternion(0, 0, 0), invBackNeck), acceleration: [0, 9.81, 0], gyroscope: [1, 2, 3] },
    },
  };
  const flexData = frameSignals(pureFlex);
  close(flexData.nodes.C0.orientation[0], 30);
  close(flexData.nodes.C4.orientation[0], 15);
  close(flexData.relative.C0C4.flexion, 15);
  close(flexData.relative.C0C4.lateral, 0);
  close(flexData.relative.C0C4.axial, 0);
  close(flexData.relative.C4C7.flexion, 15);
  close(flexData.relative.C0C7.flexion, 30);

  const combined = frameSignals(backNeckSnapshot);
  close(combined.relative.C0C7.flexion, 30);
  close(combined.relative.C0C7.lateral, 12);
  close(combined.relative.C0C7.axial, -18);
  close(combined.relative.C4C7.flexion, 15);
  close(combined.relative.C4C7.lateral, 4);
  close(combined.relative.C4C7.axial, -6);

  const neutral = Object.fromEntries(Object.entries(backNeckSnapshot.samples).map(([node, sample]) => [node, sample.q]));
  const zero = frameSignals(backNeckSnapshot, neutral);
  for (const node of ["C0", "C4", "C7"]) {
    for (let i = 0; i < 3; i++) close(zero.nodes[node].orientation[i], 0);
  }
  for (const rel of Object.values(zero.relative)) {
    close(rel.flexion, 0); close(rel.lateral, 0); close(rel.axial, 0);
  }
  assert.deepEqual(zero.nodes.C0.acceleration, [0, 9.81, 0]);
});

test("optional vectors remain absent rather than becoming fictitious zero readings", () => {
  for (const line of ['{"seq":1,"node":"C0","q":[1,0,0,0]}', "IMU,1,C0,0,1,0,0,0,3"]) {
    const sample = parseTelemetryLine(line).samples[0];
    assert.equal(sample.acceleration, null); assert.equal(sample.gyroscope, null);
  }
  assert.throws(() => parseTelemetryLine('{"seq":1,"node":"C0","q":[1,0,0,0],"accel":[1,2]}'));
});

test("session axis preserves irregular device intervals and isolates clock resets", () => {
  const first = { timestampUs: 1_000_000, receivedAt: 10_000, ...sessionPosition(null, {}) };
  const second = { timestampUs: 1_175_000, receivedAt: 10_010 };
  Object.assign(second, sessionPosition(first, second));
  close(second.sessionSeconds, 0.175); assert.equal(second.clockReset, false);
  const reset = sessionPosition(second, { timestampUs: 0, receivedAt: 10_110 });
  close(reset.sessionSeconds, 0.275); assert.equal(reset.clockReset, true);
  const history = [first, second, { sessionSeconds: 0.8 }];
  assert.equal(nearestFrameIndex(history, 0.17), 1); assert.equal(nearestFrameIndex(history, -10), 0);
  assert.equal(nearestFrameIndex(history, 5), 2); assert.equal(nearestFrameIndex([], 1), -1);
});

test("display decimation retains brief peaks, missing data and Euler wrap breaks", () => {
  const points = Array.from({ length: 10_000 }, (_, i) => ({ time: i, value: i === 4312 ? 99 : 0 }));
  const envelope = envelopePoints(points, 100);
  assert.ok(envelope.some((point) => point.value === 99)); assert.ok(envelope.length <= 400);
  const gaps = envelopePoints([{ time: 0, value: 179 }, { time: 1, value: -179 }, { time: 2, value: null }], 1, true);
  assert.ok(gaps.find((point) => point.time === 1).gap);
  assert.ok(gaps.some((point) => point.value === null));
});
