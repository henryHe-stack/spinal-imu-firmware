import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc16 } from "../src/HostApp/js/local-wire.js";
import {
  POSE_CHECK_DURATION_US, POSE_CHECK_MOVES as moves, POSE_CHECK_PERIOD_US, poseCheckSample,
} from "../../HostApp/js/pose-fixture.js";

const defaultOutput = fileURLToPath(new URL("../data/示例数据/三节点逐点姿态校验", import.meta.url));
const output = process.argv[2] ? resolve(process.argv[2]) : defaultOutput;
const nodes = ["C0", "C4", "C7"];
const periodUs = POSE_CHECK_PERIOD_US;
const emitOffsetUs = 20_000;
const sensorToBody = "0.5 0.5 -0.5 -0.5";

function packet(type, size, tx, boot, time) {
  const frame = Buffer.alloc(34 + size);
  frame.write("NCK1");
  frame[4] = 1; frame[5] = type;
  frame.writeUInt16LE(size, 6);
  frame.writeUInt32LE(tx, 8);
  frame.writeUInt32LE(boot, 12);
  frame.writeUInt32LE(1, 16);
  frame.writeUInt32LE(1, 20);
  frame.writeBigUInt64LE(BigInt(time), 24);
  return frame;
}

function seal(frame) {
  frame.writeUInt16LE(crc16(frame.subarray(4, -2)), frame.length - 2);
  return frame;
}

function session(boot) {
  const frame = packet(1, 72, 0, boot, 0);
  const p = frame.subarray(32);
  p.writeUInt32LE(1, 0);          // S09 profile
  p.writeUInt32LE(0x53494d31, 4); // synthetic fixture build ID
  p.writeUInt32LE(1, 8);          // shared world
  p.set([0, 3, 7, 0], 12);        // SIM, three nodes, all present, SIM reference origin
  p.writeUInt32LE(periodUs, 16);
  p.writeUInt32LE(60_000, 20);
  p.writeUInt32LE(500, 24);
  p.writeBigUInt64LE(10_000_000n, 28);
  [15000, 30000, 5000, 10000].forEach((value, i) => p.writeInt32LE(value, 36 + 4 * i));
  [10000, periodUs, periodUs, 200_000, 71].forEach((value, i) => p.writeUInt32LE(value, 52 + 4 * i));
  return seal(frame);
}

function putNode(frame, i, emit, sample) {
  const offset = 44 + 36 * i;
  const mid = emit - 1_200 + i * 400;
  [mid - 100, mid + 100, mid].forEach((value, j) => frame.writeUInt32LE(value, offset + 4 * j));
  const { w, x, y, z } = sample.q;
  [w, x, y, z].forEach((value, j) => frame.writeInt16LE(Math.round(16384 * value), offset + 12 + 2 * j));
  sample.acceleration.forEach((value, j) => frame.writeInt16LE(Math.round(100 * value), offset + 20 + 2 * j));
  sample.gyroscope.forEach((value, j) => frame.writeInt16LE(Math.round(16 * value), offset + 26 + 2 * j));
  frame[offset + 32] = 25;
  frame[offset + 33] = 255;
  frame.writeUInt16LE(1, offset + 34);
}

function writeFixture(node, movingIndex) {
  const folder = join(output, node);
  mkdirSync(folder);
  const boot = 0x53494d30 + movingIndex;
  const frames = [], index = ["arrival_us,offset,length"];
  const still = poseCheckSample(0);
  for (let time = 0; time <= POSE_CHECK_DURATION_US; time += periodUs) {
    const seq = frames.length + 1, emit = emitOffsetUs + time;
    const frame = packet(6, 120, seq, boot, emit);
    frame.writeUInt32LE(seq, 32);
    frame.writeUInt32LE(periodUs, 36);
    frame[40] = 7;
    for (let i = 0; i < nodes.length; i++) putNode(frame, i, emit, i === movingIndex ? poseCheckSample(time) : still);
    index.push(`${time},${frames.length * frame.length},${frame.length}`);
    frames.push(seal(frame));
  }
  writeFileSync(join(folder, "capture.bin"), Buffer.concat(frames));
  writeFileSync(join(folder, "chunks.csv"), index.join("\n") + "\n");
  writeFileSync(join(folder, "metadata.txt"), "NECK_F103_D1_CAPTURE_V1\nstart_tx=0\nstart_emit=0\nmode=SYNTHETIC_SINGLE_MOVING_NODE\n");
  writeFileSync(join(folder, "bootstrap_session.bin"), session(boot));
  writeFileSync(join(folder, "parser_prefix.bin"), Buffer.alloc(0));
  writeFileSync(join(folder, "COMPLETE.txt"), "Complete synthetic pose verification fixture.\n");
  const rotations = nodes.flatMap((n) => [`  <${n}>${sensorToBody}</${n}>`, `  <World${n}>${sensorToBody}</World${n}>`]);
  writeFileSync(join(folder, "measurement-profile.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<MeasurementProfile>\n  <Name>模拟校验 ${node}</Name>\n  <Registered>true</Registered>\n${rotations.join("\n")}\n</MeasurementProfile>\n`);
  console.log(`${node}: ${frames.length} raw frames, 50 Hz, synthetic session`);
}

mkdirSync(output);
nodes.forEach(writeFixture);
const expected = [
  "回放时间_s,动作,前屈后仰_度,侧倾_度,旋转_度",
  "1,静止,0,0,0",
  ...moves.map(([action, axis, deg], i) =>
    [5 + 4 * i, action, axis === "flexion" ? deg : 0, axis === "lateral" ? deg : 0, axis === "axial" ? deg : 0].join(",")),
  "28,回正,0,0,0",
];
writeFileSync(join(output, "预期角度.csv"), "\uFEFF" + expected.join("\r\n") + "\r\n");
