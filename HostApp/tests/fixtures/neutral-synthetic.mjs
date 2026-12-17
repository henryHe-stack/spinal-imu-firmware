// Synthetic geometry only. Make the near ear, eye and shoulder a consistent
// right-side triple even when the distant side reports higher visibility.
function reference(name, pitch, offset, width, height) {
  const points = Array.from({ length: 33 }, () => ({ x: 0, y: 0, visibility: 0 }));
  const set = (index, x, y, z) => {
    points[index] = { x: x * height / width, y, z, visibility: z > 0 ? 0.99 : 0.95, presence: 1 };
  };
  const earX = 0.5 * width / height + offset * 0.24;
  set(8, earX, 0.32, -0.1);
  set(5, earX + 0.06, 0.32 - Math.tan(pitch * Math.PI / 180) * 0.06, -0.1);
  set(12, 0.5 * width / height, 0.56, -0.1);
  set(0, earX + 0.11, 0.34, 0);
  set(7, earX + 0.01, 0.32, 0.1);
  set(2, earX + 0.07, 0.31, 0.1);
  set(11, 0.5 * width / height + 0.02, 0.56, 0.1);
  return { name, width, height, landmarks: [points], pitch, offset };
}

export const references = [
  reference("low pitch", 24, 0, 1280, 720),
  reference("high pitch", 39, 0.12, 960, 720),
  reference("central", 31.5, 0.044, 1280, 720),
  reference("negative offset", 32, -0.09, 720, 720),
];
