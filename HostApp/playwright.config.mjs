import { defineConfig } from "@playwright/test";
const port = process.env.HOSTAPP_TEST_PORT || "4173";

export default defineConfig({
  testDir: "./tests",
  testMatch: "*.spec.mjs",
  workers: 1,
  reporter: "line",
  use: {
    channel: "msedge",
    viewport: { width: 1440, height: 1000 },
  },
  webServer: {
    command: "node server.mjs",
    url: `http://127.0.0.1:${port}`,
    env: { PORT: port },
    reuseExistingServer: true,
  },
});
