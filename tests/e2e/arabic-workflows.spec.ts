import { tenantWorkspace } from "./tenant-view-ready";
import { expect, test } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import {
  expectBackendError,
  installArabicHooks,
  open,
  role,
} from "./arabic-spec.fixture";
import { keepOpenPolicyJourney } from "./keep-open-policy.fixture";
import { registerSliceFourRegressionJourneys } from "./slice-four-regressions.fixture";
import { registerSliceFourTabletJourneys } from "./slice-four-tablet.fixture";
import { registerSliceFourJourneys } from "./slice-four.fixture";
import { ticketEventWorkflowJourney } from "./ticket-event-workflows.fixture";
import { registerWorkflowOutputJourneys } from "./workflow-output.fixture";
installArabicHooks();

// #821. The tenant administrator shard owns this pass; the owner shards stay out of it (#527).
(role === "tenant_admin" ? test : test.skip)(
  "Arabic workflow canvas mirrors its steps and keeps tenant text and digits readable",
  async ({ page }, testInfo) => {
    test.skip(
      testInfo.project.name === "tablet-820",
      "desktop and phone own this pass",
    );
    await open(page, "automation");
    await expect(
      page
        .locator(".bot-version-list")
        .getByRole("button", { name: /Customer care/u, pressed: true }),
    ).toBeVisible();
    // Tenant-written English keeps its punctuation inside the Arabic step summary.
    await expect(
      page.locator(".bot-flow-detail .bot-node-list p").first(),
    ).toContainText("⁨How can we help?⁩");
    await page
      .getByRole("button", {
        name: arabicMessages["bot.flows.new"],
        exact: true,
      })
      .click();
    await expect(
      tenantWorkspace(page).getByRole("heading", {
        name: arabicMessages["bot.editor.title"],
        exact: true,
      }),
    ).toBeFocused();
    const nodes = page.locator(".workflow-graph .react-flow__node");
    await expect(nodes.nth(1)).toBeAttached();
    // Steps flow right to left: inputs on the right, outputs on the left.
    const [first, second] = await Promise.all([
      readyBoundingBox(nodes.nth(0)),
      readyBoundingBox(nodes.nth(1)),
    ]);
    expect(first!.x).toBeGreaterThan(second!.x);
    await expect(
      nodes.nth(1).locator(".react-flow__handle.target"),
    ).toHaveClass(/react-flow__handle-right/u);
    await expect(
      nodes.nth(0).locator(".react-flow__handle.source").first(),
    ).toHaveClass(/react-flow__handle-left/u);
    await expect(
      nodes.nth(0).locator(".workflow-output small").first(),
    ).toHaveAttribute("dir", "auto");
    // Hint numbers use the shared Arabic formatter.
    const number = (value: number) => formatNumber(value, "ar");
    await expect(tenantWorkspace(page).locator("#bot-keep-open-minutes-help")).toHaveText(
      arabicMessages["bot.keepOpen.minutesHelp"]!.replace("{min}", number(1))
        .replace("{max}", number(1440))
        .replace("{default}", number(120)),
    );
    await expect(tenantWorkspace(page).locator("#bot-keep-open-minutes-help")).not.toContainText(
      /[0-9]/u,
    );
    if (testInfo.project.name === "mobile-390") {
      // Phones open at a readable zoom and pan to the rest of the flow.
      await expect
        .poll(() =>
          page
            .locator(".workflow-graph .react-flow__viewport")
            .evaluate(
              (element) =>
                new DOMMatrixReadOnly(getComputedStyle(element).transform).a,
            ),
        )
        .toBeGreaterThanOrEqual(0.75);
    }
  },
);

test("Arabic modal focus, cancellation, and bidi values stay isolated", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop" || role === "auditor",
    "one writable desktop role owns modal semantics",
  );
  await open(page, "automation");
  await page
    .getByRole("tab", { name: arabicMessages["bot.tabs.conversations"] })
    .click();
  const conversation = page.getByRole("article").filter({ hasText: /#10421/u });
  const historyButton = conversation.getByRole("button", {
    name: arabicMessages["bot.conversations.viewExecution"],
  });
  await historyButton.click();
  const history = page.getByRole("dialog", { name: /10421/u });
  await expect(history).toContainText(
    arabicMessages["bot.events.actionSucceeded"],
  );
  await expect(history).toContainText(
    arabicMessages["bot.events.actionFailed"],
  );
  await expect(history).toContainText(
    arabicMessages["bot.events.actionRetryRequested"],
  );
  await expect(history).toContainText(
    arabicMessages["bot.node.title.requestLocation"],
  );
  await history
    .getByRole("button", {
      name: arabicMessages["bot.conversations.closeExecution"],
    })
    .click();
  await expect(historyButton).toBeFocused();
  const resume = page
    .getByRole("button", { name: arabicMessages["bot.command.resume"] })
    .first();
  await resume.click();
  const resumeDialog = page.getByRole("dialog", {
    name: arabicMessages["bot.command.resumeTitle"],
  });
  await expect(
    resumeDialog.getByRole("button", {
      name: arabicMessages["automation.common.cancel"],
    }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(resume).toBeFocused();
  await expect(page.locator("bdi").first()).toBeVisible();
});

(role === "tenant_owner" ? test : test.skip)(
  "ticket event workflows edit publish and bind with pinned versions",
  async ({ page }, testInfo) => {
    test.skip(!["desktop", "mobile-390"].includes(testInfo.project.name));
    await ticketEventWorkflowJourney(page, testInfo, "ar");
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "keep-open bot policy preserves legacy and immutable draft settings",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-390");
    await keepOpenPolicyJourney(page, testInfo, "ar");
  },
);

registerWorkflowOutputJourneys("ar", role, open, expectBackendError);
registerSliceFourJourneys("ar", role, open, expectBackendError);
registerSliceFourRegressionJourneys("ar", role, open);
registerSliceFourTabletJourneys("ar", role, open, expectBackendError);
