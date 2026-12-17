// User-approved neutral examples, 2026-12-06. Extracted with the bundled
// Pose Landmarker Lite in IMAGE mode; these are image angles, not IMU angles.
export const PHOTO_NEUTRAL_REFERENCE = Object.freeze({
  name: "四张侧坐照片中立位",
  count: 4,
  targetPitch: 31.5,
  pitchTolerance: 8,
  targetOffset: 0.044,
  offsetTolerance: 0.145,
  // Observed: pitch 28.487–34.453 degrees; offset -0.03922–0.12668.
  // Allow roughly 5 degrees / 0.06 additional variation beyond the examples.
  observedPitch: [28.487312, 34.453477],
  observedOffset: [-0.039217, 0.126678],
});
