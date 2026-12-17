import test from "node:test";
import assert from "node:assert/strict";
import { PostureAlerts } from "../js/posture-alerts.js";
import { alertDemoPose } from "../js/demo.js";

function pump(detector, from, through, flexion, lateral = 0, step = 20) {
  let result;
  for (let t = from; t <= through; t += step) {
    result = detector.update({ t, flexion: typeof flexion === "function" ? flexion(t) : flexion, lateral });
  }
  return result;
}

test("light and severe dwell use independent, exact thresholds and do not re-notify", () => {
  const d = new PostureAlerts();
  assert.equal(pump(d, 0, 9980, 15).events.length, 0);
  assert.deepEqual(pump(d, 10000, 10000, 15).events.map(({ key, level }) => [key, level]), [["forward", 1]]);
  assert.equal(pump(d, 10020, 20000, 30).events.length, 0);
  assert.equal(pump(d, 20020, 20020, 30).events[0].level, 2);
  assert.equal(pump(d, 20040, 20100, 30).events.length, 0);
  assert.equal(pump(d, 20120, 20120, 14).posture.length, 0);
  assert.equal(pump(d, 20140, 30120, 30).posture.length, 0);
  assert.equal(pump(d, 30140, 30140, 30).events[0].level, 2);
});

test("built-in alarm demos trigger distinct transitions at the real dwell times", () => {
  for (const side of [false, true]) {
    const d = new PostureAlerts(), events = [];
    for (let t = 0; t <= 51000; t += 20) {
      const [flexion, lateral] = alertDemoPose(t / 1000, side);
      for (const { key, level } of d.update({ t, flexion, lateral }).events) events.push([key, level, t]);
    }
    assert.deepEqual(events.slice(0, 2), [[side ? "right" : "forward", 1, 12000], [side ? "right" : "forward", 2, 27000]]);
    assert.deepEqual(events.slice(2).map(([key, level]) => [key, level]), side ? [] : [["nod", 2]]);
  }
});

test("left and right holds are independent; extension is not an overall warning", () => {
  const d = new PostureAlerts();
  assert.equal(pump(d, 0, 9980, -35, -11).events.length, 0);
  assert.deepEqual(pump(d, 10000, 10000, -35, -11).events.map(e => e.key), ["right"]);
  assert.equal(pump(d, 10020, 10020, 0, 11).posture.length, 0);
  assert.deepEqual(pump(d, 10040, 20020, 0, 11).events.map(e => e.key), ["left"]);
});

test("missing, invalid, duplicate or backwards samples cannot bridge a hold", () => {
  const d = new PostureAlerts();
  pump(d, 0, 2980, 40);
  assert.equal(d.update({ t: 2980, flexion: 40, lateral: 0 }), null);
  assert.equal(d.update({ t: 3000, flexion: 40, lateral: 0 }, true).events.length, 0);
  pump(d, 3020, 5980, 40);
  assert.equal(pump(d, 6400, 6400, 40).events.length, 0);
  assert.equal(d.update({ t: 6420, flexion: null, lateral: 0 }), null);
  pump(d, 6440, 9420, 40);
  assert.equal(pump(d, 400, 400, 40).events.length, 0);
});

const dip = (phase, amplitude = 20, rise = 250) =>
  phase < rise ? amplitude * phase / rise : phase < 2 * rise ? amplitude * (2 * rise - phase) / rise : 0;

test("three fast forward-and-return nods trigger once; 50 Hz gradual samples count", () => {
  const d = new PostureAlerts(), events = [];
  for (let t = 0; t <= 3500; t += 20) {
    const next = d.update({ t, flexion: dip(t % 1200), lateral: 0 });
    events.push(...next.events);
  }
  assert.deepEqual(events.map(e => e.key), ["nod"]);
  assert.equal(pump(d, 3520, 9000, 0).nods, 0);
});

test("slow, small, held, backward and too widely spaced movements are not repeated nods", () => {
  for (const motion of [
    t => dip(t % 2400, 20, 900), t => dip(t % 1200, 12), t => -dip(t % 1200),
    t => t % 2200 < 1600 ? 22 : 0, t => dip(t % 3200), t => t % 1200 === 200 ? 20 : 0,
  ]) {
    const d = new PostureAlerts();
    const seen = [];
    for (let t = 0; t <= 9000; t += 20)
      seen.push(...d.update({ t, flexion: motion(t), lateral: 0 }).events);
    assert.ok(!seen.some(e => e.key === "nod"));
  }
});
