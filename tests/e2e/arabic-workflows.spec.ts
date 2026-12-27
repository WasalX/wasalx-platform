import { closeBot, openBot } from "./bot-navigation.fixture";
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
import { registerBotConversationCommandJourneys } from "./bot-conversation-commands.fixture";
import { botEditor } from "./bot-editor.fixture";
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
    await openBot(page, "ar", "Customer care");
    // Tenant-written English keeps its punctuation inside the Arabic step summary.
    await expect(
      page.locator(".bot-flow-detail .bot-steps small").first(),
    ).toContainText("⁨How can we help?⁩");
    await closeBot(page, "ar");
    await page
      .getByRole("button", {
        name: arabicMessages["bot.flows.new"],
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("heading", {
        name: arabicMessages["bot.editor.title"],
        exact: true,
      }),
    ).toBeFocused();
    const bot = botEditor(page);
    const person = bot.card("handoff");
    const place = bot.card("location");
    if (testInfo.project.name === "mobile-390") {
      // Phones list the steps instead of a small canvas, reading from the right.
      await expect(page.locator(".workflow-graph")).toHaveCount(0);
      const [card, tile] = await Promise.all([
        readyBoundingBox(person),
        readyBoundingBox(person.locator("svg").first()),
      ]);
      expect(tile!.x).toBeGreaterThan(card!.x + card!.width / 2);
      expect(card!.x).toBeGreaterThanOrEqual(0);
      expect(card!.x + card!.width).toBeLessThanOrEqual(390);
    } else {
      // Branches run right to left: the first choice is on the right, and so is its output.
      const [first, second, tile] = await Promise.all([
        readyBoundingBox(person),
        readyBoundingBox(place),
        readyBoundingBox(person.locator("svg").first()),
      ]);
      expect(first!.x).toBeGreaterThan(second!.x);
      expect(tile!.x).toBeGreaterThan(first!.x + first!.width / 2);
      const outputs = bot.card("welcome").locator(".react-flow__handle.source");
      const [firstOutput, secondOutput] = await Promise.all([
        readyBoundingBox(outputs.nth(0)),
        readyBoundingBox(outputs.nth(1)),
      ]);
      expect(firstOutput!.x).toBeGreaterThan(secondOutput!.x);
      // Tenant-written branch names resolve their own direction.
      await expect(
        page.locator(".react-flow__edgelabel-renderer bdi").first(),
      ).toBeVisible();
    }
    await bot.openSettings();
    // Hint numbers use the shared Arabic formatter.
    const number = (value: number) => formatNumber(value, "ar");
    await expect(page.locator("#bot-keep-open-minutes-help")).toHaveText(
      arabicMessages["bot.keepOpen.minutesHelp"]!.replace("{min}", number(1))
        .replace("{max}", number(1440))
        .replace("{default}", number(120)),
    );
    await expect(page.locator("#bot-keep-open-minutes-help")).not.toContainText(
      /[0-9]/u,
    );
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
      name: arabicMessages["bot.tabs.conversations"],
    })
    .click();
  await expect(historyButton).toBeFocused();
  await historyButton.click();
  const resume = history.getByRole("button", {
    name: arabicMessages["bot.command.resume"],
  });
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
  await expect(resumeDialog).toBeHidden();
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
registerBotConversationCommandJourneys("ar", role, expectBackendError);
