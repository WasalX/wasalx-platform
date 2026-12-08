import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { waitForTenantView } from "./tenant-view-ready";

// Issue 1418 (#1385): Settings MFA targets, reading-direction tab keys and select chevrons.
// Runs in the tenant_admin shard only (#527); the owner-only DELETE confirmation is not reachable here.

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
    const workspace = await waitForTenantView(page, "settings");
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
