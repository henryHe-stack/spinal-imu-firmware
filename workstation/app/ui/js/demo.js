import { anatomicalDegreesToQuaternion, conjugateByMount, inverseQuaternion, MOUNTING_PRESETS } from "./math.js";
import { NODE_IDS } from "./protocol.js";
import { POSE_CHECK_DURATION_US, POSE_CHECK_PERIOD_US, poseCheckSample } from "./pose-fixture.js";
import { ALERT_SETTINGS } from "./posture-alerts.js";
import { drivingFrame } from "./driving-demo.js";

const INV_BACK_NECK = inverseQuaternion(MOUNTING_PRESETS["back-neck"].q);

export function alertDemoPose(t, lateral = false) {
  const mild = ALERT_SETTINGS.mildMs / 1000, severe = ALERT_SETTINGS.severeMs / 1000;
  const heavyStart = 2 + mild + 5, nodStart = heavyStart + severe + 4;
  if (t >= 2 && t < 2 + mild + 2) return lateral ? [0, -7, 0] : [20, 0, 0];
  if (t >= heavyStart && t < heavyStart + severe + 2) return lateral ? [0, -13, 0] : [36, 0, 0];
  if (!lateral && t >= nodStart && t < nodStart + 3.6) {
    const phase = (t - nodStart) % 1.2;
    return [22 * Math.max(0, 1 - Math.abs(phase / 0.24 - 1)), 0, 0];
  }
  return [0, 0, 0];
}

export function drivingDemoPose(t) {
  if (t >= 3 && t < 4) return [0, 0, -46]; // brief look, no alert
  if (t >= 5 && t < 9.25) return [0, 0, 43];
  if (t >= 11 && t < 15) return [35, 0, 0];
  if (t >= 17 && t < 23) return [0, -23, 0];
  if (t >= 25 && t < 28.6) {
    const phase = (t - 25) % 1.2;
    return [22 * Math.max(0, 1 - Math.abs(phase / 0.24 - 1)), 0, 0];
  }
  return [0, 0, 0];
}

export function mirrorDemoPose(t) {
  if (t >= 3 && t < 15) {
    const phase = (t - 3) % 4;
    const left = phase < 2;
    const u = phase % 2;
    const amount = Math.min(1, u / 0.25, Math.max(0, (1.6 - u) / 0.25));
    return [6 * amount, 0, (left ? 48 : -54) * amount];
  }
  if (t >= 16 && t < 21) return [0, 0, -43];
  return [0, 0, 0];
}

export function repeatDemoPose(t) {
  if (t >= 3 && t < 23) return [(t - 3) % 4 < 2.35 ? 25 : 0, 0, 0];
  if (t >= 26 && t < 38) {
    const phase = (t - 26) % 4;
    return [14 * Math.max(0, 1 - Math.abs(phase / 1.1 - 1)), 0, 0];
  }
  return [0, 0, 0];
}

const drivingScenarios = {
  "driver-assist": { pose: drivingDemoPose, duration: 32 },
  mirror: { pose: mirrorDemoPose, duration: 23 },
  "repeat-down": { pose: repeatDemoPose, duration: 40 },
};

export class DemoSource {
  constructor(onFrame, onFinished) {
    this.onFrame = onFrame;
    this.onFinished = onFinished;
    this.timer = null;
    this.sequence = 0;
    this.startedAt = 0;
  }

  start(mode = null) {
    this.stop();
    this.node = NODE_IDS.includes(mode) ? mode : null;
    this.upstreamDriving = mode === "driving";
    this.scenario = drivingScenarios[mode];
    this.alertCase = this.scenario || ["alarm", "side"].includes(mode) ? mode : null;
    this.sequence = 0;
    this.startedAt = performance.now();
    this.timer = window.setInterval(() => this.emit(), POSE_CHECK_PERIOD_US / 1000);
    if (!this.upstreamDriving) this.emit();
  }

  stop() {
    if (this.timer) window.clearInterval(this.timer);
    this.timer = null;
  }

  emit() {
    if (this.upstreamDriving) {
      const frame = drivingFrame(this.sequence++);
      this.onFrame(frame, frame.phase);
      return;
    }
    const t = (performance.now() - this.startedAt) / 1000;
    if (this.node) {
      const time = Math.min(Math.round(t * 1_000_000), POSE_CHECK_DURATION_US);
      const samples = NODE_IDS.map((node) => ({
        ...poseCheckSample(node === this.node ? time : 0),
        node, timestampUs: time, calibration: 3, flags: 1,
      }));
      this.onFrame({ sequence: this.sequence++, samples, vectorUnits: "SI", protocol: `SIM 单节点 · ${this.node}` });
      if (time === POSE_CHECK_DURATION_US) {
        this.stop(); this.onFinished?.(this.node);
      }
      return;
    }
    const flexion = 14 * Math.sin(t * 0.85);
    const lateral = 9 * Math.sin(t * 0.55 + 0.6);
    const axial = 18 * Math.sin(t * 0.42 + 1.2);
    const values = this.alertCase ? {
      C0: this.scenario ? this.scenario.pose(t) : alertDemoPose(t, this.alertCase === "side"),
      C4: [0, 0, 0], C7: [0, 0, 0],
    } : {
      C7: [flexion * 0.16, lateral * 0.2, axial * 0.18],
      C4: [flexion * 0.56, lateral * 0.58, axial * 0.55],
      C0: [flexion, lateral, axial],
    };
    const timestamp = Math.round(t * 1_000_000);
    const samples = Object.entries(values).map(([node, angles], index) => {
      const qBody = anatomicalDegreesToQuaternion(...angles);
      const qSensor = conjugateByMount(qBody, INV_BACK_NECK);
      return {
        node,
        timestampUs: timestamp + index * 1100,
        q: qSensor,
        acceleration: [0.05 * Math.sin(t), 9.81, 0.03 * Math.cos(t)],
        gyroscope: angles.map((angle) => angle * 0.02),
        calibration: 3,
        flags: 1,
      };
    });
    this.onFrame({ sequence: this.sequence++, samples, protocol: this.alertCase ? "SIM 报警测试" : "SIM 三节点" });
    const duration = this.scenario?.duration ?? ALERT_SETTINGS.mildMs / 1000 + ALERT_SETTINGS.severeMs / 1000 + 18;
    if (this.alertCase && t >= duration) {
      this.stop(); this.onFinished?.("报警测试");
    }
  }
}
