// Synthetic UI bridge acceptance only; native/provider evidence is separate.
// The existing Playwright Storybook webServer owns startup and teardown.
import { test } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { storybookBrowserLaunchTimeoutMs, syntheticBrowserLaunchTimeoutEnv } from "../helpers/storybook-browser-launch.mjs";

const repository = fileURLToPath(new URL("../../", import.meta.url));
// Upper bounds from ten hosted merge-queue runs: https://github.com/WasalX/wasalx-platform/pull/1216
// Playwright rounds runs over a minute to tenths of a minute.
const journeys = [
  { surface: "inbox", script: "tests/inbox-browser.mjs", observedSeconds: 69 },
  { surface: "groups", script: "tests/group-inbox-browser.mjs", observedSeconds: 63 },
  { surface: "administration", script: "tests/admin-browser.mjs", observedSeconds: 135 },
  { surface: "service-access", script: "tests/service-access-browser.mjs", observedSeconds: 81 },
  { surface: "privacy", script: "tests/privacy-target-browser.mjs", observedSeconds: 44 },
];
const teardownMs = 5_000;

for (const { surface, script, observedSeconds } of journeys) {
  // Allow 25% above the observed bound, rounded up to the next five seconds.
  const childBudgetMs = Math.ceil(observedSeconds * 1.25 / 5) * 5_000;
  test.describe(() => {
    test.describe.configure({ timeout: childBudgetMs + teardownMs });

    test(`synthetic ${surface} operators complete browser journeys`, async ({ baseURL }) => {
      const child = spawn(process.execPath, [script], {
        cwd: repository, stdio: "inherit", windowsHide: true,
        env: {
          ...process.env,
          WASALX_STORYBOOK_URL: baseURL,
          WASALX_SYNTHETIC_UI_OUTPUT: `output/playwright/inbox/synthetic/${surface}`,
          [syntheticBrowserLaunchTimeoutEnv]: String(Math.min(childBudgetMs, storybookBrowserLaunchTimeoutMs)),
        },
      });
      let deadlineReached = false;
      const timeout = setTimeout(() => {
        deadlineReached = child.kill("SIGKILL");
      }, childBudgetMs);
      try {
        const [code, signal] = await once(child, "exit");
        if (deadlineReached) throw new Error(`Synthetic ${surface} browser gate exceeded ${childBudgetMs / 1_000} s`);
        if (code !== 0 || signal) throw new Error(`Synthetic ${surface} browser gate failed (${signal ?? code})`);
      } finally {
        clearTimeout(timeout);
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          child.kill();
          await once(child, "exit");
        }
      }
    });
  });
}
