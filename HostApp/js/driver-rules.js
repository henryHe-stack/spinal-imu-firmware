// Engineering trial values. These are neck angles, not gaze or vehicle signals.
export const DRIVER_RULES = Object.freeze({
  referenceMs: 2000, referenceSpread: 3, maxGapMs: 200, returnMs: 600,
  jitterMs: 160, windowMs: 30000, cumulativeMs: 10000, minVisitMs: 700,
});

export const DRIVE_LABELS = Object.freeze({
  "drive-left": "持续左转头", "drive-right": "持续右转头",
  "drive-down": "持续低头", "drive-combined": "持续低头并转头",
  "drive-tilt-left": "持续左侧屈", "drive-tilt-right": "持续右侧屈",
  "drive-repeat": "反复低头", "drive-nod": "连续点头·休息提醒",
  "drive-dip": "反复垂头·休息提醒",
  "health-forward": "长时间前屈", "health-back": "长时间后仰",
  "health-tilt-left": "长时间左侧屈", "health-tilt-right": "长时间右侧屈",
  "health-left": "长时间左转头", "health-right": "长时间右转头",
});

// Independent continuous timers. Brief excursions just below threshold freeze
// accrued time, never credit it. Returning to centre or reversing clears it.
export class Dwell {
  constructor(limit, duration, margin = 3) {
    Object.assign(this, { limit, duration, margin });
    this.reset();
  }
  reset() { this.last = this.below = null; this.elapsed = 0; this.active = false; }
  step(t, value) {
    if (value < this.limit) {
      this.below ??= t;
      if (this.active) {
        if (value >= this.limit - this.margin) this.below = null;
        else if (t - this.below >= DRIVER_RULES.returnMs) this.reset();
      } else if (value < this.limit - this.margin || t - this.below >= DRIVER_RULES.jitterMs) this.reset();
      return this.active;
    }
    if (this.below !== null && !this.active && t - this.below >= DRIVER_RULES.jitterMs) this.reset();
    if (this.last !== null && this.below === null) this.elapsed += t - this.last;
    this.last = t; this.below = null;
    this.active ||= this.elapsed >= this.duration;
    return this.active;
  }
}

// Pure yaw (mirrors, shoulder checks, scanning an intersection) never contributes
// to the cumulative distraction counter, even when it changes sides repeatedly.
export class DownwardVisits {
  constructor() { this.visits = []; this.current = null; this.below = null; this.triggered = false; }
  step(t, pitch, yaw) {
    const { windowMs, minVisitMs, cumulativeMs } = DRIVER_RULES;
    const cutoff = t - windowMs;
    while (this.visits[0]?.end <= cutoff) this.visits.shift();
    const down = pitch >= 20 && (Math.abs(yaw) < 25 || pitch >= 30);
    if (down) {
      if (!this.current || this.below !== null && t - this.below >= 400) {
        this.current = { end: t, spans: [] };
        this.visits.push(this.current);
      }
      if (this.below !== null || !this.current.spans.length)
        this.current.spans.push({ start: t, end: t });
      this.current.spans.at(-1).end = t;
      this.current.end = t;
      this.below = null;
    } else if (this.current) {
      this.below ??= t;
      if (t - this.below >= 400) this.current = null;
    }
    let sum = 0, count = 0, currentDuration = 0;
    for (const visit of this.visits) {
      const { spans } = visit;
      while (spans.length && spans[0].end <= cutoff) spans.shift();
      const ms = spans.reduce((duration, span) => duration + span.end - Math.max(span.start, cutoff), 0);
      if (visit === this.current) currentDuration = ms;
      if (ms >= minVisitMs) { sum += ms; count++; }
    }
    const eligible = count >= 3 && sum >= cumulativeMs;
    if (!eligible) this.triggered = false;
    if (this.triggered || !eligible || !down || currentDuration < minVisitMs) return false;
    this.triggered = true;
    return true;
  }
}

// Count a full sagittal excursion only after return. Require multiple samples
// near the peak and a quiet yaw/roll interval, not a single road-shock spike.
export class NodCycles {
  constructor() { this.clearCycle(); this.times = []; }
  clearCycle() { this.base = null; this.peak = -Infinity; this.above = null; this.confirmed = false; }
  step(t, pitch, roll, yaw) {
    this.times = this.times.filter(p => t - p.t <= 15000);
    if (Math.abs(yaw) >= 20 || Math.abs(roll) >= 12) { this.clearCycle(); return null; }
    if (this.base === null) {
      if (Math.abs(pitch) <= 6) this.base = { t, pitch };
      return null;
    }
    const rise = pitch - this.base.pitch;
    if (rise <= 4 && this.peak < 8) {
      // Refresh the time while stable, but do not move the baseline up each
      // sample as a gradual dip starts.
      if (pitch <= this.base.pitch || t - this.base.t > 1000)
        this.base = Math.abs(pitch) <= 6 ? { t, pitch } : null;
      else if (rise <= 0.5) this.base.t = t;
      return null;
    }
    if (rise <= 4) {
      let event = null;
      const elapsed = t - this.base.t;
      if (this.confirmed && elapsed >= 180 && elapsed <= 3000 && this.peak >= 10 &&
          (elapsed <= 1500 || this.peak < 20)) {
        const fast = this.fast && elapsed <= 1500;
        this.times.push({ t, fast });
        if (this.times.filter(p => p.fast && t - p.t <= 6000).length >= 3) event = "drive-nod";
        else if (this.times.length >= 3) event = "drive-dip";
        if (event) this.times = [];
      }
      this.clearCycle();
      if (Math.abs(pitch) <= 6) this.base = { t, pitch };
      return event;
    }
    if (t - this.base.t > 3000) { this.clearCycle(); return null; }
    if (rise > this.peak) {
      this.peak = rise;
      const riseMs = t - this.base.t;
      this.fast = rise >= 15 && pitch >= 15 && riseMs <= 800 && rise * 1000 >= 45 * riseMs;
    }
    if (rise >= 8 && pitch >= 8) {
      this.above ??= t;
      if (t - this.above >= 60) this.confirmed = true;
    } else this.above = null;
    return null;
  }
}

// Each tier owns its timer, so a momentary deeper bend never inherits an
// earlier, milder hold. Pure yaw has a conservative minimum even at 60°.
export function createHolds() {
  const holds = [];
  function add(key, axis, sign, tiers, combined = false) {
    holds.push({ key, axis, sign, combined, tiers: tiers.map(([limit, ms]) => new Dwell(limit, ms)), level: 0 });
  }
  add("drive-down", 0, 1, [[20, 4000], [30, 2500], [45, 1500]]);
  for (const [side, sign] of [["left", 1], ["right", -1]]) {
    add("drive-" + side, 2, sign, [[35, 3500], [60, 3000]]);
    add("drive-combined", 2, sign, [[25, 4000]], true);
    add("drive-tilt-" + side, 1, sign, [[20, 5000]]);
    add("health-" + side, 2, sign, [[20, 60000], [30, 20000]]);
    add("health-tilt-" + side, 1, sign, [[8, 60000], [15, 20000]]);
  }
  add("health-forward", 0, 1, [[15, 60000], [30, 20000]]);
  add("health-back", 0, -1, [[15, 60000], [25, 20000]]);
  return holds;
}
