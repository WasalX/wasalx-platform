import { expect, test, type Locator } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { openSettingsSection } from "./tenant-view-ready";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";

// Issue 1418 (#1385): Settings MFA targets, merged section links and select chevrons.
// Runs in the tenant_admin shard only (#527); the owner-only DELETE confirmation is not reachable here.

const mfaRoles = [
  "tenant_owner",
  "tenant_admin",
  "supervisor",
  "agent",
  "auditor",
] as const;

export function registerSettingsControlJourneys(locale: Locale, role: string) {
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

  test("Settings MFA targets, merged section links and select chevrons follow the reading direction", async ({
    page,
  }) => {
    const panel = await openSettingsSection(page, "general");
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      rtl ? "rtl" : "ltr",
    );
    await expectSelectChevron(panel.locator("#workspace-theme"));

    // Each MFA role checkbox keeps a 24 px target inside a label that meets the pointer's minimum height.
    await openSettingsSection(page, "security");
    await expectSelectChevron(panel.locator("#two-step"));
    const grid = panel.locator("fieldset.settings-role-grid");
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

    // An older section link opens the section that took it over, without a second menu.
    for (const [link, name] of [
      ["identity", "tenant.settings.sections.security"],
      ["groupHistory", "tenant.settings.sections.privacy"],
    ] as const) {
      await expect(await openSettingsSection(page, link)).toHaveAccessibleName(
        t(name),
      );
      await expect(
        page.locator("#main-content").getByRole("tablist"),
      ).toHaveCount(0);
    }
  });
}
