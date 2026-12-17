import test from "node:test";
import assert from "node:assert/strict";
import { DriverMonitor } from "../js/driver-monitor.js";
import { DriverView } from "../js/driver-view.js";
import { drivingDemoPose, mirrorDemoPose, repeatDemoPose } from "../js/demo.js";

function feed(d, from, through, angles) {
  const events = [];
  for (let t = from; t <= through; t += 20) {
    const result = d.update(t, typeof angles === "function" ? angles(t) : angles);
    events.push(...(result?.events ?? []).map(({ key }) => [t, key]));
  }
  return events;
}

test("driving mode requires a stable parked reference and uses relative signed headings", () => {
  const d = new DriverMonitor();
  assert.deepEqual(feed(d, 0, 5000, [0, 0, 45]), []);
  d.startReference();
  feed(d, 5020, 7200, (t) => [t % 40 ? 0 : 7, 0, 4]);
  assert.equal(d.reference, null);
  feed(d, 7220, 9220, [2, -1, 10]);
  assert.deepEqual(d.reference, [2, -1, 10]);
  assert.deepEqual(feed(d, 9240, 13240, [2, -1, -22]), []); // 32° from reference
  assert.deepEqual(feed(d, 13260, 16760, [2, -1, -31]), [[16760, "drive-right"]]);
  assert.deepEqual(feed(d, 16780, 18320, [2, -1, -31]), []);
  assert.deepEqual(feed(d, 18340, 19020, [2, -1, 10]), []);
  assert.deepEqual(feed(d, 19040, 22540, [2, -1, 50]), [[22540, "drive-left"]]);
});

test("brief glance and changing directions do not accumulate dwell", () => {
  const d = new DriverMonitor();
  d.startReference();
  feed(d, 0, 2000, [0, 0, 0]);
  assert.deepEqual(feed(d, 2020, 6000, (t) => [0, 0, t % 1000 < 500 ? 50 : -50]), []);
  assert.deepEqual(feed(d, 6020, 7500, [26, 0, 0]), []);
  assert.deepEqual(d.update(7520, [0, 0, 0]).events, []);
});

test("invalid, missing and repeated frames cannot bridge a hold", () => {
  const d = new DriverMonitor();
  d.startReference();
  feed(d, 0, 2000, [0, 0, 0]);
  assert.deepEqual(feed(d, 2020, 4900, [0, 0, 42]), []);
  assert.equal(d.update(4900, [0, 0, 42]), null);
  assert.equal(d.update(4920, [NaN, 0, 0]), null);
  assert.deepEqual(feed(d, 4940, 7840, [0, 0, 42]), []);
  assert.deepEqual(feed(d, 8400, 11880, [0, 0, 42]), []);
  assert.deepEqual(feed(d, 11900, 11900, [0, 0, 42]), [[11900, "drive-left"]]);
  d.reset();
  assert.deepEqual(feed(d, 11920, 16000, [0, 0, 42]), []);
});

function ready() {
  const d = new DriverMonitor();
  d.startReference(); feed(d, -2200, -20, [0,0,0]); return d;
}

test("driving mode detects prolonged turn, lowering, lateral tilt and nods", () => {
  const out=feed(ready(),0,32000,t=>drivingDemoPose(t/1000));
  assert.deepEqual(out.slice(0,3),[[8500,"drive-left"],[13500,"drive-down"],[22000,"drive-tilt-right"]]);
  assert.equal(out[3][1],"drive-nod");
  assert.ok(out[3][0]>=27400 && out[3][0]<=27900);
  assert.equal(out.length,4);
});

test("mirror scans do not add up or count as nods; sustained same-side turns still warn", () => {
  assert.deepEqual(feed(ready(), 0, 23000, t => mirrorDemoPose(t / 1000)), [[19500,"drive-right"]]);
  for (const sign of [-1,1]) {
    assert.deepEqual(feed(ready(), 0, 60000, t => t % 3000 < 2200 ? [12,3,sign*64] : [0,0,0]), []);
    assert.deepEqual(feed(ready(), 0, 14000, t => [12,0,sign*(t % 4000 < 2000 ? 65 : -65)]), []);
    assert.deepEqual(feed(ready(), 0, 3500, [0,0,sign*64]), [[3000,sign>0?"drive-left":"drive-right"]]);
  }
});

test("one-frame jitter pauses dwell; centre, reversal and gaps reset it", () => {
  assert.deepEqual(feed(ready(), 0, 6000, t => [0,0,t === 2800 ? 34 : 40]), [[3540, "drive-left"]]);
  for (const v of [0,-40]) assert.deepEqual(feed(ready(), 0, 4800, t => [0,0,t === 2800 ? v : 40]), []);
  const d=ready();
  feed(d,0,3400,[0,0,42]); d.update(3420,[0,0,42],true);
  assert.deepEqual(feed(d,3440,5000,[0,0,42]),[]);
});

test("pitch tiers time independently; combined yaw and pitch have a separate rule", () => {
  for(const [pitch,duration] of [[20,4000],[30,2500],[45,1500]])
    assert.deepEqual(feed(ready(),0,duration,[pitch,0,0]),[[duration,"drive-down"]]);
  assert.deepEqual(feed(ready(),0,3990,t=>[t<3800?21:48,0,0]),[]);
  assert.deepEqual(feed(ready(),0,4400,[18,0,-26]),[[4000,"drive-combined"]]);
  assert.deepEqual(feed(ready(),0,4900,[12,0,26]),[]);
});

test("cumulative low glances and slower dips are separate; stale time is excluded", () => {
  const out = feed(ready(),0,40000,t=>repeatDemoPose(t/1000));
  assert.deepEqual(out.map(e=>e[1]),["drive-repeat","drive-dip"]);
  assert.ok(out[0][0]>=19700 && out[0][0]<21000);
  assert.deepEqual(feed(ready(),0,30000,t=>t%5000<2400?[25,0,0]:[0,0,0]).map(e=>e[1]),["drive-repeat"]);
  assert.deepEqual(feed(ready(),0,55000,t=>t%13000<2700?[25,0,0]:[0,0,0]),[]);
});

test("rapid nods at 50 Hz and 100 Hz; isolated bumps and side scans do not count", () => {
  for(const dt of [10,20]) for(const yaw of [0,40]) {
    const d=ready(),events=[];
    for(let t=0;t<=5800;t+=dt) {
      const p=t%1200, angle=Math.max(0,20-Math.abs(p-200)/10);
      const result=d.update(t,[angle,0,p<=500?yaw:0]);
      events.push(...result.events.map(e=>e.key));
    }
    assert.deepEqual(events,yaw ? [] : ["drive-nod"]);
  }
  assert.deepEqual(feed(ready(),0,8000,t=>[t%1000===200?30:0,0,0]),[]);
});

test("health reminders are slower and visual only, including extension", () => {
  assert.deepEqual(feed(ready(),0,60000,[0,6,0]),[]);
  const h = ready(); feed(h,0,19980,[-26,0,0]);
  const state = h.update(20000,[-26,0,0]);
  assert.equal(state.health[0].key,"health-back");
  assert.equal(state.health[0].level,1);
  assert.equal(state.active.length,0);
  assert.deepEqual(feed(ready(),0,60000,[16,0,0]),[[60000,"health-forward"]]);
});

test("speech suppresses repeats, allows immediate escalation, and ignores health-only events", () => {
  const spoken = [];
  const previousWindow = globalThis.window, oldUtterance = globalThis.SpeechSynthesisUtterance;
  try {
    globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
    globalThis.window = { SpeechSynthesisUtterance, speechSynthesis: {
      speak: line => spoken.push(line.text), cancel() {},
    }};
    const view = { sound: { checked:false }, voice: { checked:true }, lastSound:new Map() };
    const alert = (key,level) => DriverView.prototype.play.call(view,[{key,level}]);
    alert("health-back",1);
    alert("drive-left",2);
    alert("drive-right",2);
    alert("drive-nod",3);
    alert("drive-dip",3);
    assert.deepEqual(spoken,["请注意前方路况","如有困意，请在安全地点停车休息"]);
  } finally {
    globalThis.window = previousWindow; globalThis.SpeechSynthesisUtterance = oldUtterance;
  }
});
