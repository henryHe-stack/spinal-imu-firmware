// Shared signal definitions: pose readouts, charts and timeline all consume
// the exact same pair-relative SO(3) computation and angle-level sign toggles.
import {
  DEFAULT_MOUNTING,
  nodeDisplayPose,
  quaternionAngleDegrees,
} from "./math.js";
import { segmentPose } from "./neck-relative.js";
import { NODE_IDS } from "./protocol.js";

export const AXIS_COLORS = ["#255fae", "#087468", "#975518"];
export const ANATOMICAL_AXES = [
  { key: "flexion", label: "前屈/后仰", shortLabel: "前屈/后仰", subtitle: "前屈+ / 后仰−", color: "#2867c4" },
  { key: "lateral", label: "侧倾", shortLabel: "侧倾", subtitle: "左倾+ / 右倾−", color: "#11999e" },
  { key: "axial", label: "旋转", shortLabel: "旋转", subtitle: "左转+ / 右转−", color: "#be8149" },
];
export const PAIRS = [
  { key: "C0C4", segment: "upper", label: "C0–C4", subtitle: "上颈段", color: "#2867c4" },
  { key: "C4C7", segment: "lower", label: "C4–C7", subtitle: "下颈段", color: "#11999e" },
  { key: "C0C7", segment: "overall", label: "C0–C7", subtitle: "整体", color: "#8b69b7" },
];
export const SIGNALS = {
  orientation: {
    label: "姿态角",
    unit: "°",
    axes: ["前屈/后仰", "侧倾", "旋转"],
    note: "姿态角 / ° · 前屈+ 后仰− · 左倾+ 右倾− · 左转+ 右转−",
  },
  acceleration: { label: "加速度", unit: "原始值", axes: ["X", "Y", "Z"], note: "加速度 / 传输原始值 · 单位以固件输出约定为准" },
  gyroscope: { label: "角速度", unit: "原始值", axes: ["X", "Y", "Z"], note: "角速度 / 传输原始值 · 单位以固件输出约定为准" },
};

export function signalMetadata(signal, snapshot) {
  const base = SIGNALS[signal];
  if (signal === "orientation" || snapshot?.vectorUnits !== "SI") return base;
  const unit = signal === "acceleration" ? "m/s²" : "°/s";
  return { ...base, unit, note: `${base.label} / ${unit} · 固件 BNO055 单位换算` };
}

export function frameSignals(snapshot, neutral = {}, mounting = DEFAULT_MOUNTING, { registration = null, reference = null, segments: resolved = null } = {}) {
  const nodes = {};
  for (const node of NODE_IDS) {
    const sample = snapshot.samples[node];
    const { angles } = nodeDisplayPose(sample.q, neutral[node], mounting);
    nodes[node] = {
      orientation: [angles.flexion, angles.lateral, angles.axial],
      acceleration: sample.acceleration ?? null,
      gyroscope: sample.gyroscope ?? null,
    };
  }
  const segments = resolved ?? segmentPose(snapshot, registration, reference, mounting);
  if (snapshot.nativeFrame) {
    const values = snapshot.nativeAngles;
    const signed = values?.every(Number.isFinite) ? { flexion: values[0], lateral: values[1], axial: values[2] } : null;
    const nearSingular = !!signed && Math.abs(signed.lateral) >= 75;
    segments.overall = { signed, nearSingular, reason: !signed ? "无有效 D0 角度" : nearSingular ? "接近侧屈奇异位" : "D0" };
  }
  const relative = Object.fromEntries(PAIRS.map(({ key, segment }) => {
    const { q, signed } = segments[segment];
    return [key, {
      flexion: signed?.flexion ?? null,
      lateral: signed?.lateral ?? null,
      axial: signed?.axial ?? null,
      total: q ? quaternionAngleDegrees(q) : null,
    }];
  }));
  return { nodes, relative, segments };
}

// The device may restart or wrap its timestamp. Keep a monotonic session axis
// without rewriting the raw timestamp: only that transition uses host elapsed
// time, and the renderer breaks the trace there rather than joining the reset.
export function sessionPosition(previous, snapshot) {
  if (!previous) return { sessionSeconds: 0, clockReset: false };
  const deviceDelta = (snapshot.timestampUs - previous.timestampUs) / 1_000_000;
  const clockReset = deviceDelta < 0;
  const delta = deviceDelta > 0 ? deviceDelta : Math.max(0.001, (snapshot.receivedAt - previous.receivedAt) / 1000);
  return { sessionSeconds: previous.sessionSeconds + delta, clockReset };
}

export function nearestFrameIndex(history, time) {
  if (!history.length) return -1;
  let low = 0, high = history.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (history[middle].sessionSeconds < time) low = middle + 1;
    else high = middle;
  }
  return low > 0 && Math.abs(history[low - 1].sessionSeconds - time) <= Math.abs(history[low].sessionSeconds - time) ? low - 1 : low;
}

// Min/max binning keeps brief motion peaks while bounding drawing work by
// viewport width. The order within each bin is preserved. Nulls break a trace;
// wrapping Euler angles break at ±180° instead of drawing false vertical spikes.
export function envelopePoints(points, bins, breakAtWrap = false) {
  const result = [], size = Math.max(1, Math.ceil(points.length / Math.max(1, bins)));
  for (let start = 0; start < points.length; start += size) {
    const end = Math.min(start + size, points.length);
    const selected = new Set([start, end - 1]);
    let min = -1, max = -1;
    for (let i = start; i < end; i += 1) {
      if (!Number.isFinite(points[i].value) || points[i].gap || (breakAtWrap && i > 0 && Math.abs(points[i].value - points[i - 1].value) > 180)) {
        selected.add(i); if (i > start) selected.add(i - 1);
      }
      if (!Number.isFinite(points[i].value)) continue;
      if (min === -1 || points[i].value < points[min].value) min = i;
      if (max === -1 || points[i].value > points[max].value) max = i;
    }
    if (min !== -1) { selected.add(min); selected.add(max); }
    for (const i of [...selected].sort((a, b) => a - b)) result.push({ ...points[i], gap: points[i].gap || (breakAtWrap && i > 0 && Math.abs(points[i].value - points[i - 1].value) > 180) });
  }
  return result;
}
