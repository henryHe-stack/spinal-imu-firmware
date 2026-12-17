import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
const fixture = JSON.parse(readFileSync(new URL("./fixtures/firmware-v1.json", import.meta.url)));
import { references } from "./fixtures/neutral-synthetic.mjs";
const baseUrl = `http://127.0.0.1:${process.env.HOSTAPP_TEST_PORT || "4173"}`;

async function setup(page, { detector = true, serial = true, cameraFps = 20, placement = true } = {}) {
  const errors = []; page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((cameraFps) => {
    window.cameraPoseForTest = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 0 }));
    const offset = 0.044 * 0.17;
    for (const [index, x, y] of [[7, 0.5 + offset, 0.25], [2, 0.56 + offset, 0.25 - Math.tan(31.5 * Math.PI / 180) * 0.06],
      [0, 0.6 + offset, 0.27], [11, 0.5, 0.42]])
      window.cameraPoseForTest[index] = { x, y, visibility: 0.99, presence: 0.99 };
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async () => {
      const canvas = document.createElement("canvas"); canvas.width = canvas.height = 720;
      const ctx = canvas.getContext("2d");
      const timer = setInterval(() => { ctx.fillStyle = "#123"; ctx.fillRect(0, 0, 720, 720); }, 1000 / cameraFps);
      const stream = canvas.captureStream(cameraFps);
      window.testCameraTrack = stream.getVideoTracks()[0];
      const stop = window.testCameraTrack.stop.bind(window.testCameraTrack);
      window.testCameraTrack.stop = () => { clearInterval(timer); stop(); };
      return stream;
    } });
    Object.defineProperty(navigator.mediaDevices, "enumerateDevices", { configurable: true,
      value: async () => [{ kind: "videoinput", deviceId: "fake", label: "测试摄像头" }] });
    const port = { open: async () => {}, close: async () => {},
      readable: new ReadableStream({
        start(controller) { window.feedImu = (bytes) => controller.enqueue(Uint8Array.from(bytes)); },
        cancel() { clearInterval(window.imuTimer); window.feedImu = () => {}; },
      }),
      writable: new WritableStream({ write() {} }) };
    Object.defineProperty(navigator, "serial", { configurable: true, value: { requestPort: async () => port } });
  }, cameraFps);
  if (detector) await page.route("**/vendor/tasks-vision/vision_bundle.mjs", (route) => route.fulfill({
    contentType: "text/javascript", body: `export const FilesetResolver = { forVisionTasks: async () => ({}) };
    export const PoseLandmarker = { createFromOptions: async () => ({
      detectForVideo: () => ({landmarks: window.cameraMissingForTest ? [] : [window.cameraPoseForTest]}), close() {}
    }) };`,
  }));
  await page.goto(baseUrl);
  await page.locator("#tab-setup").click();
  if (placement) await page.locator("#c7PlacementConfirmed").check();
  await page.locator("[data-camera-voice]").uncheck();
  if (serial) {
    await page.locator("#connectButton").click();
    await page.evaluate(async (hex) => {
      const { crc16 } = await import("/js/wire.js");
      let seq = 0;
      window.imuTimer = setInterval(() => {
        const frame = Uint8Array.from(hex.match(/../g).map((x) => parseInt(x, 16)));
        const v = new DataView(frame.buffer); v.setUint32(6, ++seq, true);
        for (let i = 0; i < 3; i++) for (const off of [4, 8, 12]) v.setUint32(11 + i * 40 + off, 1000000 + seq * 50000 + i * 1000, true);
        v.setUint16(frame.length - 2, crc16(frame.subarray(2, -2)), true); window.feedImu([...frame]);
      }, 50);
    }, fixture.sample);
    await expect(page.locator("#historyCount")).not.toHaveText("0");
  }
  return errors;
}

test("C7 guide and camera share a mobile setup view; manual confirmation gates access", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = await setup(page, { placement: false, serial: false });
  await expect(page.locator("#window-setup .placement-guide")).toBeVisible();
  await expect(page.getByRole("heading", { name: "找到 C7，贴好传感器" })).toBeVisible();
  await expect(page.locator(".placement-steps li")).toContainText(["略低头", "抬头到平视", "可能是 C7", "芯片中心"]);
  await expect(page.locator(".placement-guide")).not.toContainText(/一个人|单人|标记|手机|镜子/);
  await expect(page.locator("#window-setup #cameraNeutral")).toBeVisible();
  await expect(page.locator("#window-setup svg[role=img]")).toHaveAccessibleName(/C7 位于 C6 与 T1 之间/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator("[data-camera-start]").click();
  await expect(page.locator("[data-camera-status]")).toContainText("按步骤找到 C7");
  expect(await page.evaluate(() => !!window.testCameraTrack)).toBe(false);
  await expect(page.locator("#c7PlacementConfirmed")).toBeFocused();
  await page.locator("#c7PlacementConfirmed").check();
  await page.locator("[data-camera-start]").click();
  await expect(page.locator("[data-camera-status]")).toContainText("请连接真实串口");
  await page.locator("#tab-pose").click();
  await expect(page.locator("#window-setup")).toBeHidden();
  expect(await page.evaluate(() => window.testCameraTrack.readyState)).toBe("ended");
  expect(errors).toEqual([]);
});

test("C7 placement guide remains legible on desktop", async ({ page }, info) => {
  const errors = await setup(page, { placement: false, serial: false });
  await expect(page.locator(".placement-content")).toHaveCSS("font-size", "15px");
  const guide = await page.locator(".placement-guide").boundingBox();
  const camera = await page.locator("#cameraNeutral").boundingBox();
  expect(camera.x).toBeGreaterThanOrEqual(guide.x + guide.width);
  await page.screenshot({ path: info.outputPath("c7-setup.png"), fullPage: true });
  expect(errors).toEqual([]);
});

test("camera guidance corrects pose, captures live IMU neutral once, and releases the camera", async ({ page }) => {
  const errors = await setup(page);
  await page.evaluate(() => { window.cameraPoseForTest[2].y = 0.28; });
  await page.locator("[data-camera-start]").click();
  await expect(page.locator("[data-camera-status]")).toContainText("后仰一点");
  await expect(page.locator("#neutralButton")).toBeDisabled();
  await page.evaluate(() => { window.cameraPoseForTest[2].y = 0.25 - Math.tan(31.5 * Math.PI / 180) * 0.06; });
  await expect(page.locator("#cameraNeutral")).toHaveAttribute("data-state", "complete", { timeout: 10000 });
  await expect(page.locator("#segmentState")).toContainText("相对中立位");
  await expect(page.locator("#neutralButton")).toBeEnabled();
  expect(await page.evaluate(() => window.testCameraTrack.readyState)).toBe("ended");
  await page.locator("#connectButton").click();
  await expect(page.locator("#cameraNeutral")).toHaveAttribute("data-state", "idle");
  await expect(page.locator("[data-camera-status]")).toContainText("串口已断开");
  expect(errors).toEqual([]);
});

test("tracking loss and stale IMU reset the camera hold and cancellation frees resources", async ({ page }) => {
  const errors = await setup(page);
  await page.locator("[data-camera-start]").click();
  await expect.poll(() => page.locator("progress").evaluate((e) => e.value)).toBeGreaterThan(0.25);
  await page.evaluate(() => { window.cameraMissingForTest = true; });
  await expect(page.locator("[data-camera-status]")).toContainText("请侧身坐好");
  expect(await page.locator("progress").evaluate((e) => e.value)).toBe(0);
  await page.evaluate(() => { window.cameraMissingForTest = false; clearInterval(window.imuTimer); });
  await expect(page.locator("[data-camera-status]")).toContainText("IMU 数据已停止更新");
  await page.locator("[data-camera-stop]").click();
  expect(await page.evaluate(() => window.testCameraTrack.readyState)).toBe("ended");
  await expect(page.locator("#segmentState")).not.toContainText("相对中立位");
  expect(errors).toEqual([]);
});

test("no serial input cannot auto-calibrate and permission rejection permits retry", async ({ page }) => {
  const errors = await setup(page, { serial: false });
  await page.locator("[data-camera-start]").click();
  await expect(page.locator("[data-camera-status]")).toContainText("请连接真实串口");
  await page.locator("[data-camera-stop]").click();
  await page.evaluate(() => { Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true,
    value: async () => { throw new DOMException("Denied", "NotAllowedError"); } }); });
  await page.locator("[data-camera-start]").click();
  await expect(page.locator("[data-camera-status]")).toContainText("摄像头权限未允许");
  await expect(page.locator("[data-camera-start]")).toBeEnabled();
  expect(errors).toEqual([]);
});

test("bundled real MediaPipe model loads offline and does not calibrate an empty image", async ({ page }) => {
  test.setTimeout(45000);
  const errors = await setup(page, { detector: false, serial: false });
  const external = [];
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => { external.push(route.request().url()); return route.abort(); });
  await page.locator("[data-camera-start]").click();
  await expect(page.locator("[data-camera-status]")).toContainText("请侧身坐好", { timeout: 30000 });
  await page.locator("[data-camera-stop]").click();
  expect(external).toEqual([]); expect(errors).toEqual([]);
});

test("module MIME failures are identified as model loading errors and release the camera", async ({ page }) => {
  await setup(page, { detector: false, serial: false });
  await page.route("**/vendor/tasks-vision/vision_bundle.mjs", (route) => route.fulfill({
    contentType: "application/octet-stream", body: "export const PoseLandmarker = {};",
  }));
  await page.locator("[data-camera-start]").click();
  await expect(page.locator("[data-camera-status]")).toContainText("姿态识别模块加载失败");
  await expect(page.locator("[data-camera-status]")).toContainText("打开网页版上位机.cmd");
  await expect(page.locator("[data-camera-start]")).toBeEnabled();
  expect(await page.evaluate(() => window.testCameraTrack.readyState)).toBe("ended");
});

test("synthetic head and shoulder reference automatically zeroes three IMUs without lower body", async ({ page }) => {
  const errors = await setup(page);
  // Canvas is square; rescale normalized y so reference pixel geometry is retained.
  const reference = references[2];
  await page.evaluate(({ landmarks, width, height }) => {
    window.cameraPoseForTest = landmarks[0].map((p) => ({ ...p, y: 0.1 + p.y * height / width }));
  }, reference);
  await expect(page.locator("[data-camera-pitch]")).toHaveValue("31.5");
  await page.locator("[data-camera-start]").click();
  await expect(page.locator("[data-camera-status]")).toContainText("位置合适");
  await expect(page.locator("#cameraNeutral")).toHaveAttribute("data-state", "complete", { timeout: 10000 });
  await expect(page.locator("#segmentState")).toContainText("相对中立位");
  await page.locator("#tab-pose").click();
  await page.locator("#segmentPanel summary").click();
  for (const axis of ["flexion", "lateral", "axial"]) {
    const text = await page.locator(`[data-rel='C0C7:${axis}']`).textContent();
    expect(Math.abs(parseFloat(text))).toBeLessThan(0.01);
  }
  expect(errors).toEqual([]);
});

test("jittering neutral pose at low camera FPS completes automatically and announces completion once", async ({ page }) => {
  const errors = await setup(page, { cameraFps: 4 });
  await page.evaluate(() => {
    window.testSpoken = [];
    Object.defineProperty(window, "speechSynthesis", { configurable: true, value: {
      cancel() {}, getVoices: () => [], speak: (utterance) => window.testSpoken.push(utterance.text),
    } });
    const base = structuredClone(window.cameraPoseForTest); let frame = 0;
    window.testJitterTimer = setInterval(() => {
      const sign = ++frame % 2 ? -1 : 1, pitch = 31.5 + sign * 3.8, dx = sign * 0.06 * 0.17;
      const points = structuredClone(base);
      for (const i of [0, 2, 7]) points[i].x += dx;
      points[2].y = points[7].y - Math.tan(pitch * Math.PI / 180) * Math.abs(points[2].x - points[7].x);
      window.cameraPoseForTest = points;
    }, 200);
  });
  await page.locator("[data-camera-voice]").check();
  await page.locator("[data-camera-start]").click();
  await expect(page.locator("#cameraNeutral")).toHaveAttribute("data-state", "complete", { timeout: 5000 });
  await expect(page.locator("[data-camera-status]")).toContainText("校准完成");
  await expect(page.locator("#segmentState")).toContainText("相对中立位");
  await expect(page.locator("#cameraNeutral")).toHaveAttribute("data-calibration-phase", "complete");
  const spoken = await page.evaluate(() => window.testSpoken);
  expect(spoken.filter((message) => message.includes("保持不动三秒"))).toHaveLength(1);
  expect(spoken.filter((message) => message.includes("校准完成"))).toHaveLength(1);
  await page.waitForTimeout(700);
  expect(await page.evaluate(() => window.testSpoken.length)).toBe(spoken.length);
  expect(errors).toEqual([]);
});
