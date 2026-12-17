// Extract local reference landmarks without copying photographs into the app.
// node tools/inspect-reference-poses.mjs <output.json> <photo.jpg> [...]
import { chromium } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
const [output, ...photos] = process.argv.slice(2);
if (!output || !photos.length) throw new Error("Supply output JSON and reference photograph paths");
const browser = await chromium.launch({ channel: "msedge" });
try {
  const page = await browser.newPage();
  await page.goto(process.env.HOSTAPP_REFERENCE_URL || "http://127.0.0.1:4173/");
  await page.evaluate(async () => {
    const { PoseLandmarker, FilesetResolver } = await import("/vendor/tasks-vision/vision_bundle.mjs");
    const fileset = await FilesetResolver.forVisionTasks("/vendor/tasks-vision/wasm");
    window.referenceDetector = await PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: "/vendor/models/pose_landmarker_lite.task", delegate: "CPU" },
      runningMode: "IMAGE", numPoses: 2, minPoseDetectionConfidence: 0.65,
      minPosePresenceConfidence: 0.65, minTrackingConfidence: 0.65,
    });
  });
  const results = [];
  for (const photo of photos) {
    const data = (await readFile(photo)).toString("base64");
    const result = await page.evaluate(async (data) => {
      const img = new Image(); img.src = `data:image/jpeg;base64,${data}`; await img.decode();
      return { width: img.naturalWidth, height: img.naturalHeight, landmarks: window.referenceDetector.detect(img).landmarks };
    }, data);
    results.push({ name: basename(photo), ...result });
    console.log(JSON.stringify({ name: basename(photo), count: result.landmarks.length,
      points: result.landmarks[0]?.map((p, i) => ({ i, ...p })).filter((p) => [0, 2, 5, 7, 8, 9, 10, 11, 12, 23, 24].includes(p.i)) }));
  }
  await writeFile(output, JSON.stringify(results, null, 2) + "\n");
  await page.evaluate(() => window.referenceDetector.close());
} finally { await browser.close(); }
