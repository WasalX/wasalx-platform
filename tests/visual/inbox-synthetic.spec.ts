// Synthetic UI bridge acceptance only; native/provider evidence is separate.
// The existing Playwright Storybook webServer owns startup and teardown.
import { test } from "@playwright/test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../../", import.meta.url));
// Upper bounds from the last ten hosted merge-queue runs (see DELIVERY.md).
// Playwright rounds runs over a minute to tenths of a minute.
const journeys = [
  { surface: "inbox", script: "tests/inbox-browser.mjs", observedSeconds: 69 },
  { surface: "new-conversation", script: "tests/new-conversation-browser.mjs", observedSeconds: 60 },
  { surface: "groups", script: "tests/group-inbox-browser.mjs", observedSeconds: 75 },
  { surface: "service-access", script: "tests/service-access-browser.mjs", observedSeconds: 81 },
  { surface: "privacy", script: "tests/privacy-target-browser.mjs", observedSeconds: 44 },
  { surface: "conversation-setup", script: "tests/conversation-setup-browser.mjs", observedSeconds: 162 },
];
const teardownMs = 5_000;

async function runJourney(
  script: string,
  args: string[],
  artifactPath: string,
  baseURL: string | undefined,
  childBudgetMs: number,
) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: repository, stdio: "inherit", windowsHide: true,
    env: { ...process.env, WASALX_STORYBOOK_URL: baseURL,
      WASALX_SYNTHETIC_UI_OUTPUT: `output/playwright/inbox/synthetic/${artifactPath}` },
  });
  let deadlineReached = false;
  const timeout = setTimeout(() => {
    deadlineReached = child.kill("SIGKILL");
  }, childBudgetMs);
  try {
    const [code, signal] = await once(child, "exit");
    if (deadlineReached) throw new Error(`Synthetic ${artifactPath} browser gate exceeded ${childBudgetMs / 1_000} s`);
    if (code !== 0 || signal) throw new Error(`Synthetic ${artifactPath} browser gate failed (${signal ?? code})`);
  } finally {
    clearTimeout(timeout);
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
  }
}

for (const { surface, script, observedSeconds } of journeys) {
  test(`synthetic ${surface} operators complete browser journeys`, async ({ baseURL }, testInfo) => {
    // Allow 25% above the observed bound, rounded up to the next five seconds.
    const childBudgetMs = Math.ceil(observedSeconds * 1.25 / 5) * 5_000;
    const testBudgetMs = childBudgetMs + teardownMs;
    if (testBudgetMs > testInfo.timeout) testInfo.setTimeout(testBudgetMs);

    await runJourney(script, [], surface, baseURL, childBudgetMs);
  });
}

for (const locale of ["en", "ar"]) {
  test(`synthetic privacy hold and deletion forms (${locale})`, async ({ baseURL }, testInfo) => {
    await runJourney("tests/privacy-form-browser.mjs", [locale], `privacy-forms/${locale}`, baseURL, testInfo.timeout - teardownMs);
  });
  test(`synthetic connection send-policy form (${locale})`, async ({ baseURL }, testInfo) => {
    await runJourney("tests/connection-send-policy-browser.mjs", [locale], `connection-send-policy/${locale}`, baseURL, testInfo.timeout - teardownMs);
  });
}

for (const phase of ["verification-time", "teams-list-recovery", "teams", "support-decisions", "mailbox-settings", "mailbox-administration"]) {
  for (const locale of ["en", "ar"]) {
    test(`synthetic administration ${phase} (${locale})`, async ({ baseURL }, testInfo) => {
      // Inherit the Storybook suite's 60 s case cap, including child teardown.
      await runJourney("tests/admin-browser.mjs", [phase, locale], `administration/${phase}/${locale}`, baseURL, testInfo.timeout - teardownMs);
    });
  }
}
