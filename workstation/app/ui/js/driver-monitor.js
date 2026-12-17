import { DRIVER_RULES, DRIVE_LABELS, createHolds, DownwardVisits, NodCycles } from "./driver-rules.js";
export { DRIVER_RULES };
const wrap = (degrees) => ((degrees + 180) % 360 + 360) % 360 - 180;
const relative = (angles, reference) => angles.map((angle, axis) => wrap(angle - reference[axis]));

export class DriverMonitor {
  constructor() { this.reset(); }

  reset() {
    this.reference = null;
    this.calibrating = false;
    this.breakStream();
  }

  startReference() { this.reset(); this.calibrating = true; }

  breakStream() {
    this.last = null;
    this.candidate = null;
    this.holds = createHolds();
    this.nod = new NodCycles();
    this.visits = new DownwardVisits();
    this.notice = null;
  }

  update(t, angles, gap = false) {
    if (!Number.isFinite(t) || angles.length !== 3 || !angles.every(Number.isFinite)) {
      this.breakStream(); return null;
    }
    if (gap || this.last !== null && (t < this.last || t - this.last > DRIVER_RULES.maxGapMs)) this.breakStream();
    if (this.last === t) return null;
    this.last = t;
    if (this.calibrating) return this.calibrate(t, angles);
    if (!this.reference) return { phase: "waiting" };
    const offsets = relative(angles, this.reference), events = [], active = [];
    const [pitch, roll, yaw] = offsets;
    const health = [];
    for (const hold of this.holds) {
      const { key, axis, sign, tiers, combined } = hold;
      const value = combined && pitch < 18 ? 0 : offsets[axis] * sign;
      let tier = 0;
      for (const [index, timer] of tiers.entries()) {
        if (timer.step(t, value)) tier = index + 1;
      }
      if (tier) {
        const isHealth = key.startsWith("health-");
        const level = isHealth ? 1 : (key === "drive-down" && tier === 3 ? 3 : 2);
        const event = { key, label: DRIVE_LABELS[key], level, tier, axis, value: angles[axis] };
        (isHealth ? health : active).push(event);
        if (tier > hold.level) events.push(event);
      }
      hold.level = tier;
    }
    const nod = this.nod.step(t, pitch, roll, yaw);
    const repeated = this.visits.step(t, pitch, yaw);
    const key = nod ?? (repeated ? "drive-repeat" : null);
    if (key) {
      const event = { key, label: DRIVE_LABELS[key], level: nod ? 3 : 2, axis: 0, value: angles[0] };
      events.push(event);
      if (!this.notice || this.notice.until <= t || this.notice.event.level <= event.level)
        this.notice = { event, until: t + 4000 };
    }
    if (this.notice && this.notice.until > t) active.unshift(this.notice.event);
    active.sort((a, b) => b.level - a.level);
    return { phase: "tracking", active, health, events };
  }

  calibrate(t, angles) {
    let base = this.candidate;
    const offsets = base ? relative(angles, base.angles) : [0, 0, 0];
    if (!base || offsets.some((angle, i) =>
      Math.max(base.max[i], angle) - Math.min(base.min[i], angle) > DRIVER_RULES.referenceSpread)) {
      this.candidate = { t, angles: [...angles], min: [0, 0, 0], max: [0, 0, 0], sums: [0, 0, 0], count: 1 };
      return { phase: "calibrating", progress: 0 };
    }
    for (const [i, angle] of offsets.entries()) {
      base.min[i] = Math.min(angle, base.min[i]); base.max[i] = Math.max(angle, base.max[i]); base.sums[i] += angle;
    }
    base.count += 1;
    const progress = Math.min(1, (t - base.t) / DRIVER_RULES.referenceMs);
    if (progress < 1 || base.count < 8) return { phase: "calibrating", progress };
    this.reference = base.angles.map((angle, i) => wrap(angle + base.sums[i] / base.count));
    this.calibrating = false; this.candidate = null;
    return { phase: "tracking", active: [], health: [], events: [] };
  }
}
