export const POSE_CHECK_PERIOD_US = 20_000;
export const POSE_CHECK_DURATION_US = 29_000_000;
export const POSE_CHECK_MOVES = [
  ["前屈", "flexion", 20], ["后仰", "flexion", -20],
  ["右倾", "lateral", -15], ["左倾", "lateral", 15],
  ["左转", "axial", 25], ["右转", "axial", -25],
];

export function poseCheckSample(timeUs) {
  const elapsed = timeUs - 3_000_000, stepUs = 4_000_000;
  const move = POSE_CHECK_MOVES[Math.floor(elapsed / stepUs)];
  const [, axis, peak] = move ?? ["静止", "flexion", 0];
  const t = move ? (elapsed % stepUs) / 1_000_000 : 0;
  const angle = peak * Math.min(t, 1, 4 - t);
  const rate = peak * (t < 1 ? 1 : t >= 3 ? -1 : 0);
  // Raw axes compensate for the default rear-neck preset in the display.
  const axisIndex = { flexion: 0, lateral: 2, axial: 1 }[axis];
  const direction = axis === "flexion" ? -1 : 1;
  const theta = angle * direction * Math.PI / 180;
  const xyz = [0, 0, 0], gyroscope = [0, 0, 0];
  xyz[axisIndex] = Math.sin(theta / 2);
  gyroscope[axisIndex] = direction * rate;
  const acceleration = [0, 9.81, 0];
  if (axisIndex === 0) { acceleration[1] *= Math.cos(theta); acceleration[2] = -9.81 * Math.sin(theta); }
  if (axisIndex === 2) { acceleration[0] = 9.81 * Math.sin(theta); acceleration[1] *= Math.cos(theta); }
  return { q: { w: Math.cos(theta / 2), x: xyz[0], y: xyz[1], z: xyz[2] }, acceleration, gyroscope };
}
