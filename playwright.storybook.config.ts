import { chromium, defineConfig } from "@playwright/test";
import { resolve } from "node:path";

const browserPath = process.env.WASALX_VISUAL_BROWSER_PATH;
// Full Chromium worker startup plus runner overhead peaked at 3.481 s in 16 hosted runs.
const fullChromiumLaunchTimeoutMs = 5_000;

export default defineConfig({
  testDir: "./tests/visual",
  outputDir: "./test-results/storybook",
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  // Default from 3,584 samples over 16 green Tier 3 runs (4-8 Dec 2026): p95 5.2 s, max 7.8 s; ceil5(max x 1.25).
  // Synthetic operator journeys keep their own measured budgets in tests/visual/inbox-synthetic.spec.ts.
  timeout: 10_000,
  reporter: [["list"], ["html", { open: "never", outputFolder: resolve("output", "playwright", "design-system") }]],
  snapshotPathTemplate: "{testDir}/__screenshots__/{platform}/{arg}{ext}",
  use: {
    baseURL: "http://127.0.0.1:6011",
    browserName: "chromium",
    colorScheme: "light",
    deviceScaleFactor: 1,
    headless: true,
    launchOptions: {
      ...(browserPath ? { executablePath: browserPath } : {}),
      ...(browserPath === chromium.executablePath() ? { timeout: fullChromiumLaunchTimeoutMs } : {}),
    },
    locale: "en-US",
    screenshot: "only-on-failure",
    timezoneId: "Asia/Riyadh",
    trace: "retain-on-failure",
    viewport: { width: 1440, height: 1000 },
  },
  webServer: {
    command: "node scripts/serve-storybook-static.mjs",
    reuseExistingServer: false,
    timeout: 30_000,
    url: "http://127.0.0.1:6011/index.json",
  },
});
