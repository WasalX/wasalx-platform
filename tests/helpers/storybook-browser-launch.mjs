import { performance } from "node:perf_hooks";
import { chromium } from "@playwright/test";

export async function launchSyntheticBrowser(
  journey,
  executablePath = process.env.WASALX_VISUAL_BROWSER_PATH,
) {
  const options = {
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  };
  const started = performance.now();
  const browser = await chromium.launch(options);
  const durationMs = Math.ceil(performance.now() - started);
  const mode =
    executablePath === chromium.executablePath()
      ? "full-chromium"
      : executablePath
        ? "other-executable"
        : "bundled-headless";
  console.log(
    JSON.stringify({
      event: "storybook-browser-launch",
      journey,
      mode,
      durationMs,
    }),
  );
  return browser;
}
