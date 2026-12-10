import { chromium, defineConfig } from '@playwright/test';

const browserPath = process.env.WASALX_AUTH_TEST_BROWSER_PATH;
// Twelve default cases peaked at 1.8 s across 16 green Tier 3 runs (4–8 Dec 2026).
const defaultTestTimeoutMs = 5_000;
// Full Chromium worker startup plus runner overhead peaked at 3.767 s in 16 hosted runs.
const fullChromiumLaunchTimeoutMs = 5_000;

// Isolated native Keycloak coverage; never supplies or records production credentials.
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'keycloak-signin.spec.ts',
  outputDir: './output/playwright/identity',
  workers: 1,
  retries: 0,
  timeout: defaultTestTimeoutMs,
  reporter: [['list'], ['json', { outputFile: 'output/playwright/identity-tests.json' }]],
  use: {
    ...(browserPath ? {} : { channel: 'chrome' }),
    launchOptions: {
      ...(browserPath ? { executablePath: browserPath } : {}),
      ...(browserPath === chromium.executablePath() ? { timeout: fullChromiumLaunchTimeoutMs } : {}),
    },
    headless: true,
    contextOptions: { reducedMotion: 'reduce' },
    // CI records whole tests, so cap unmeasured actions at the default test budget.
    actionTimeout: defaultTestTimeoutMs,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
  },
});
