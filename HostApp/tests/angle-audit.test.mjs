import test from "node:test";
import assert from "node:assert/strict";
import { captureSegmentReference, parseRegistration, qualityFlags, segmentPose } from "../js/neck-relative.js";
import { quaternionAngleDegrees } from "../js/math.js";
import { frameSignals } from "../js/signals.js";
import { cameraNeutral, DrivingMonitor } from "../js/driving-posture.js";

const nodes = ["C0", "C4", "C7"];
const rad = Math.PI / 180;
const near = (actual, expected, tolerance = 1e-8) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
const T = a => a[0].map((_,j)=>a.map(row=>row[j]));
const multiply = (a,b) => {
  const columns = T(b);
  return a.map(row => columns.map(column => row.reduce((sum,v,i)=>sum+v*column[i],0)));
};
const product = (...matrices) => matrices.reduce(multiply);
function matrix(roll,pitch,yaw) {
  const [x,y,z] = [roll,pitch,yaw].map(v=>v*rad);
  const [a,b,c] = [x,y,z].map(Math.cos), [d,e,f] = [x,y,z].map(Math.sin);
  return product([[c,-f,0],[f,c,0],[0,0,1]], [[b,0,e],[0,1,0],[-e,0,b]], [[1,0,0],[0,a,-d],[0,d,a]]);
}
// These fixtures are built in matrix space, independently of the production quaternion helpers.
function quaternion(m) {
  const w = Math.sqrt(1+m[0][0]+m[1][1]+m[2][2])/2;
  return {w,x:(m[2][1]-m[1][2])/(4*w),y:(m[0][2]-m[2][0])/(4*w),z:(m[1][0]-m[0][1])/(4*w)};
}
const fields = q=>[q.w,q.x,q.y,q.z];
function snapshot(quaternions, time = 0) {
  return {timestampUs:time,vectorUnits:"SI",samples:Object.fromEntries(nodes.map((n,i)=>[
    n,{q:quaternions[i],timestampUs:time,calibration:3,flags:1,acceleration:[0,0,9.81]}
  ]))};
}

test("signed and total angles match an independent matrix reference for 1,000 mounted, zeroed poses", () => {
  let seed = 0x52bed8ac;
  const random = () => { seed = (Math.imul(1664525,seed)+1013904223)>>>0; return seed/2**32; };
  const rotations = max => nodes.map(()=>matrix(...Array.from({length:3},()=>max*(2*random()-1))));
  const mount = rotations(20), world = rotations(30);
  const registration = parseRegistration(Object.fromEntries(nodes.map((n,i)=>[n,{
    sensorToBody:fields(quaternion(mount[i])), fusionToCommon:fields(quaternion(world[i]))
  }])));
  const measure = body => snapshot(body.map((m,i)=>quaternion(product(T(world[i]),m,mount[i]))));
  const ref = rotations(20);
  const refQ = captureSegmentReference(measure(ref),registration);
  for(let trial=0;trial<1000;trial++) {
    const body = rotations(25);
    const commonTurn = matrix(27,-23,39);
    const measured = measure(body.map(p=>multiply(commonTurn,p)));
    // q and -q encode the same rotation.
    if (trial%2) for (const key of ["w","x","y","z"]) measured.samples.C0.q[key] *= -1;
    const segments = segmentPose(measured,registration,refQ);
    const totals = frameSignals(measured,{},undefined,{segments}).relative;
    for(const [name,key,from,to] of [["overall","C0C7",2,0],["upper","C0C4",1,0],["lower","C4C7",2,1]]) {
      const expected = product(T(product(T(ref[from]),ref[to])),T(body[from]),body[to]);
      const [roll,pitch,yaw] = [
        -Math.asin(expected[2][1]), Math.atan2(-expected[2][0],expected[2][2]),
        Math.atan2(-expected[0][1],expected[1][1])
      ].map(v=>v/rad);
      const got = segments[name].signed;
      near(got.lateral,roll); near(got.flexion,pitch); near(got.axial,yaw);
      const trace = expected[0][0]+expected[1][1]+expected[2][2];
      near(totals[key].total,Math.acos(Math.max(-1,Math.min(1,(trace-1)/2)))/rad);
    }
  }
});

test("extension crosses 90 degrees without lateral or axial jumps", () => {
  const id = quaternion(matrix(0,0,0));
  for (const pitch of [-93, -90.01, -90, -89.99, -85, 89, 90, 91]) {
    const q = quaternion(product(matrix(0,0,16), matrix(-8,0,0), matrix(0,pitch,0)));
    const { signed, nearSingular } = segmentPose(snapshot([q,id,id])).overall;
    near(signed.flexion, pitch); near(signed.lateral, 8); near(signed.axial, 16);
    assert.equal(nearSingular, false);
  }
});

test("calibration warnings distinguish SYS=0 from subitems and stop lateral alerts near lock", () => {
  const id = quaternion(matrix(0,0,0));
  const ref = snapshot([id,id,id]);
  const frame = snapshot([quaternion(matrix(-75,0,0)),id,id], 100000);
  for (const n of nodes) ref.samples[n].node = frame.samples[n].node = n;
  ref.samples.C7.calibration = 0;
  frame.samples.C4.flags = 9;
  const pose = segmentPose(frame).overall;
  assert.equal(pose.nearSingular, true);
  assert.deepEqual(qualityFlags(frame, pose.signed, ref, true), ["ENDPOINT_SYS0","CAL_SUBITEM","NEW_NEAR_LOCK"]);
  frame.samples.C4.flags = 1;
  const monitor = new DrivingMonitor();
  assert.equal(monitor.useNeutral(snapshot([id,id,id])), true);
  assert.equal(monitor.step(frame).status, "数据不足");
});

test("camera zero averages equivalent signs and rejects a broken or uncalibrated window", () => {
  const id = quaternion(matrix(0,0,0));
  const frames = [-0.6,0,0.6].map((p,i) => snapshot([quaternion(matrix(0,p,0)),id,id], i*100000));
  frames[1].samples.C0.q = {w:-1,x:0,y:0,z:0};
  near(segmentPose(cameraNeutral(frames)).overall.signed.flexion,0);
  frames[2].dataGap = true;
  assert.throws(() => cameraNeutral(frames));
  frames[2].dataGap = false;
  frames[1].samples.C7.calibration = 0;
  assert.throws(() => cameraNeutral(frames));
});

test("shortest angles keep small rotations, quaternion sign and half turns", () => {
  near(quaternionAngleDegrees(quaternion(matrix(0,0,1e-7))),1e-7,1e-10);
  near(quaternionAngleDegrees({w:0,x:-1,y:0,z:0}),180);
  assert.ok(Number.isNaN(quaternionAngleDegrees({w:0,x:0,y:0,z:0})));
});

test("alert boundaries distinguish inclusive thresholds, strict lateral threshold and 10 s", () => {
  const unit = quaternion(matrix(0,0,0));
  for (const [roll,pitch,rank,direction] of [
    [0,14.9999,0], [0,15,2,"前屈"], [0,29.9999,2,"前屈"], [0,30,3,"前屈"],
    [5,0,0], [5.0001,0,2,"右侧屈"], [-10,0,3,"左侧屈"], [10,0,3,"右侧屈"]
  ]) {
    const monitor = new DrivingMonitor();
    monitor.requestNeutral();
    for(let i=0;i<=50;i++) monitor.step(snapshot([unit,unit,unit],i*20_000));
    const pose = [quaternion(matrix(roll,pitch,0)),unit,unit];
    let result;
    for(let i=51;i<=550;i++) result=monitor.step(snapshot(pose,i*20_000));
    assert.ok(result.main.rank < 2);
    result=monitor.step(snapshot(pose,551*20_000));
    assert.equal(result.main.rank,rank);
    assert.equal(result.main.direction,direction);
  }
});

test("C4 uses the original gravity tilt convention and correct sensor mount", () => {
  const monitor = new DrivingMonitor(), unit = quaternion(matrix(0,0,0));
  const mount = matrix(13,-18,20);
  const registration = parseRegistration(Object.fromEntries(nodes.map((node,i)=>[node,{
    sensorToBody:fields(i===1?quaternion(mount):unit),fusionToCommon:fields(unit)
  }])));
  const makeFrame = (body, i) => {
    const f = snapshot([unit,quaternion(product(body,mount)),unit],i*20_000);
    f.samples.C4.acceleration = multiply(T(product(body,mount)),[[0],[0],[9.81]]).flat();
    return f;
  };
  monitor.requestNeutral();
  for(let i=0;i<=50;i++) monitor.step(makeFrame(matrix(0,0,0),i),registration);
  const body = matrix(4,21,35);
  let result;
  for(let i=51;i<900;i++) result=monitor.step(makeFrame(body,i),registration);
  // The legacy comparison uses signed total gravity tilt for its pitch label.
  near(result.c4.angle,Math.acos(Math.cos(4*rad)*Math.cos(21*rad))/rad);
  assert.equal(result.c4.direction,"前屈");
  assert.equal(result.main.rank,0);
  for(let i=900;i<1550;i++) result=monitor.step(makeFrame(matrix(-14,0,19),i),registration);
  near(result.c4.angle,14);
  assert.equal(result.c4.direction,"左侧屈");
});
