import { defineConfig } from '@playwright/test';

const browserPath = process.env.WASALX_AUTH_TEST_BROWSER_PATH;

// Isolated native Keycloak coverage; never supplies or records production credentials.
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'keycloak-signin.spec.ts',
  outputDir: './output/playwright/identity',
  workers: 1,
  retries: 0,
  // Default from 12 non-journey cases over 16 green Tier 3 runs (4-8 Dec 2026): max 1.8 s; ceil5(max x 1.25).
  timeout: 5_000,
  // Action limits are not in the logs; bounded by the 5 s default test budget they run under.
  reporter: [['list'], ['json', { outputFile: 'output/playwright/identity-tests.json' }]],
  use: { ...(browserPath ? { launchOptions: { executablePath: browserPath } } : { channel: 'chrome' }), headless: true, contextOptions: { reducedMotion: 'reduce' }, actionTimeout: 5_000, trace: 'off', video: 'off', screenshot: 'off' },
});
