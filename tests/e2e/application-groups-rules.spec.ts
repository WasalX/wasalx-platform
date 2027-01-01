import { openSettingsSection } from "./tenant-view-ready";
import { expectAxeClean } from "../helpers/axe";
import { closeAccount, navigateToView, openAccount } from "./shell";
import { verifyRuleModalLabels } from "./design-evidence.fixture";
import { registerRuleFormJourneys } from "./rule-forms.fixture";
import { registerGroupCaptures } from "./group-captures.fixture";
import { registerGroupBulkJourneys } from "./group-bulk.fixture";
import { registerGroupDetailsJourneys } from "./group-details.fixture";
import { registerGroupFormJourneys } from "./group-forms.fixture";
import { registerGroupInviteJourneys } from "./group-invite.fixture";
import { registerGroupNoteJourneys } from "./group-notes.fixture";
import { registerQuickJumpJourneys } from "./quick-jump.fixture";
import { registerUrlStateJourneys } from "./url-state-journeys.fixture";
import { registerSearchPageJourneys } from "./search-page.fixture";
import { registerInboxUrlStateJourneys } from "./inbox-url-state.fixture";
import { registerDialogFocusJourneys } from "./dialog-focus.fixture";
import { registerDetailNotFoundJourneys } from "./detail-not-found.fixture";
import {
  expectNetworkFailure,
  expectPathFailure,
  installApplicationHooks,
  open,
  role,
} from "./application-spec.fixture";
import { expect, test } from "@playwright/test";

installApplicationHooks();
registerRuleFormJourneys("en", role, open, expectPathFailure);

if (role === "tenant_owner") {
  test("rule modal labels every visible field", async ({ page }, testInfo) => {
    await open(page, "rules");
    await verifyRuleModalLabels(page, testInfo, "en");
  });
}

(role === "tenant_owner" ? test : test.skip)(
  "alpha repair union clones one rule draft after an uncertain response",
  async ({ page }, testInfo) => {
    test.skip(!["desktop", "mobile-390"].includes(testInfo.project.name));
    await open(page, "rules");
    await page
      .getByRole("button", { name: "Compare versions", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Compare or restore versions",
    });
    const original = dialog.locator(".rule-version-list > article").first();
    await expect(
      original.getByRole("button", { name: "New draft", exact: true }),
    ).toBeEnabled();
    const before = await dialog.locator(".rule-version-list > article").count();
    const keys: string[] = [];
    const results: Array<{ resultId: string; duplicate: boolean }> = [];
    expectNetworkFailure(page, /\/api\/rule-sets\/[^/]+\/clone$/u);
    await page.route("**/api/rule-sets/*/clone", async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      results.push(await response.json());
      if (keys.length === 1) await route.abort("failed");
      else await route.fulfill({ response });
    });
    await original
      .getByRole("button", { name: "New draft", exact: true })
      .click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await original
      .getByRole("button", { name: "New draft", exact: true })
      .click();
    await expect(dialog.locator(".rule-version-list > article")).toHaveCount(
      before + 1,
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(results[1].resultId).toBe(results[0].resultId);
    expect(results[1].duplicate).toBe(true);
    await expect(
      dialog.getByRole("combobox", { name: "From", exact: true }),
    ).toHaveValue(results[0].resultId);
    await expect(
      dialog
        .locator(".rule-version-list > article")
        .filter({ hasText: "Draft" })
        .getByRole("button", { name: "Publish…", exact: true })
        .last(),
    ).toBeVisible();
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "owner configures a group and validates normalized identifiers",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");

    await open(page, "groups");
    await page
      .getByRole("button", { name: "Settings for Riyadh · Field team" })
      .click();
    const groupDialog = page.getByRole("dialog", {
      name: "Riyadh · Field team",
    });
    await expect(
      groupDialog.getByRole("heading", { name: /Riyadh · Field team/u }),
    ).toBeVisible();
    await groupDialog.getByText("More settings", { exact: true }).click();
    await groupDialog
      .getByRole("combobox", { name: "Status", exact: true })
      .selectOption("DRAFT");
    await groupDialog
      .getByRole("tab", { name: "Hours and replies", exact: true })
      .click();
    await groupDialog.locator("#group-agent-prefix").fill("E2E Support");
    await groupDialog
      .getByRole("button", { name: "Save", exact: true })
      .click();
    await expect(page.locator(".toast")).toContainText("Group saved.");

    await open(page, "rules");
    await page
      .getByLabel("Message", { exact: true })
      .fill("Order ١٢٣٤٥٦٧٨٩٠ and case ABC1234567");
    await page.getByRole("button", { name: "Try it" }).click();
    await expect(page.locator(".test-result")).toContainText("1234567890");
    await expect(page.locator(".test-result")).toContainText("ABC1234567");
    await page
      .getByLabel("Message", { exact: true })
      .fill(
        Array.from({ length: 21 }, (_, index) =>
          String(1_000_000_000 + index),
        ).join(" "),
      );
    await page.getByRole("button", { name: "Try it" }).click();
    await expect(page.locator(".test-result")).toContainText(
      "A person would check this message, because it has more than 20 references.",
    );
    await page
      .getByRole("button", { name: "Ten-digit reference", exact: true })
      .click();
    const editor = page.getByRole("region", {
      name: "Ten-digit reference",
      exact: true,
    });
    await expect(editor.getByLabel("Digits", { exact: true })).toHaveValue(
      "10",
    );
    await editor.getByRole("button", { name: "Case rules" }).click();
    await expect(editor).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Ten-digit reference", exact: true }),
    ).toBeFocused();
  },
);

// Owners and admins hold the same rule permission; the admin shards have room for this journey.
if (role === "tenant_admin") test(
  "admin edits a rule only after trying it, and publishing still asks first",
  async ({ page }, testInfo) => {
    test.skip(!["desktop", "mobile-390"].includes(testInfo.project.name));
    const drafts: Array<{ key: string; body: string }> = [];
    const activations: string[] = [];
    await page.route("**/api/rule-sets/*/clone", async (route) => {
      drafts.push({
        key: route.request().headers()["idempotency-key"]!,
        body: route.request().postData()!,
      });
      if (drafts.length === 1) return route.abort("failed");
      const sets = await page.request.get("/api/rule-sets?limit=200");
      const draft = (
        (await sets.json()) as Array<{ id: string; state: string }>
      ).find((row) => row.state === "DRAFT")!;
      return route.fulfill({ json: { resultId: draft.id } });
    });
    await page.route("**/api/rule-sets/*/activate", (route) => {
      activations.push(route.request().url());
      return route.abort("blockedbyclient");
    });
    expectNetworkFailure(page, /\/api\/rule-sets\/[^/]+\/clone$/u);
    await open(page, "rules");
    await page
      .getByRole("button", { name: "ABC reference", exact: true })
      .click();
    const editor = page.getByRole("region", {
      name: "ABC reference",
      exact: true,
    });
    const publish = editor.getByRole("button", {
      name: "Publish",
      exact: true,
    });
    const tryIt = editor.getByRole("button", { name: "Try it", exact: true });
    const digits = editor.getByLabel("Digits", { exact: true });
    const sample = editor.getByRole("textbox", { name: "Try a message" });
    // Publishing an untried rule asks for a try and sends nothing.
    const expectUntried = async () => {
      await publish.click();
      await expect(sample).toBeFocused();
      await expect(sample).toHaveAccessibleDescription(
        "Try the current rule on a message before you publish.",
      );
      expect(drafts).toEqual([]);
    };
    await digits.fill("5");
    await expectUntried();
    await tryIt.click();
    await expect(editor.getByRole("alert")).toContainText("Nothing was found");
    await expectUntried();
    await sample.fill("Please check ABC12345");
    await tryIt.click();
    await expect(publish).toBeEnabled();
    await digits.fill("6");
    await expectUntried();
    await digits.fill("5");
    await tryIt.click();
    await editor.getByRole("button", { name: "Case rules" }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(digits).toHaveValue("5");

    await publish.click();
    await expect(editor.getByRole("alert")).toBeVisible();
    await publish.click();
    const versions = page.getByRole("dialog", {
      name: "Compare or restore versions",
    });
    await expect(
      versions.getByRole("button", { name: "Publish version", exact: true }),
    ).toBeVisible();
    expect(drafts).toHaveLength(2);
    expect(drafts[1]).toEqual(drafts[0]);
    const { rules } = JSON.parse(drafts[0]!.body) as {
      rules: Array<Record<string, unknown>>;
    };
    expect(rules.map((rule) => rule.priority)).toEqual([1, 2, 3]);
    expect(rules.some((rule) => "id" in rule)).toBe(false);
    expect(rules[1]).toMatchObject({
      pattern: "\\bABC\\d{5}\\b",
      matcherOptions: { prefix: "ABC", digitLength: 5 },
      savedExamples: [{ expectedMatches: ["ABC12345"] }],
    });
    expect(activations).toEqual([]);
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "unknown group member counts remain distinct from known counts in both locales",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    const withCounts = (rows: Array<Record<string, unknown>>) => {
      expect(rows.length).toBeGreaterThanOrEqual(2);
      return rows.slice(0, 2).map((row, index) => ({
        ...row,
        name: "Count provenance",
        members: index === 0 ? null : 7,
      }));
    };
    await page.route("**/api/dashboard", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.data.groups = withCounts(data.data.groups);
      await route.fulfill({ response, json: data });
    });
    const refreshCounts = async () => {
      const refreshed = page.waitForResponse((response) =>
        response.url().endsWith("/api/dashboard"),
      );
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await refreshed;
    };
    await open(page, "groups");
    for (const language of ["en", "ar"] as const) {
      if (language === "ar") {
        await openAccount(page);
        await page.getByRole("button", { name: "العربية" }).click();
        await expect(page.locator("html")).toHaveAttribute("lang", "ar");
        await closeAccount(page);
        await navigateToView(page, "groups");
      }
      await refreshCounts();
      await expect(
        page.getByTitle(
          language === "en"
            ? "Count not available from WhatsApp"
            : "عدد الأعضاء غير متاح من واتساب",
          { exact: true },
        ),
      ).toHaveText(
        language === "en" ? "People not known" : "عدد الأعضاء غير معروف",
      );
      await expect(
        page
          .locator(".group-table td")
          .getByText(language === "en" ? "7 people" : "الأعضاء: ٧", {
            exact: true,
          }),
      ).toBeVisible();
      // Client navigation preserves the refreshed fixture; a full SSR reload would restore its original groups.
      await navigateToView(page, "rules");
      await expect(
        page.locator("select option").filter({
          hasText:
            language === "en"
              ? /Count provenance.*members not known/u
              : /Count provenance.*عدد الأعضاء غير معروف/u,
        }),
      ).toHaveCount(1);
      await expect(
        page.locator("select option").filter({
          hasText:
            language === "en"
              ? /Count provenance.*7 members/u
              : /Count provenance.*٧ عضوًا/u,
        }),
      ).toHaveCount(1);
    }
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "owner enables bounded group history and grants agent access",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");

    await open(page, "groups");
    await page
      .getByRole("button", { name: "Settings for Riyadh · Field team" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Riyadh · Field team" });
    await dialog
      .getByRole("tab", { name: "Access and history", exact: true })
      .click();
    const history = dialog.getByRole("tabpanel", {
      name: "Access and history",
    });
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    await expect(history).toBeVisible();
    await expect(history).toContainText("Earlier messages are never imported.");

    const capture = history.getByRole("checkbox", {
      name: "Keep new messages",
    });
    if (!(await capture.isChecked())) await capture.check();
    const retention = history.locator("#group-history-retention");
    const originalRetention = await retention.inputValue();
    await retention.fill("0");
    await expect(history).toContainText(
      "Days to keep messages must be between 1 and 3,650.",
    );
    await save.click();
    await expect(retention).toBeFocused();
    await expect(history.getByText("History saved.")).toHaveCount(0);
    await retention.fill(originalRetention === "120" ? "121" : "120");
    await save.click();
    await expect(history.getByRole("status")).toContainText("History saved.");

    const grants = history.locator(".group-history-grants");
    if (
      !(await grants
        .getByText("Riyadh Operations", { exact: true })
        .isVisible())
    ) {
      const team = history.getByRole("combobox", { name: "Team", exact: true });
      await team.fill("Riyadh");
      await history.getByRole("option", { name: /Riyadh Operations/u }).click();
      await history.getByRole("button", { name: "Add access" }).click();
    }
    await expect(
      grants.getByText("Riyadh Operations", { exact: true }),
    ).toBeVisible();
    await expect(history).toContainText(
      "People who see the group’s cases do not see its history unless you add them.",
    );
    await expectAxeClean(page);

    await page.keyboard.press("Escape");
    // The old group history link opens Privacy, where the defaults now live.
    const settings = await openSettingsSection(page, "groupHistory");
    await expect(settings).toHaveAccessibleName("Privacy");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const defaults = settings.getByRole("form", { name: "Group history" });
    await expect(
      defaults.getByText(
        "Older messages are not added when history is turned on.",
      ),
    ).toBeVisible();
    await expect(defaults.getByLabel("Keep for (days)")).toHaveValue("90");
    await expectAxeClean(page);
    await openAccount(page);
    await page.getByRole("button", { name: "العربية" }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");
    await closeAccount(page);
    await expect(
      settings.getByRole("heading", { name: "مدة حفظ البيانات" }),
    ).toBeVisible();
    await openAccount(page);
    await page.getByRole("button", { name: "English" }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await closeAccount(page);
    await expect(
      settings.getByRole("heading", { name: "Keep data for" }),
    ).toBeVisible();
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "tablet group grant controls and save footer remain unobstructed",
  { tag: ["@tablet", "@tablet-only"] },
  async ({ page }) => {
    const mutations: string[] = [];
    await page.route("**/api/group-workspace/groups/*", async (route) => {
      if (route.request().method() !== "GET") {
        mutations.push(route.request().method());
        await route.abort("blockedbyclient");
        return;
      }
      const response = await route.fetch();
      const body = await response.json();
      expect(Array.isArray(body.grants)).toBe(true);
      // Deterministic scroll pressure at the existing fixture API boundary.
      // These grants are display fixtures; no grant is created or removed.
      await route.fulfill({
        response,
        json: {
          ...body,
          visibility: "RESTRICTED",
          grants: Array.from({ length: 20 }, (_, i) => ({
            id: `99000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
            subject_type: "TEAM",
            subject_external_id: "1",
          })),
        },
      });
    });
    await open(page, "groups");
    await page
      .getByRole("button", {
        name: "Settings for Riyadh · Field team",
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Riyadh · Field team",
      exact: true,
    });
    await dialog
      .getByRole("tab", { name: "Access and history", exact: true })
      .click();
    const history = dialog.getByRole("tabpanel", {
      name: "Access and history",
      exact: true,
    });
    const picker = history.getByRole("combobox", {
      name: "Team",
      exact: true,
    });
    await expect(picker).toBeEnabled();
    await picker.scrollIntoViewIfNeeded();
    await picker.click({ trial: true });
    await picker.click();
    await expect(picker).toBeFocused();
    const lastGrant = history.locator(".group-history-grants > div").last();
    await expect(history.locator(".group-history-grants > div")).toHaveCount(
      20,
    );
    const remove = lastGrant.getByRole("button", { name: /^Remove: /u });
    await remove.scrollIntoViewIfNeeded();
    await remove.click({ trial: true });
    const footer = dialog.locator(".group-drawer-footer");
    const save = footer.locator('button[type="submit"]');
    await save.scrollIntoViewIfNeeded();
    await expect(save).toBeVisible();
    expect(
      await save.evaluate((element) => {
        const r = element.getBoundingClientRect();
        const x = r.left + r.width / 2,
          y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        return (
          y >= 0 &&
          y < innerHeight &&
          x >= 0 &&
          x < innerWidth &&
          !!hit &&
          (hit === element || element.contains(hit))
        );
      }),
    ).toBe(true);
    await footer
      .getByRole("button", { name: "Close", exact: true })
      .click({ trial: true });
    expect(mutations).toEqual([]);
  },
);

registerGroupBulkJourneys("en", role, open, expectPathFailure);
registerGroupDetailsJourneys("en", role, open, (page, url) =>
  expectPathFailure(page, new URL(url).pathname),
);
registerGroupInviteJourneys("en", role, open);
registerGroupNoteJourneys("en", role, expectPathFailure);
registerGroupCaptures("en", role, open);
registerQuickJumpJourneys("en", role, open);
registerUrlStateJourneys("en", role, open);
registerInboxUrlStateJourneys("en", role, open, expectPathFailure);
registerSearchPageJourneys("en", role, open);
registerDialogFocusJourneys("en", role, open, expectPathFailure);
registerDetailNotFoundJourneys("en", role, open, expectPathFailure);
registerGroupFormJourneys("en", role, open, expectPathFailure);
