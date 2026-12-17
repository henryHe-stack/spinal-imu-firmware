// Angle bands from Luo et al., 10.1038/s41378-023-00613-0, and project slide 13.
// Match the upstream overall direction thresholds; nod is an independent cue.
export const ALERT_SETTINGS = Object.freeze({
  mildMs: 10_000, severeMs: 10_000, maxGapMs: 200, soundCooldownMs: 30_000,
  nodAmplitude: 15, nodSpeed: 45, nodRiseMs: 800, nodCycleMs: 1500,
  nodReturn: 5, nodConfirm: 12, nodCount: 3, nodWindowMs: 6000,
});
export const ALERT_BANDS = Object.freeze([[15, 30], [5, 10]].map(Object.freeze));
const directions = [
  ["forward", "前屈", 0, 1],
  ["right", "右侧倾", 1, -1],
  ["left", "左侧倾", 1, 1],
];

export class PostureAlerts {
  constructor() { this.reset(); }

  reset() {
    this.last = null;
    this.holds = directions.map(() => ({ mild: null, severe: null, level: 0 }));
    this.nod = null;
    this.recent = [];
    this.nods = [];
  }

  update({ t, flexion, lateral }, discontinuity = false) {
    if (![t, flexion, lateral].every(Number.isFinite)) { this.reset(); return null; }
    if (discontinuity || (this.last !== null && (t < this.last || t - this.last > ALERT_SETTINGS.maxGapMs))) this.reset();
    if (t === this.last) return null;
    this.last = t;
    const angles = [flexion, lateral], posture = [], events = [];
    for (const [i, [key, label, axis, sign]] of directions.entries()) {
      const [mild, severe] = ALERT_BANDS[axis];
      const hold = this.holds[i], value = sign * angles[axis];
      hold.mild = (axis === 0 ? value >= mild - 1e-9 : value > mild + 1e-9) ? hold.mild ?? t : null;
      hold.severe = value >= severe ? hold.severe ?? t : null;
      const mildFor = hold.mild === null ? 0 : t - hold.mild;
      const severeFor = hold.severe === null ? 0 : t - hold.severe;
      const level = severeFor >= ALERT_SETTINGS.severeMs ? 2 : mildFor >= ALERT_SETTINGS.mildMs ? 1 : 0;
      const entry = { key, label, level, axis, value: angles[axis], seconds: (level === 2 ? severeFor : mildFor) / 1000 };
      if (level) posture.push(entry);
      if (level > hold.level) events.push(entry);
      hold.level = level;
    }
    this.nods = this.nods.filter((time) => t - time <= ALERT_SETTINGS.nodWindowMs);
    const priorNods = this.nods.length;
    this.detectNod(t, flexion);
    if (priorNods < ALERT_SETTINGS.nodCount && this.nods.length >= ALERT_SETTINGS.nodCount)
      events.push({ key: "nod", label: "短时间重复点头", level: 2, axis: 0, value: flexion, count: this.nods.length });
    return { posture, nods: this.nods.length, events };
  }

  detectNod(t, angle) {
    const cfg = ALERT_SETTINGS;
    if (this.nod) {
      if (angle >= this.nod.base + cfg.nodConfirm) this.nod.confirmed = true;
      if (angle <= this.nod.base + cfg.nodReturn) {
        if (this.nod.confirmed && t - this.nod.t <= cfg.nodCycleMs) this.nods.push(t);
        this.nod = null;
        this.recent = [];
      }
      return;
    }
    this.recent = this.recent.filter((sample) => t - sample.t <= cfg.nodRiseMs);
    if (angle >= cfg.nodAmplitude) {
      const start = this.recent.find(({ t: startTime, base }) => {
        const rise = angle - base;
        return rise >= cfg.nodAmplitude && rise * 1000 >= cfg.nodSpeed * (t - startTime);
      });
      if (start) {
        const previous = this.recent.at(-1);
        this.nod = { ...start, confirmed: previous.base >= start.base + cfg.nodConfirm };
        return;
      }
    }
    this.recent.push({ t, base: angle });
  }
}
