import test from "node:test";
import assert from "node:assert/strict";
import { DrivingMonitor } from "../js/driving-posture.js";
import { drivingFrame } from "../js/driving-demo.js";
import { eulerDegreesToQuaternion, multiplyQuaternion, quaternionAngleDegrees } from "../js/math.js";
import { jointWeight, sceneRotation } from "../js/neck-rig.js";

function snapshot(i) {
  const frame = drivingFrame(i);
  return {timestampUs: frame.samples.at(-1).timestampUs, samples: Object.fromEntries(frame.samples.map(s => [s.node, s]))};
}
function simulate(edit = () => {}) {
  const monitor = new DrivingMonitor(), results = [];
  monitor.requestNeutral();
  for (let i = 0; i < 2000; i++) {
    const frame = {...snapshot(i), vectorUnits:"SI"};
    edit(frame, i, monitor);
    results.push(monitor.step(frame));
  }
  return results;
}
const alarm = (r, key) => (r[key]?.rank ?? 0) >= 2;
test("50 Hz driving loop: mirror, prolonged nod, recovery and common tilt", () => {
  const r = simulate();
  assert.equal(r[50].status, "个人中立位已建立");
  assert.ok(r.slice(150, 251).every(x => !alarm(x,"main") && !alarm(x,"c4")));
  assert.ok(r.slice(150, 251).every(x => x.main.state === "范围内"));
  const first = r.findIndex(x => alarm(x,"main")) / 50;
  assert.ok(first >= 17 && first <= 18);
  assert.ok(alarm(r[950], "main") && alarm(r[950],"c4"));
  assert.equal(r[1100].main.state, "范围内");
  assert.ok(r.slice(1150,1851).every(x => !alarm(x,"main")));
  assert.ok(alarm(r[1750], "c4"));
  console.log("device seconds:", JSON.stringify({firstOverall:first,firstC4:r.findIndex(x=>alarm(x,"c4"))/50,
    nod:r[950],common:r[1750]}));
});
test("device-time gaps, invalid C4 and missing acceleration", () => {
  const broken = simulate((f,i) => { if (i === 750) f.samples.C4.valid = false; });
  assert.equal(broken[750].status,"数据不足");
  assert.ok(broken.slice(751,1050).every(x => !alarm(x,"main")));
  const gap = simulate((f,i) => { if(i>=750) f.timestampUs += 1e6;
    if(i>=750) Object.values(f.samples).forEach(s=>s.timestampUs+=1e6); });
  assert.ok(gap.slice(751,1050).every(x => !alarm(x,"main")));
  const missing = simulate(f=>{ f.samples.C4.acceleration = null; });
  assert.ok(alarm(missing[950],"main")); assert.equal(missing[950].c4.state,"数据不足");
});
test("personal nonzero neutral and session reset", () => {
  const monitor = new DrivingMonitor();
  const f = snapshot(0);
  assert.equal(monitor.step(f).status, "等待个人中立位");
  const r = simulate(frame => {
    for (const [i,s] of Object.values(frame.samples).entries())
      s.q = multiplyQuaternion(eulerDegreesToQuaternion(0,12 - i * 6,0),s.q);
  });
  assert.equal(r[100].main.state,"范围内");
  assert.ok(alarm(r[950],"main"));
  monitor.requestNeutral(); monitor.reset();
  assert.equal(monitor.step(f).status,"等待个人中立位");
});
test("physical axes map to the mannequin, weights pin all measured nodes", () => {
  const pitch = sceneRotation(eulerDegreesToQuaternion(0,25,0));
  const yaw = sceneRotation(eulerDegreesToQuaternion(0,0,42));
  assert.ok(pitch.x > 0 && pitch.y === 0 && pitch.z === 0);
  assert.ok(yaw.y > 0 && yaw.x === 0 && yaw.z === 0);
  assert.ok(quaternionAngleDegrees(sceneRotation(pitch,null,pitch)) < .001);
  for(const twist of [0,.5,1]) {
    assert.equal(jointWeight(0,twist),0);
    assert.equal(jointWeight(3,twist),1);
    assert.equal(jointWeight(7,twist),1);
  }
  assert.ok(jointWeight(5,1) < jointWeight(5,0));
});

test("left and right mirror turns stay vertical even from a tilted neutral", () => {
  const tiltedNeutral = eulerDegreesToQuaternion(12, 18, 0);
  for (const turn of [-42, 42]) {
    const posture = multiplyQuaternion(eulerDegreesToQuaternion(0, 0, turn), tiltedNeutral);
    const scene = sceneRotation(posture, null, tiltedNeutral);
    assert.ok(Math.abs(scene.x) < 1e-10 && Math.abs(scene.z) < 1e-10);
    assert.equal(Math.sign(scene.y), Math.sign(turn));
  }
  for (const [frame, sign] of [[178, 1], [227, -1]]) {
    const head = drivingFrame(frame).samples[0];
    assert.equal(head.q.x, 0);
    assert.equal(head.q.y, 0);
    assert.equal(Math.sign(head.q.z), sign);
  }
});

test("a short real bend over threshold starts counting without alarming", () => {
  const r = simulate((frame, i) => {
    if (i >= 100 && i < 150) frame.samples.C0.q = eulerDegreesToQuaternion(0, 25,0);
  });
  assert.equal(r[149].main.state, "计时中");
  assert.equal(r[150].main.state, "范围内");
});
