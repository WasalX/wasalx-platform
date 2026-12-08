import assert from "node:assert/strict";

// Initial worker startup plus runner overhead peaked at 3.481 s in 16 hosted runs.
export const storybookBrowserLaunchTimeoutMs = 5_000;
export const syntheticBrowserLaunchTimeoutEnv = "WASALX_SYNTHETIC_BROWSER_LAUNCH_TIMEOUT_MS";

export function syntheticBrowserLaunchOptions(env = process.env) {
  const timeout = Number(env[syntheticBrowserLaunchTimeoutEnv] ?? storybookBrowserLaunchTimeoutMs);
  assert(Number.isInteger(timeout) && timeout > 0 && timeout <= storybookBrowserLaunchTimeoutMs,
    `${syntheticBrowserLaunchTimeoutEnv} must be a positive integer within the Chromium launch budget`);

  const executablePath = env.WASALX_VISUAL_BROWSER_PATH;
  return {
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    timeout,
  };
}
