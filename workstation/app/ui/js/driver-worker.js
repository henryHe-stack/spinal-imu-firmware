import { DriverMonitor } from "./driver-monitor.js";

// Live samples are timed on acquisition, independent of chart paint and RAF.
const detector = new DriverMonitor();
self.onmessage = ({ data }) => {
  const { command, generation, timestampUs, angles, gap, sent } = data;
  if (command === "start") { detector.startReference(); return; }
  if (command === "gap") { detector.breakStream(); return; }
  const result = detector.update(timestampUs / 1000, angles, gap);
  if (result) self.postMessage({ generation, timestampUs, result, sent });
};
