import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { crc16 } from "../js/wire.js";

const binaryFixture = JSON.parse(readFileSync(new URL("./fixtures/firmware-v1.json", import.meta.url)));
function binaryFrame(sequence, invalid = false) {
  const frame = Uint8Array.from(Buffer.from(binaryFixture.sample, "hex"));
  const view = new DataView(frame.buffer); view.setUint32(6, sequence, true);
  for (let i = 0; i < 3; i++) for (const offset of [4, 8, 12]) view.setUint32(11 + i * 40 + offset, 1_000_000 + sequence * 20_000 + i * 5000 + offset * 10, true);
  if (invalid) frame[13] = 4;
  view.setUint16(frame.length - 2, crc16(frame.subarray(2, -2)), true);
  return [...frame];
}
async function openBinary(page) {
  await page.addInitScript(() => {
    window.testSerialWrites = [];
    const port = { open: async () => {}, close: async () => {},
      readable: new ReadableStream({ start(controller) { window.testSerialReceive = (bytes) => controller.enqueue(Uint8Array.from(bytes)); } }),
      writable: new WritableStream({ write(chunk) { window.testSerialWrites.push([...chunk]); } }),
    };
    Object.defineProperty(navigator, "serial", { configurable: true, value: { requestPort: async () => port } });
  });
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("http://127.0.0.1:4173/"); await page.locator("#connectButton").click();
  return errors;
}

test("C0-only v1 stays live and signed segment readings require the relevant sensors", async ({ page }) => {
  const errors = await openBinary(page);
  const frame = Uint8Array.from(binaryFrame(1));
  frame[53] = 4; frame[93] = 4;
  new DataView(frame.buffer).setUint16(frame.length - 2, crc16(frame.subarray(2, -2)), true);
  await page.evaluate((data) => window.testSerialReceive(data), [...frame]);
  await expect(page.locator('[data-node="C0"] .node-state')).toHaveText("实时");
  await expect(page.locator('#segmentState')).toHaveText("等待三节点");
  await page.evaluate((data) => window.testSerialReceive(data), binaryFrame(2));
  await expect(page.locator('#segmentState')).toContainText("未配准");
  await page.locator('#segmentPanel summary').click();
  await expect(page.locator('[data-segment="base"] td').last()).toHaveText("有效");
  await page.locator('#neutralButton').click();
  await expect(page.locator('#segmentState')).toContainText("相对中立位");
  await expect(page.locator('[data-segment="base"] td').first()).toHaveText("+0.0°");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.locator('#segmentPanel').evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true);
  await page.locator('#connectButton').click();
  await expect(page.locator('#segmentState')).toHaveText("等待三节点");
  expect(errors).toEqual([]);
});

test("binary startup and recovery preserve the last complete pose and physical units", async ({ page }) => {
  const errors = await openBinary(page);
  await page.evaluate((data) => window.testSerialReceive(data), binaryFrame(1, true));
  await expect(page.locator('[data-node="C0"] .node-state')).toHaveText("无效 / 重连中");
  await expect(page.locator("#historyCount")).toHaveText("0");
  await page.evaluate((data) => window.testSerialReceive(data), binaryFrame(2));
  await expect(page.locator("#historyCount")).toHaveText("1");
  await page.evaluate((data) => window.testSerialReceive(data), binaryFrame(3, true));
  await expect(page.locator("#historyCount")).toHaveText("1");
  await expect(page.locator("#modelState")).toContainText("保留上次完整姿态");
  await page.evaluate((data) => window.testSerialReceive(data), binaryFrame(4));
  await expect(page.locator("#historyCount")).toHaveText("2");
  await page.locator("#tab-curves").click(); await page.locator("#curveSignal").selectOption("acceleration");
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong')).toHaveText(["-1.23", "9.81", "0.00"]);
  await expect(page.locator('[data-chart="C0"] .signal-unit')).toHaveText("m/s²");
  await page.locator("#connectButton").click();
  await expect(page.locator("#connectionText")).toHaveText("等待连接");
  expect(errors).toEqual([]);
});

test("binary controls write commands and display matched replies without losing telemetry", async ({ page }) => {
  const errors = await openBinary(page);
  await page.locator("#tab-diagnostics").click();
  await page.locator('[data-device-command="5"]').click();
  await expect.poll(() => page.evaluate(() => window.testSerialWrites.length)).toBe(1);
  const sent = await page.evaluate(() => window.testSerialWrites[0]);
  expect(sent[10]).toBe(5); expect(sent[11]).toBe(20);
  const reply = Uint8Array.from(Buffer.from(binaryFixture.reply, "hex"));
  new DataView(reply.buffer).setUint32(6, 1, true);
  new DataView(reply.buffer).setUint16(16, crc16(reply.subarray(2, -2)), true);
  await page.evaluate((data) => window.testSerialReceive(data), [...reply, ...binaryFrame(1)]);
  await expect(page.locator("#commandResult")).toContainText("请求 1 · 命令 5 · 成功");
  await expect(page.locator("#frameCount")).toHaveText("1");
  expect(errors).toEqual([]);
});

test("binary CRC failure is visible and next valid frame still renders on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await openBinary(page);
  const broken = binaryFrame(1); broken[27] ^= 0x40;
  await page.evaluate((data) => window.testSerialReceive(data), [...broken, ...binaryFrame(2)]);
  await expect(page.locator("#historyCount")).toHaveText("1");
  await page.locator("#tab-diagnostics").click();
  await expect(page.locator("#parseErrors")).toHaveText("1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

// In-memory serial transport, not a hardware verification. Known poses keep
// camera and history tests deterministic even while reception remains active.
async function openKnownPoses(page, withVectors = false) {
  await page.addInitScript((includeVectors) => {
    const samples = (angle) => ["C0", "C4", "C7"].map((node, index) => {
      const half = angle * [1, 0.5, 0][index] * Math.PI / 360;
      return { node, timestamp_us: 1_000_000, q: [Math.cos(half), Math.sin(half), 0, 0], cal: 3,
        ...(includeVectors ? { accel: [angle, 9.81, index], gyro: [angle / 10, index, -2] } : {}),
      };
    });
    const frames = [0, 15, 30].map((angle, i) => ({ seq: i + 1, samples: samples(angle).map((sample) => ({ ...sample, timestamp_us: 1_000_000 + i * 100_000 })) }));
    Object.defineProperty(navigator, "serial", { configurable: true, value: {
      requestPort: async () => ({
        open: async () => {}, close: async () => {},
        readable: new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n"));
        } }),
      }),
    } });
  }, withVectors);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto("http://127.0.0.1:4173/");
  await page.locator("#connectButton").click();
  await expect(page.locator("#historyCount")).toHaveText("3");
  await page.waitForTimeout(250); // Let the specified render interpolation settle.
  return errors;
}

test("embedded timeline seeks exact poses and returns to the latest frame", async ({ page }) => {
  const errors = await openKnownPoses(page);
  await expect(page.locator(".spine-panel .timeline-panel")).toHaveCount(1);
  const before = await page.locator("#spineCanvas").screenshot();
  await page.locator("#timelineTicks button").first().click();
  await expect(page.locator("#timelineMode")).toHaveText("历史");
  await expect(page.locator("#timelineCurrent")).toHaveText("1.000 s");
  await expect(page.locator('[data-node="C0"] [data-field="roll"]')).toHaveText("+0.0°");
  const firstPose = await page.locator("#spineCanvas").screenshot();
  expect(before.equals(firstPose)).toBe(false);
  await page.locator("#nextFrame").click();
  await expect(page.locator("#timelineCurrent")).toHaveText("1.100 s");
  await expect(page.locator('[data-node="C0"] [data-field="roll"]')).toHaveText("+15.0°");
  await page.locator("#timelineRange").fill("0");
  await expect(page.locator("#timelineCurrent")).toHaveText("1.000 s");
  const chart = await page.locator("#timelineCanvas").boundingBox();
  await page.mouse.click(chart.x + chart.width / 2, chart.y + chart.height / 2);
  await expect(page.locator("#timelineCurrent")).toHaveText("1.100 s");
  await page.locator("#previousFrame").click();
  await page.locator("#playbackButton").click();
  await expect(page.locator("#timelineCurrent")).toHaveText("1.200 s");
  await expect(page.locator("#timelineMode")).toHaveText("历史");
  await page.locator("#liveButton").click();
  await expect(page.locator("#timelineMode")).toHaveText("实时");
  await expect(page.locator('[data-node="C0"] [data-field="roll"]')).toHaveText("+30.0°");
  expect(errors).toEqual([]);
});

test("transparent seat, presets and orbit controls work on a frozen pose", async ({ page }) => {
  const errors = await openKnownPoses(page);
  await page.locator("#timelineTicks button").first().click();
  const canvas = page.locator("#spineCanvas");
  await page.screenshot({ path: "qa/refined-default.png", fullPage: true });
  const initial = await canvas.screenshot();
  await page.locator("#seatGhost").uncheck();
  const opaque = await canvas.screenshot(); expect(initial.equals(opaque)).toBe(false);
  await page.locator("#seatGhost").check();
  await page.getByRole("button", { name: "颈部聚焦", exact: true }).click();
  await expect(page.locator('[data-preset="neck"]')).toHaveAttribute("aria-pressed", "true");
  const closeup = await canvas.screenshot(); expect(closeup.equals(initial)).toBe(false);
  await page.screenshot({ path: "qa/refined-neck.png", fullPage: true });
  await page.locator('[data-preset="driver"]').click();
  await page.locator('[data-view="spine"] [data-action="zoom-in"]').click();
  const zoomed = await canvas.screenshot(); expect(zoomed.equals(initial)).toBe(false);
  const b = await canvas.boundingBox();
  await page.mouse.move(b.x + b.width * 0.45, b.y + b.height * 0.5);
  await page.mouse.down(); await page.mouse.move(b.x + b.width * 0.65, b.y + b.height * 0.5, { steps: 5 }); await page.mouse.up();
  const rotated = await canvas.screenshot(); expect(rotated.equals(zoomed)).toBe(false);
  // Verify a separate node view, rather than relying solely on the main scene.
  const imu = page.locator("#imuCanvasC0"), imuBefore = await imu.screenshot();
  await page.locator('[data-view="C0"] [data-action="zoom-in"]').click({ force: true });
  expect(imuBefore.equals(await imu.screenshot())).toBe(false);
  await page.screenshot({ path: "qa/refined-desktop-verified.png", fullPage: true });
  expect(errors).toEqual([]);
});

test("incoming live data does not overwrite the selected historical pose", async ({ page }) => {
  await page.goto("http://127.0.0.1:4173/?demo=1");
  await expect.poll(async () => Number((await page.locator("#historyCount").textContent()).replaceAll(",", ""))).toBeGreaterThan(12);
  await page.locator("#timelineTicks button").first().click();
  const selectedTime = await page.locator("#timelineCurrent").textContent();
  const selectedQuaternion = await page.locator('[data-node="C0"] [data-field="quaternion"]').textContent();
  const count = Number(await page.locator("#historyCount").textContent());
  await expect.poll(async () => Number((await page.locator("#historyCount").textContent()).replaceAll(",", ""))).toBeGreaterThan(count + 5);
  await expect(page.locator("#timelineCurrent")).toHaveText(selectedTime);
  await expect(page.locator('[data-node="C0"] [data-field="quaternion"]')).toHaveText(selectedQuaternion);
  await page.locator("#liveButton").click();
  await expect(page.locator("#timelineCurrent")).not.toHaveText(selectedTime);
});

test("mobile layout keeps time controls immediately after the model without overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await openKnownPoses(page);
  const geometry = await page.evaluate(() => {
    const stage = document.querySelector(".spine-stage").getBoundingClientRect();
    const timeline = document.querySelector(".timeline-panel").getBoundingClientRect();
    const nodes = document.querySelector(".imu-column").getBoundingClientRect();
    return { modelBottom: stage.bottom, timelineTop: timeline.top, timelineBottom: timeline.bottom, nodesTop: nodes.top, width: document.documentElement.scrollWidth, viewport: innerWidth };
  });
  expect(geometry.timelineTop).toBeGreaterThan(geometry.modelBottom);
  expect(geometry.timelineBottom).toBeLessThan(geometry.nodesTop);
  expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
  await page.locator("#timelineTicks button").first().click();
  await expect(page.locator("#timelineCurrent")).toHaveText("1.000 s");
  await page.screenshot({ path: "qa/refined-mobile-verified.png", fullPage: true });
  expect(errors).toEqual([]);
});

test("curve window plots three known IMUs and selects the same frame as the model", async ({ page }) => {
  const errors = await openKnownPoses(page);
  await page.getByRole("tab", { name: "数据曲线", exact: true }).click();
  await expect(page.locator("#window-pose")).toBeHidden();
  await expect(page.locator("#window-curves")).toBeVisible();
  await expect(page.locator("#window-diagnostics")).toBeHidden();
  await expect(page.locator("#curveTimelineSlot .timeline-panel")).toHaveCount(1);
  await expect(page.locator("#nodeCharts canvas")).toHaveCount(3);
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong')).toHaveText(["30.00°", "0.00°", "0.00°"]);
  await expect(page.locator('[data-chart="C4"] .signal-readouts strong').first()).toHaveText("15.00°");
  await expect(page.locator("#curveSelectedTime")).toHaveText("1.200 s");
  await page.screenshot({ path: "qa/curves-nodes-desktop.png", fullPage: true });
  const canvas = page.locator('[data-chart="C0"] canvas'), box = await canvas.boundingBox();
  const before = await canvas.screenshot();
  await canvas.click({ position: { x: 49 + (box.width - 63) / 2, y: box.height / 2 } });
  await expect(page.locator("#curveSelectedTime")).toHaveText("1.100 s");
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong').first()).toHaveText("15.00°");
  expect(before.equals(await canvas.screenshot())).toBe(false);
  await page.getByRole("button", { name: "相对角", exact: true }).click();
  await expect(page.locator("#nodeCharts")).toBeHidden();
  await expect(page.locator('[data-chart="relative"] .signal-readouts strong')).toHaveText(["7.50°", "7.50°", "15.00°"]);
  await page.screenshot({ path: "qa/curves-relative-desktop.png", fullPage: true });
  await page.getByRole("tab", { name: "姿态重建", exact: true }).click();
  await expect(page.locator(".spine-panel .timeline-panel")).toHaveCount(1);
  await expect(page.locator('[data-node="C0"] [data-field="roll"]')).toHaveText("+15.0°");
  await expect(page.locator("#c0c7Angle")).toHaveText("15.0°");
  await expect(page.locator("#timelineCurrent")).toHaveText("1.100 s");
  expect(errors).toEqual([]);
});

test("mounted segment angles agree across the readouts and relative curve", async ({ page }) => {
  const errors = await openKnownPoses(page);
  await expect(page.locator("#c0c7Angle")).toHaveText("30.0°");
  await page.locator(".relative-readouts").screenshot({path:"qa/audit-angle-unregistered.png"});
  const unit = [1,0,0,0];
  const profile = Object.fromEntries(["C0","C4","C7"].map(node => [node,{
    sensorToBody: node === "C0" ? [Math.cos(Math.PI/36),Math.sin(Math.PI/36),0,0] : unit,
    fusionToCommon: unit,
  }]));
  await page.locator("#segmentProfile").setInputFiles({name:"mounted.json", mimeType:"application/json",
    buffer:Buffer.from(JSON.stringify(profile))});
  await expect(page.locator("#c0c7Angle")).toHaveText("20.0°");
  await page.locator(".relative-readouts").screenshot({path:"qa/audit-angle-calibrated.png"});
  await page.locator("#segmentPanel summary").click();
  await expect(page.locator('[data-segment="overall"] td').nth(1)).toHaveText("+20.0°");
  await page.getByRole("tab",{name:"数据曲线",exact:true}).click();
  await page.getByRole("button",{name:"相对角",exact:true}).click();
  await expect(page.locator('[data-chart="relative"] .signal-readouts strong')).toHaveText(["5.00°","15.00°","20.00°"]);
  expect(errors).toEqual([]);
});

test("signal controls, zoom, keyboard selection and neutral reference remain consistent", async ({ page }) => {
  const errors = await openKnownPoses(page);
  await page.getByRole("tab", { name: "数据曲线", exact: true }).click();
  const canvas = page.locator('[data-chart="C0"] canvas');
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong').first()).toHaveText("30.00°");
  await page.getByRole("button", { name: "Roll", exact: true }).click();
  await expect(page.getByRole("button", { name: "Roll", exact: true })).toHaveAttribute("aria-pressed", "false");
  await page.locator("#curveSignal").selectOption("acceleration");
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong')).toHaveText(["—", "—", "—"]);
  await expect(page.locator("#curveReference")).toContainText("传输原始值");
  await page.locator("#curveSignal").selectOption("gyroscope");
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong')).toHaveText(["—", "—", "—"]);
  await page.locator("#curveSignal").selectOption("orientation");
  await canvas.hover(); await page.mouse.wheel(0, -200);
  await expect(page.locator("#curveHint")).toContainText("手动范围");
  await page.locator("#resetCurveRange").click();
  await expect(page.locator("#curveHint")).not.toContainText("手动范围");
  await page.locator("#neutralButton").click();
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong').first()).toHaveText("0.00°");
  await page.getByRole("button", { name: "相对角", exact: true }).click();
  await expect(page.locator('[data-chart="relative"] .signal-readouts strong')).toHaveText(["0.00°", "0.00°", "0.00°"]);
  await page.locator('[data-chart="relative"] canvas').focus(); await page.keyboard.press("Home");
  await expect(page.locator("#curveSelectedTime")).toHaveText("1.000 s");
  await expect(page.locator('[data-chart="relative"] .signal-readouts strong')).toHaveText(["15.00°", "15.00°", "30.00°"]);
  await page.getByRole("button", { name: "IMU 数据", exact: true }).click();
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong').first()).toHaveText("-30.00°");
  expect(errors).toEqual([]);
});

test("window switching keeps acquisition running and historical selection stable", async ({ page }) => {
  await page.goto("http://127.0.0.1:4173/?demo=1");
  await expect.poll(async () => Number(await page.locator("#historyCount").textContent())).toBeGreaterThan(10);
  await page.getByRole("tab", { name: "数据曲线", exact: true }).click();
  await page.locator("#timelineTicks button").first().click();
  const time = await page.locator("#timelineCurrent").textContent();
  const count = Number(await page.locator("#historyCount").textContent());
  await page.getByRole("tab", { name: "采集诊断", exact: true }).click();
  await expect(page.locator("#window-curves")).toBeHidden();
  await expect(page.locator("#window-pose")).toBeHidden();
  await expect(page.locator("#window-diagnostics")).toBeVisible();
  await expect.poll(async () => Number(await page.locator("#historyCount").textContent())).toBeGreaterThan(count + 5);
  await page.getByRole("tab", { name: "数据曲线", exact: true }).click();
  await expect(page.locator("#curveSelectedTime")).toHaveText(time);
  await page.locator("#liveButton").click();
  await expect(page.locator("#curveMode")).toHaveText("实时");
  await expect(page.locator("#curveSelectedTime")).not.toHaveText(time);
  await page.locator("#tab-curves").focus(); await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#tab-pose")).toBeFocused();
  await expect(page.locator("#window-pose")).toBeVisible();
});

test("mobile curve window stays within the viewport and preserves selected data", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await openKnownPoses(page);
  await page.getByRole("tab", { name: "数据曲线", exact: true }).click();
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong').first()).toHaveText("30.00°");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "qa/curves-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "相对角", exact: true }).click();
  await expect(page.locator('[data-chart="relative"] .signal-readouts strong')).toHaveText(["15.00°", "15.00°", "30.00°"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test("transmitted acceleration and gyro vectors remain unscaled through seeking", async ({ page }) => {
  const errors = await openKnownPoses(page, true);
  await page.getByRole("tab", { name: "数据曲线", exact: true }).click();
  await page.locator("#curveSignal").selectOption("acceleration");
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong')).toHaveText(["30.00", "9.81", "0.00"]);
  await expect(page.locator('[data-chart="C4"] .signal-readouts strong')).toHaveText(["30.00", "9.81", "1.00"]);
  await page.locator("#curveSignal").selectOption("gyroscope");
  await expect(page.locator('[data-chart="C7"] .signal-readouts strong')).toHaveText(["3.00", "2.00", "-2.00"]);
  await page.locator("#previousFrame").click();
  await expect(page.locator('[data-chart="C0"] .signal-readouts strong')).toHaveText(["1.50", "0.00", "-2.00"]);
  await page.locator("#curveSignal").selectOption("acceleration");
  await expect(page.locator('[data-chart="C4"] .signal-readouts strong')).toHaveText(["15.00", "9.81", "1.00"]);
  expect(errors).toEqual([]);
});

test("driving demo shows both comparison rules and preserves historical verdicts", async ({page}) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    const interval = window.setInterval.bind(window);
    window.setInterval = (fn, ms, ...args) => {
      if (ms === 20) { window.advanceDemo = fn; return 0; }
      return interval(fn, ms, ...args);
    };
  });
  await page.goto("http://127.0.0.1:4173/?demo=1");
  const advance = count => page.evaluate(n => { for(let i=0;i<n;i++) window.advanceDemo(); }, count);
  await advance(100);
  for (const view of ["front","side"]) {
    await page.locator(`[data-preset="${view}"]`).click();
    await page.locator(".spine-stage").screenshot({path:`qa/neutral-${view}.png`});
  }
  await advance(79);
  await expect(page.locator("#drivePhase")).toHaveText("看后视镜");
  await expect(page.locator("#driveMain")).not.toContainText("预警");
  await advance(772);
  await expect(page.locator("#drivePhase")).toHaveText("持续低头");
  await expect(page.locator("#driveMain")).toContainText("一级预警");
  await expect(page.locator("#driveC4")).toContainText("一级预警");
  await page.locator("#timelineRange").fill("178");
  await expect(page.locator("#drivePhase")).toHaveText("看后视镜");
  await expect(page.locator("#driveMain")).not.toContainText("预警");
  await page.locator("#neutralButton").click();
  await expect(page.locator("#c0c7Angle")).toHaveText("0.0°");
  await page.locator("#liveButton").click();
  await expect(page.locator("#driveMain")).toContainText("一级预警");
  await expect(page.locator("#c0c7Angle")).toHaveText("24.0°");
  await page.locator("#bodyGhost").uncheck();
  await page.locator('[data-preset="side"]').click();
  await page.locator(".spine-stage").screenshot({path:"qa/nod-side.png"});
  await page.locator('[data-preset="driver"]').click();
  await page.locator(".spine-panel").screenshot({path:"qa/driving-nod.png"});
  await advance(800);
  await expect(page.locator("#drivePhase")).toHaveText("肩背与头颈共同前倾");
  await expect(page.locator("#driveMain")).toHaveText("范围内");
  await expect(page.locator("#driveC4")).toContainText("一级预警");
  await advance(175);
  await expect(page.locator("#drivePhase")).toHaveText("大幅低头检查");
  await expect(page.locator("#driveMain")).toContainText("计时中");
  await page.locator("#timelineRange").fill("1750");
  await expect(page.locator("#timelineCurrent")).toHaveText("35.001 s");
  await expect(page.locator("#driveMain")).toHaveText("范围内");
  await expect(page.locator("#driveC4")).toContainText("一级预警");
  await page.locator("#liveButton").click();
  await expect(page.locator("#timelineCurrent")).toHaveText("38.501 s");
  await expect(page.locator("#drivePhase")).toHaveText("大幅低头检查");
  await page.locator("#timelineRange").fill("950");
  await page.locator("#demoButton").click();
  await expect(page.locator("#driveMain")).toContainText("一级预警");
  await page.locator(".drive-monitor").screenshot({path:"qa/audit-history-alarm.png"});
  await page.locator("#liveButton").click();
  await expect(page.locator("#driveMain")).toHaveText("等待连接");
  await expect(page.locator("#driveC4")).toHaveText("等待连接");
  await expect(page.locator("#modelState")).toHaveText("模拟已停止 · 保留最后姿态");
  await page.locator(".drive-monitor").screenshot({path:"qa/audit-stopped-live.png"});
  expect(errors).toEqual([]);
});

test("serial preview gates alarms on registration and explicit live neutral", async ({page}) => {
  // Frames are injected in batches. Advance the browser receipt clock only
  // when explicitly testing a host-side outage, independent of fixture time.
  await page.addInitScript(() => {
    let now = performance.now();
    Object.defineProperty(performance, "now", { value: () => now });
    window.advanceReceiptClock = (elapsed) => { now += elapsed; };
  });
  const errors = await openBinary(page);
  const profile = Object.fromEntries(["C0","C4","C7"].map(n => [n,{
    sensorToBody:[1,0,0,0],fusionToCommon:[1,0,0,0]}]));
  await page.evaluate(data => window.testSerialReceive(data), binaryFrame(1));
  await expect(page.locator("#driveMain")).toContainText("载入三节点配准");
  await page.locator("#segmentProfile").setInputFiles({name:"identity.json",mimeType:"application/json",
    buffer:Buffer.from(JSON.stringify(profile))});
  const send = async (from,to,flexion) => {
    const bytes=[];
    for(let i=from;i<=to;i++) {
      const frame=Uint8Array.from(binaryFrame(i)), v=new DataView(frame.buffer);
      for(let j=0;j<3;j++) {
        const p=11+40*j, pitch=flexion*[1,.7,0][j]*Math.PI/180;
        v.setUint16(p+2,1,true); frame[p+37]=255;
        for(let k=0;k<3;k++) v.setUint32(p+4+k*4,1e6+i*20000+j*500+k*100,true);
        [Math.cos(pitch/2),0,Math.sin(pitch/2),0].forEach((q,k)=>v.setInt16(p+16+k*2,Math.round(q*16384),true));
        [-Math.sin(pitch),0,Math.cos(pitch)].forEach((g,k)=>v.setInt16(p+24+k*2,Math.round(g*981),true));
      }
      v.setUint16(frame.length-2,crc16(frame.subarray(2,-2)),true);
      bytes.push(...frame);
    }
    await page.evaluate(data=>window.testSerialReceive(data),bytes);
  };
  await send(2,2,0);
  await expect(page.locator("#driveMain")).toHaveText("等待个人中立位");
  await page.locator("#neutralButton").click();
  await expect(page.locator("#driveMain")).toHaveText("保持中立位静止 1 秒");
  await send(3,56,0);
  await expect(page.locator("#driveMain")).toHaveText("范围内");
  await send(57,575,24);
  await expect(page.locator("#driveMain")).toContainText("一级预警");
  await expect(page.locator("#driveC4")).toContainText("计时中");
  await send(576,625,24);
  await expect(page.locator("#driveC4")).toContainText("一级预警");
  await page.evaluate(() => window.advanceReceiptClock(501));
  await expect(page.locator("#driveMain")).toHaveText("等待三节点新帧");
  await expect(page.locator("#driveC4")).toHaveText("等待三节点新帧");
  await send(626,626,24);
  await expect(page.locator("#driveMain")).toContainText("计时中");
  await expect(page.locator("#driveC4")).toContainText("计时中");
  await page.evaluate(data => window.testSerialReceive(data), binaryFrame(627,true));
  await expect(page.locator("#driveMain")).toHaveText("数据不足");
  await page.locator("#timelineRange").fill("624");
  await expect(page.locator("#driveMain")).toContainText("一级预警");
  await page.locator("#liveButton").click();
  await expect(page.locator("#driveMain")).not.toContainText("预警");
  await page.locator("#connectButton").click();
  await expect(page.locator("#driveMain")).toHaveText("等待连接");
  expect(errors).toEqual([]);
});

test("shoulder lean, fixed grips and chin clearance preserve the IMU constraints", async ({page}) => {
  await page.goto("http://127.0.0.1:4173/");
  const audit = await page.evaluate(async () => {
    const { SpineView } = await import("/js/visualization.js");
    const { sceneRotation } = await import("/js/neck-rig.js");
    const { driverLeanAmount } = await import("/js/driver-lean.js");
    const { eulerDegreesToQuaternion } = await import("/js/math.js");
    const { Quaternion, Raycaster, Vector3 } = await import("/vendor/three.module.js");
    const view = new SpineView(document.createElement("canvas"));
    const poses = [
      [[0,0,0], [0,0,0], [0,0,0]],
      [[0,26,0], [0,18,0], [0,2,0]],
      [[0,0,-42], [0,0,-16], [0,0,-2]],
      [[0,0,42], [0,0,16], [0,0,2]],
      [[17,23,37], [8,11,14], [3,4,6]],
      [[0,19,0], [0,19,0], [0,19,0]],
      [[0,78,0], [0,50,0], [0,17,0]],
      [[10,81,18], [5,52,7], [0,21,1]],
    ];
    const lengths = () => view.cervical.slice(1).map((bone,i) => bone.position.distanceTo(view.cervical[i].position));
    const restingLengths = lengths();
    const backAtStart = view.thoracic.at(-1).position.clone();
    const baseAtStart = view.cervical[0].position.clone();
    let maxAnchorError = 0, maxLengthError = 0, maxGripMovement = 0;
    let commonBackMotion = 0, commonBaseMotion = 0, jawDepth = Infinity, checkedJaws = 0;
    const sample = new Vector3(), origin = new Vector3();
    const ray = new Raycaster(origin, new Vector3(0,0,-1));
    for (const pose of poses) {
      const anchors = [["C0",7],["C4",3],["C7",0]];
      const samples = Object.fromEntries(anchors.map(([node],i) => [node,{q:eulerDegreesToQuaternion(...pose[i])}]));
      view.update(samples,true);
      for (const [node,index] of anchors) {
        const q=sceneRotation(samples[node].q);
        const expected=new Quaternion(q.x,q.y,q.z,q.w);
        maxAnchorError=Math.max(maxAnchorError,view.cervical[index].quaternion.angleTo(expected));
      }
      maxLengthError=Math.max(maxLengthError,...lengths().map((length,i) => Math.abs(length-restingLengths[i])));
      if (pose[0][1] === 19) {
        commonBackMotion = view.thoracic.at(-1).position.z - backAtStart.z;
        commonBaseMotion = view.cervical[0].position.z - baseAtStart.z;
      }
      for (const mesh of view.driver.body.children) {
        const rest=mesh.geometry.attributes.position, goal=mesh.geometry.morphAttributes.position[0];
        for (let i=0;i<rest.count;i+=3) {
          if (rest.getZ(i) < 2.13 || rest.getY(i) < 3.05) continue;
          maxGripMovement=Math.max(maxGripMovement,Math.abs(goal.getY(i)-rest.getY(i)),Math.abs(goal.getZ(i)-rest.getZ(i)));
        }
      }
      if (pose[0][1] >= 70) {
        view.scene.updateMatrixWorld(true);
        // Probe the lower jaw against the actual body mesh, including morph targets.
        for (const [x,y,z] of [[0,.075,.235],[0,.12,.305],[-.12,.18,.30],[.12,.18,.30],[0,.26,.35]]) {
          sample.set(x,y,z).applyMatrix4(view.driver.head.matrixWorld);
          ray.ray.origin.set(sample.x,sample.y,sample.z+4);
          const front=ray.intersectObject(view.driver.body,true)[0];
          if (front) { checkedJaws++; jawDepth=Math.min(jawDepth,sample.z-front.point.z); }
        }
      }
    }
    view.renderer.dispose();
    view.renderer.forceContextLoss();
    const mixedLean = driverLeanAmount(sceneRotation(eulerDegreesToQuaternion(38,19,27)));
    const straightLean = driverLeanAmount(sceneRotation(eulerDegreesToQuaternion(0,19,0)));
    return {maxAnchorError,maxLengthError,maxGripMovement,commonBackMotion,commonBaseMotion,jawDepth,checkedJaws,
      leanCouplingError: Math.abs(mixedLean - straightLean)};
  });
  expect(audit.maxAnchorError).toBeLessThan(1e-6);
  expect(audit.maxLengthError).toBeLessThan(1e-9);
  expect(audit.commonBackMotion).toBeGreaterThan(.2);
  expect(audit.commonBaseMotion).toBeGreaterThan(.2);
  expect(audit.maxGripMovement).toBeLessThan(1e-8);
  expect(audit.checkedJaws).toBeGreaterThan(0);
  expect(audit.jawDepth).toBeGreaterThan(.02);
  expect(audit.leanCouplingError).toBeLessThan(1e-9);
});

test("three IMUs show correct signed degrees and model directions for single-axis actions", async ({page}) => {
  await page.addInitScript(() => {
    const interval = window.setInterval.bind(window);
    window.setInterval = (fn, ms, ...args) => {
      if (ms === 20) { window.advanceDemo = fn; return 0; }
      return interval(fn, ms, ...args);
    };
  });
  await page.goto("http://127.0.0.1:4173/?demo=1");
  await page.evaluate(() => { for (let i=0; i<=450; i++) window.advanceDemo(); });
  await page.locator("#segmentPanel summary").click();
  const signed = page.locator('[data-segment="overall"] td');
  const poses = [
    [178, "看后视镜", ["+0.0°", "+0.0°", "+40.0°", "有效"]],
    [227, "看后视镜", ["+0.0°", "+0.0°", "-40.0°", "有效"]],
    [275, "左侧屈", ["+0.0°", "-18.0°", "+0.0°", "有效"]],
    [320, "右侧屈", ["+0.0°", "+18.0°", "+0.0°", "有效"]],
    [450, "持续低头", ["+24.0°", "+0.0°", "+0.0°", "有效"]],
  ];
  for (const [index, phase, values] of poses) {
    await page.locator("#timelineRange").fill(String(index));
    await expect(page.locator("#drivePhase")).toHaveText(phase);
    await expect(signed).toHaveText(values);
  }
  const result = await page.evaluate(async () => {
    const { SpineView } = await import("/js/visualization.js");
    const { drivingFrame } = await import("/js/driving-demo.js");
    const { Vector3 } = await import("/vendor/three.module.js");
    const view = new SpineView(document.createElement("canvas"));
    const checks = [178,227,275,320,450].map(index => {
      const frame = drivingFrame(index);
      view.update(Object.fromEntries(frame.samples.map(sample => [sample.node,sample])),true);
      const q = view.driver.head.quaternion;
      return {
        forward: new Vector3(0,0,1).applyQuaternion(q).toArray(),
        up: new Vector3(0,1,0).applyQuaternion(q).toArray(),
        shoulder: view.driver.body.children[0].morphTargetInfluences[0],
      };
    });
    view.renderer.dispose();
    view.renderer.forceContextLoss();
    return checks;
  });
  const [leftTurn, rightTurn, leftBend, rightBend, nod] = result;
  const sin = degrees => Math.sin(degrees * Math.PI / 180);
  const cos = degrees => Math.cos(degrees * Math.PI / 180);
  expect(leftTurn.forward[0]).toBeCloseTo(sin(42),9);
  expect(rightTurn.forward[0]).toBeCloseTo(-sin(42),9);
  expect(leftTurn.up[1]).toBeCloseTo(1,9);
  expect(rightTurn.up[1]).toBeCloseTo(1,9);
  expect(leftBend.up[0]).toBeCloseTo(sin(18),9);
  expect(rightBend.up[0]).toBeCloseTo(-sin(18),9);
  expect(nod.forward[1]).toBeCloseTo(-sin(26),9);
  expect(nod.forward[2]).toBeCloseTo(cos(26),9);
  expect(result.slice(0,4).every(pose => Math.abs(pose.shoulder) < 1e-9)).toBe(true);
});
