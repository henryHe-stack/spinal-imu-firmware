// Exercise the real VIDEO detector + full automatic PC zero path on local photos.
// Uses a synthetic live serial feed; does not contact an IMU or store the images.
import { chromium } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
const photos = process.argv.slice(2);
if (!photos.length) throw new Error("Supply local reference photograph paths");
const browser = await chromium.launch({ channel: "msedge" });
try {
  for (const photo of photos) {
    const page = await browser.newPage();
    await page.addInitScript((data) => {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async () => {
        const img = new Image(); img.src = `data:image/jpeg;base64,${data}`; await img.decode();
        const canvas = document.createElement("canvas"); canvas.width = img.width; canvas.height = img.height;
        const ctx = canvas.getContext("2d"); ctx.drawImage(img, 0, 0);
        const timer = setInterval(() => ctx.drawImage(img, 0, 0), 50);
        const stream = canvas.captureStream(20), track = stream.getVideoTracks()[0], stop = track.stop.bind(track);
        track.stop = () => { clearInterval(timer); stop(); }; return stream;
      } });
      Object.defineProperty(navigator.mediaDevices, "enumerateDevices", { configurable: true, value: async () => [] });
      let controller, timer;
      const port = {
        open: async () => {
          let seq = 0;
          timer = setInterval(() => {
            const samples = ["C0", "C4", "C7"].map((node) => ({ node, timestamp_us: seq * 50000,
              q: [1, 0, 0, 0], cal: 3, flags: 1 }));
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ seq: seq++, samples }) + "\n"));
          }, 50);
        }, close: async () => clearInterval(timer),
        readable: new ReadableStream({ start(value) { controller = value; } }),
        writable: new WritableStream({ write() {} }),
      };
      Object.defineProperty(navigator, "serial", { configurable: true, value: { requestPort: async () => port } });
    }, (await readFile(photo)).toString("base64"));
    await page.goto(process.env.HOSTAPP_REFERENCE_URL || "http://127.0.0.1:4173/");
    await page.locator("#tab-setup").click();
    await page.locator("#c7PlacementConfirmed").check();
    await page.locator("[data-camera-voice]").uncheck();
    await page.locator("#connectButton").click();
    await page.waitForFunction(() => Number(document.querySelector("#historyCount").textContent) > 0);
    await page.locator("[data-camera-start]").click();
    try {
      await page.waitForFunction(() => document.querySelector("#cameraNeutral").dataset.state === "complete", null, { timeout: 15000 });
      console.log("PASS: " + basename(photo) + " / " + await page.locator("[data-camera-metrics]").textContent() + " / " + await page.locator("#segmentState").textContent());
    } catch (error) {
      throw new Error(basename(photo) + ": " + await page.locator("[data-camera-status]").textContent() + " / " + await page.locator("[data-camera-metrics]").textContent(), { cause: error });
    } finally { await page.close(); }
  }
} finally { await browser.close(); }
