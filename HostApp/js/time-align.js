// IMU/camera time alignment for the browser workstation.
//
// The firmware timestamp is the MCU read midpoint, not the BNO055 sample
// instant. The three nodes are read sequentially (C0 -> C4 -> C7), so a frame
// must never be treated as one synchronous sample. This module keeps one
// timestamped buffer per node and offers two deliberately simple strategies:
//
//   nearest - pick the closest sample per node (baseline, no interpolation)
//   slerp   - fit host = a * device + b, then SLERP each node to the camera time
//
// Clock pairs may come from FSYNC captures or, as a fallback, from frame
// arrival times. Arrival pairs contain the minimum transport latency, so the
// fitted offset is biased by that latency; this is intentionally documented
// instead of hidden.

import { normalizeQuaternion, slerpQuaternion } from "./math.js";

export const TIME_ALIGN_NODES = Object.freeze(["C0", "C4", "C7"]);

const DEFAULT_MAX_GAP_MS = 60;
const DEFAULT_BIN_SECONDS = 2;

function normalizePair(pair) {
  if (Array.isArray(pair)) return { deviceUs: pair[0], hostUs: pair[1] };
  return { deviceUs: pair?.deviceUs, hostUs: pair?.hostUs };
}

function quaternionOf(value) {
  if (!value) return null;
  const q = Array.isArray(value) ? { w: value[0], x: value[1], y: value[2], z: value[3] } : value;
  const components = [q.w, q.x, q.y, q.z];
  if (!components.every(Number.isFinite)) return null;
  const norm = Math.hypot(...components);
  return Number.isFinite(norm) && norm >= 1e-12 ? q : null;
}

function samplesOf(frame) {
  if (Array.isArray(frame?.samples)) return frame.samples;
  if (frame?.samples && typeof frame.samples === "object") return Object.values(frame.samples);
  return [];
}

function hasSampleTime(sample) {
  return sample && sample.valid !== false && sample.sampleTimeKnown !== false
    && Number.isFinite(sample.timestampUs);
}

function usableSample(sample) {
  return hasSampleTime(sample) && quaternionOf(sample.q) !== null;
}

// Fit host_us = a * device_us + b. For arrival-time pairs, one minimum-delay
// pair per bin is used (lower envelope); this rejects the long tail of USB,
// Bluetooth, and scheduler latency without needing an absolute clock.
export function fitAffineClock(pairs, options = {}) {
  return fitClock(pairs, options, false);
}

function fitClock(pairs, options, arrival) {
  const normalized = (pairs ?? [])
    .map(normalizePair)
    .filter((pair) => Number.isFinite(pair.deviceUs) && Number.isFinite(pair.hostUs))
    .sort((a, b) => a.deviceUs - b.deviceUs);
  if (!normalized.length) throw new Error("time alignment needs at least one device/host clock pair");

  let selected = normalized;
  if (arrival) {
    const binSeconds = options.binSeconds ?? DEFAULT_BIN_SECONDS;
    if (!Number.isFinite(binSeconds) || binSeconds <= 0) throw new Error("binSeconds must be positive");
    const bins = new Map();
    for (const pair of normalized) {
      const key = Math.floor(pair.deviceUs / 1e6 / binSeconds);
      const delayUs = pair.hostUs - pair.deviceUs;
      const previous = bins.get(key);
      if (!previous || delayUs < previous.delayUs) bins.set(key, { ...pair, delayUs });
    }
    selected = [...bins.values()];
  }

  const meanX = selected.reduce((sum, pair) => sum + pair.deviceUs, 0) / selected.length;
  const meanY = selected.reduce((sum, pair) => sum + pair.hostUs, 0) / selected.length;
  let covariance = 0;
  let variance = 0;
  for (const pair of selected) {
    const dx = pair.deviceUs - meanX;
    covariance += dx * (pair.hostUs - meanY);
    variance += dx * dx;
  }
  const a = variance > 0 ? covariance / variance : 1;
  if (!Number.isFinite(a) || a < 0.9 || a > 1.1) {
    throw new Error("clock scale out of range; check time units and session");
  }
  const b = meanY - a * meanX;
  let squared = 0;
  for (const pair of selected) {
    const residual = a * pair.deviceUs + b - pair.hostUs;
    squared += residual * residual;
  }
  return makeClock(a, b, Math.sqrt(squared / selected.length), selected.length);
}

function makeClock(a, b, rmsUs, count) {
  return {
    a,
    b,
    rmsUs,
    count,
    toHost: (deviceUs) => a * deviceUs + b,
  };
}

// Build arrival pairs from HostApp-style frames. receivedAt is Date.now() in
// milliseconds; FSYNC integrations should call fitAffineClock directly with
// the captured host microseconds instead.
export function clockPairsFromFrames(frames) {
  const pairs = [];
  let epoch;
  for (const frame of frames ?? []) {
    epoch = checkEpoch(epoch, frame);
    const samples = samplesOf(frame);
    const reference = samples.find((sample) => sample?.node === "C4" && usableSample(sample));
    const hostUs = Number.isFinite(frame.receivedAtUs)
      ? frame.receivedAtUs
      : (Number.isFinite(frame.receivedAt) ? frame.receivedAt * 1000 : NaN);
    if (!reference || !Number.isFinite(hostUs)) continue;
    pairs.push({ deviceUs: reference.timestampUs, hostUs });
  }
  return pairs;
}

export function fitClockFromFrames(frames, options = {}) {
  return fitClock(clockPairsFromFrames(frames), options, true);
}

function checkEpoch(current, frame) {
  const epoch = frame?.sourceEpoch;
  if (current != null && epoch != null && current !== epoch) {
    throw new Error("time alignment requires one device session");
  }
  return epoch ?? current;
}

class NodeBuffer {
  constructor(maxSamples = 512) {
    this.maxSamples = Math.max(2, maxSamples);
    this.times = [];
    this.quaternions = [];
  }

  push(sample, clock) {
    const q = quaternionOf(sample?.q);
    if (!hasSampleTime(sample) || !q) return false;
    const hostUs = clock.toHost(sample.timestampUs);
    if (!Number.isFinite(hostUs)) return false;
    // Samples must arrive in order; a duplicate/backward timestamp is ignored
    // instead of corrupting the bracket used by SLERP.
    if (this.times.length && hostUs <= this.times[this.times.length - 1]) return false;
    this.times.push(hostUs);
    this.quaternions.push(normalizeQuaternion(q));
    if (this.times.length > this.maxSamples) {
      this.times.shift();
      this.quaternions.shift();
    }
    return true;
  }

  nearest(tHostUs) {
    if (!this.times.length) return null;
    let low = 0;
    let high = this.times.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.times[middle] < tHostUs) low = middle + 1;
      else high = middle;
    }
    if (low > 0 && Math.abs(this.times[low - 1] - tHostUs) <= Math.abs(this.times[low] - tHostUs)) {
      low -= 1;
    }
    return this.result(low, tHostUs, "nearest");
  }

  interp(tHostUs, maxGapMs) {
    if (!this.times.length) return null;
    if (tHostUs <= this.times[0]) return this.result(0, tHostUs, tHostUs === this.times[0] ? "exact" : "edge");
    const last = this.times.length - 1;
    if (tHostUs >= this.times[last]) return this.result(last, tHostUs, tHostUs === this.times[last] ? "exact" : "edge");
    let low = 0;
    let high = last;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.times[middle] < tHostUs) low = middle + 1;
      else high = middle;
    }
    const t0 = this.times[low - 1];
    const t1 = this.times[low];
    if (tHostUs === t1) return this.result(low, tHostUs, "exact");
    if (t1 - t0 > maxGapMs * 1000) return null;
    const u = (tHostUs - t0) / (t1 - t0);
    return {
      q: slerpQuaternion(this.quaternions[low - 1], this.quaternions[low], u),
      timestampUs: tHostUs,
      sampleTimestampUs: t0 + u * (t1 - t0),
      ageMs: 0,
      mode: "slerp",
    };
  }

  result(index, tHostUs, mode) {
    return {
      q: this.quaternions[index],
      timestampUs: this.times[index],
      sampleTimestampUs: this.times[index],
      ageMs: Math.abs(tHostUs - this.times[index]) / 1000,
      mode,
    };
  }
}

export class TimeAligner {
  constructor({ clock, strategy = "slerp", maxGapMs = DEFAULT_MAX_GAP_MS, maxSamples = 512 } = {}) {
    if (typeof clock?.toHost !== "function") throw new Error("TimeAligner requires a clock with toHost(deviceUs)");
    if (strategy !== "nearest" && strategy !== "slerp") {
      throw new Error(`unknown time alignment strategy: ${strategy}`);
    }
    this.clock = clock;
    this.strategy = strategy;
    if (!Number.isFinite(maxGapMs) || maxGapMs <= 0) throw new Error("maxGapMs must be positive");
    if (!Number.isSafeInteger(maxSamples) || maxSamples < 2) throw new Error("maxSamples must be an integer >= 2");
    this.maxGapMs = maxGapMs;
    this.buffers = Object.fromEntries(TIME_ALIGN_NODES.map((node) => [node, new NodeBuffer(maxSamples)]));
  }

  pushFrame(frame) {
    this.sourceEpoch = checkEpoch(this.sourceEpoch, frame);
    let accepted = 0;
    for (const sample of samplesOf(frame)) {
      if (!TIME_ALIGN_NODES.includes(sample?.node)) continue;
      const buffer = this.buffers[sample.node];
      if (buffer && buffer.push(sample, this.clock)) accepted += 1;
    }
    return accepted;
  }

  align(cameraFrame) {
    const tHostUs = Number.isFinite(cameraFrame?.hostTimestampUs)
      ? cameraFrame.hostTimestampUs
      : cameraFrame?.timestampUs;
    if (!Number.isFinite(tHostUs)) throw new Error("camera frame needs timestampUs in host microseconds");
    const samples = {};
    let maxAgeMs = 0;
    let valid = true;
    for (const node of TIME_ALIGN_NODES) {
      const buffer = this.buffers[node];
      const read = this.strategy === "nearest" ? buffer.nearest(tHostUs) : buffer.interp(tHostUs, this.maxGapMs);
      if (!read) {
        valid = false;
        samples[node] = null;
        maxAgeMs = Number.POSITIVE_INFINITY;
        continue;
      }
      maxAgeMs = Math.max(maxAgeMs, read.ageMs);
      samples[node] = {
        q: read.q,
        timestampUs: read.timestampUs,
        sampleTimestampUs: read.sampleTimestampUs,
        ageMs: read.ageMs,
        mode: read.mode,
      };
    }
    const stale = !valid || maxAgeMs > this.maxGapMs;
    return {
      timestampUs: tHostUs,
      strategy: this.strategy,
      samples,
      valid,
      stale,
      maxAgeMs,
      quality: stale ? 0 : Math.max(0, 1 - maxAgeMs / this.maxGapMs),
    };
  }

  reset() {
    this.sourceEpoch = undefined;
    for (const buffer of Object.values(this.buffers)) {
      buffer.times.length = 0;
      buffer.quaternions.length = 0;
    }
  }
}

// Batch helper for offline CSV/rosbag replay. Camera timestamps are host
// microseconds (exposure midpoint when available). IMU frames may be the
// HostApp snapshot object or a plain samples array with receivedAt[Us].
export function alignFrames(imuFrames, cameraFrames, options = {}) {
  const frames = imuFrames ?? [];
  const clock = options.clock ?? fitClockFromFrames(frames, options);
  // Offline replay must retain the whole recording, unlike the live buffer.
  const maxSamples = Math.max(2, frames.reduce((n, frame) => n + samplesOf(frame).length, 0));
  const aligner = new TimeAligner({ ...options, clock, maxSamples });
  for (const frame of frames) aligner.pushFrame(frame);
  const aligned = (cameraFrames ?? []).map((frame) => aligner.align(frame));
  return { clock, aligned };
}
