import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";

// Issue 1418 (#1385): Settings MFA targets, reading-direction tab keys and select chevrons
// run in the tenant_admin shard (#527). The DELETE confirmation inputs are owner-only, so that
// one case runs as tenant_owner (QA decision on #1418).

const mfaRoles = [
  "tenant_owner",
  "tenant_admin",
  "supervisor",
  "agent",
  "auditor",
] as const;

export function registerSettingsControlJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role === "tenant_owner")
    registerDeletionConfirmationJourney(locale, open);
  if (role !== "tenant_admin") return;
  // Section keys are composed at run time, so the translator takes any message key.
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );
  const rtl = locale === "ar";

  // The chevron and its padding sit at the inline end: the right in English, the left in Arabic.
  async function expectSelectChevron(select: Locator) {
    await expect(select).toBeVisible();
    const style = await select.evaluate((element) => {
      const computed = getComputedStyle(element);
      return {
        appearance: computed.appearance,
        image: computed.backgroundImage,
        position: computed.backgroundPositionX,
        padding: [computed.paddingLeft, computed.paddingRight],
      };
    });
    expect(style.appearance).toBe("none");
    expect(style.image).toContain("url(");
    if (rtl) expect(style.position).toBe("12px");
    else
      expect(style.position).toMatch(
        /^calc\((?:100% - 12px|-12px \+ 100%)\)$/u,
      );
    expect(style.padding).toEqual(rtl ? ["32px", "12px"] : ["12px", "32px"]);
  }

  test("Settings MFA targets, tab arrow keys and select chevrons follow the reading direction", async ({
    page,
  }) => {
    await open(page, "settings");
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      rtl ? "rtl" : "ltr",
    );
    const workspace = page.locator("#main-content");
    const tabs = workspace.getByRole("tablist", {
      name: t("tenant.settings.sections.label"),
      exact: true,
    });
    const tab = (key: string) =>
      tabs.getByRole("tab", {
        name: t(`tenant.settings.sections.${key}`),
        exact: true,
      });

    await expect(tab("general")).toHaveAttribute("aria-selected", "true");
    await expectSelectChevron(workspace.locator("#workspace-theme"));

    // Each MFA role checkbox keeps a 24 px target inside a label that meets the pointer's minimum height.
    await tab("security").click();
    await expect(tab("security")).toHaveAttribute("aria-selected", "true");
    const grid = workspace.locator("fieldset.settings-role-grid");
    const labels = grid.locator("label");
    await expect(labels).toHaveText(
      mfaRoles.map((item) => t(`tenant.role.${item}`)),
    );
    const coarse = await page.evaluate(
      () => matchMedia("(any-pointer: coarse)").matches,
    );
    for (const index of mfaRoles.keys()) {
      const box = (await readyBoundingBox(
        labels.nth(index).locator('input[type="checkbox"]'),
      ))!;
      expect([Math.round(box.width), Math.round(box.height)]).toEqual([24, 24]);
      const label = (await readyBoundingBox(labels.nth(index)))!;
      expect(label.height).toBeGreaterThanOrEqual(coarse ? 44 : 36);
    }

    // Arrow keys move in the reading direction: the next tab is to the left in Arabic.
    await expect(tab("security")).toBeFocused();
    await page.keyboard.press(rtl ? "ArrowLeft" : "ArrowRight");
    await expect(tab("groupHistory")).toHaveAttribute("aria-selected", "true");
    await expect(tab("groupHistory")).toBeFocused();
    await expect
      .poll(() => new URL(page.url()).searchParams.get("tab"))
      .toBe("groupHistory");
    await page.keyboard.press(rtl ? "ArrowRight" : "ArrowLeft");
    await expect(tab("security")).toHaveAttribute("aria-selected", "true");
    await expect(tab("security")).toBeFocused();
    await page.keyboard.press("End");
    await expect(tab("privacy")).toBeFocused();
    await expect(tab("privacy")).toHaveAttribute("aria-selected", "true");

    // The privacy policy select keeps the same inline-end chevron.
    await expectSelectChevron(
      workspace.locator(".privacy-policy-fields select").first(),
    );
  });
}

// #1385 gives both deletion confirmation inputs dir="ltr": the typed phrase reads left to
// right from the left edge on an Arabic page, whatever script is typed into it.
function registerDeletionConfirmationJourney(
  locale: Locale,
  open: (page: Page, view: string) => Promise<void>,
) {
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );
  const rtl = locale === "ar";
  const requestsPath = "/api/privacy/requests";

  async function expectLeftToRight(input: Locator, dialog: Locator) {
    const style = await input.evaluate((element) => {
      const computed = getComputedStyle(element);
      return {
        direction: computed.direction,
        textAlign: computed.textAlign,
        ltr: element.matches(":dir(ltr)"),
      };
    });
    expect(style).toMatchObject({ direction: "ltr", ltr: true });
    // Under left-to-right, start alignment puts the text at the left edge.
    expect(["start", "left"]).toContain(style.textAlign);
    // The surrounding dialog still follows the page direction.
    expect(
      await dialog.evaluate((element) => getComputedStyle(element).direction),
    ).toBe(rtl ? "rtl" : "ltr");
    await expect(input).toHaveAttribute("dir", "ltr");
  }

  // Latin, Arabic and mixed values stay left to right; only the exact phrase enables the action.
  async function expectPhraseGate(
    dialog: Locator,
    phrase: string,
    submit: Locator,
  ) {
    const input = dialog.getByRole("textbox", {
      name: t("tenant.privacy.requestDialog.confirmationAria", { phrase }),
      exact: true,
    });
    await expect(input).toHaveValue("");
    // The exact phrase first proves the action can enable, so each near miss disables it.
    for (const value of [
      phrase,
      phrase.toLowerCase(),
      "حذف البيانات",
      `${phrase} حذف`,
      `${phrase} `,
      phrase.slice(0, -1),
      phrase,
    ]) {
      await input.fill(value);
      await expect(input).toHaveValue(value);
      await expectLeftToRight(input, dialog);
      if (value === phrase) await expect(submit).toBeEnabled();
      else await expect(submit).toBeDisabled();
    }
  }

  // The phrase direction does not depend on width, so one phone run per locale keeps
  // the owner shards inside their time budget (QA decision on #1418, #527).
  test(
    "Privacy deletion confirmation inputs stay left to right in both reading directions",
    { tag: "@mobile-only" },
    async ({ page }) => {
      const writes: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET" && path.startsWith(requestsPath))
          writes.push(`${request.method()} ${path}`);
      });
      type StoredRequest = { id: string; state: string };
      const storedRequests = async () => {
        const response = await page.request.get(requestsPath);
        const stored = (await response.json()) as StoredRequest[];
        return stored.map((row) => `${row.id}:${row.state}`);
      };

      await open(page, "settings");
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        rtl ? "rtl" : "ltr",
      );
      const workspace = page.locator("#main-content");
      await workspace
        .getByRole("tab", {
          name: t("tenant.settings.sections.privacy"),
          exact: true,
        })
        .click();
      const panel = workspace.getByRole("tabpanel", {
        name: t("tenant.settings.sections.privacy"),
      });
      const requests = panel.locator("section").filter({
        has: page.getByRole("heading", {
          name: t("tenant.privacy.requests.title"),
          exact: true,
        }),
      });
      const retry = { name: t("tenant.privacy.action.retry"), exact: true };
      // The synthetic support-case deletion is blocked by a legal hold, so the owner may retry it.
      const blocked = requests
        .getByRole("row")
        .filter({ hasText: t("tenant.privacy.request.delete") })
        .filter({ hasText: t("tenant.privacy.scope.case") })
        .filter({ has: page.getByRole("button", retry) });
      await expect(blocked).toHaveCount(1);
      const rows = await requests.locator("tbody tr").count();
      const before = await storedRequests();

      await requests
        .getByRole("button", {
          name: t("tenant.privacy.action.requestDeletion"),
          exact: true,
        })
        .click();
      const deletion = page.getByRole("dialog", {
        name: t("tenant.privacy.requestDialog.deleteTitle"),
        exact: true,
      });
      const permanentDelete = deletion.getByRole("button", {
        name: t("tenant.privacy.action.permanentDelete"),
        exact: true,
      });
      await deletion.locator("#privacy-request-target").fill("BIDI-1418");
      await expectPhraseGate(deletion, "DELETE", permanentDelete);
      await deletion.getByRole("combobox").selectOption("TENANT");
      await expectPhraseGate(deletion, "DELETE TENANT DATA", permanentDelete);
      await deletion
        .getByRole("button", {
          name: t("tenant.privacy.action.cancel"),
          exact: true,
        })
        .click();
      await deletion
        .getByRole("button", {
          name: t("tenant.dialog.discard.confirm"),
          exact: true,
        })
        .click();
      await expect(deletion).toBeHidden();

      await blocked.getByRole("button", retry).click();
      const retryDialog = page.getByRole("dialog", {
        name: t("tenant.privacy.retry.deleteTitle"),
        exact: true,
      });
      await expectPhraseGate(
        retryDialog,
        "DELETE",
        retryDialog.getByRole("button", {
          name: t("tenant.privacy.action.retryRequest"),
          exact: true,
        }),
      );
      await retryDialog
        .getByRole("button", {
          name: t("tenant.privacy.action.cancel"),
          exact: true,
        })
        .click();
      await expect(retryDialog).toBeHidden();

      // Nothing was submitted: the list, the blocked request and the stored rows are unchanged.
      for (const notice of [
        "tenant.privacy.notice.deleteSubmitted",
        "tenant.privacy.notice.requestRetried",
      ])
        await expect(
          panel.getByText(t(notice), { exact: true }),
        ).toHaveCount(0);
      await expect(requests.locator("tbody tr")).toHaveCount(rows);
      await expect(blocked.getByRole("button", retry)).toBeVisible();
      expect(await storedRequests()).toEqual(before);
      expect(writes).toEqual([]);
    },
  );
}
