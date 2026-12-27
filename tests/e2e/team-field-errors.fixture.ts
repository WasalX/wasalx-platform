import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { adminFixture } from "../helpers/admin-bridge-fixture.mjs";
import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { expectFieldError } from "./field-errors";

// Issue 1516 (WCAG 2.2 SC 3.3.1, 3.3.2): a team without a valid name says so, and the resend check describes its phrase.
// Requests are simulated. The owner's support decisions run on the same component in tests/admin-browser.mjs.
export function registerTeamFieldErrorJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));
  const required = t("common.forms.required");
  const button = (scope: Page | Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });
  const expectNoSidewaysScroll = async (page: Page) =>
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
  const expectAccessible = async (page: Page, selector: string) => {
    const audit = await axeOnReady(page, selector);
    expect(
      (await audit.withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
        .violations,
    ).toEqual([]);
  };

  test(`a support team without a valid name says so before saving (${locale})`, async ({
    page,
  }) => {
    const teams = adminFixture();
    await page.route("**/api/inbox", (route) => {
      const { operation, input } = route.request().postDataJSON() ?? {};
      if (!operation?.startsWith("TEAM_")) return route.fallback();
      return route.fulfill({ json: teams.execute(operation, input) });
    });
    await open(page, "team");
    await page.goto("/app?view=team&tab=teams");
    await expect(page.locator('[data-application-ready="true"]')).toBeVisible();
    await button(page, t("teamsAdmin.createTeam")).click();
    const panel = page.getByRole("region", {
      name: t("teamsAdmin.title"),
      exact: true,
    });
    const name = panel.getByRole("textbox", {
      name: t("teamsAdmin.name"),
      exact: true,
    });
    const save = button(page, t("teamsAdmin.save"));
    const reject = async (submit: Locator, text: string) => {
      await expect(submit).toBeEnabled();
      await submit.click();
      await expect(name).toBeFocused();
      await expectFieldError(
        locale,
        panel,
        name,
        "support-team-name-error",
        text,
      );
    };
    await expect(panel.locator("#support-team-name-label")).toHaveText(
      `${t("teamsAdmin.name")} ${required}`,
    );
    await expect(panel.locator(".field-error")).toHaveCount(0);
    await reject(save, t("teamsAdmin.nameRequired"));
    await expectNoSidewaysScroll(page);
    await expectAccessible(page, "#team-form");
    await name.fill("Support\tteam");
    await reject(save, t("common.forms.controlCharacters"));
    expect(teams.writes).toHaveLength(0);
    await name.fill("  Support  ");
    await expect(name).not.toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveAccessibleDescription("");
    await save.click();
    await expect(name).toHaveValue("Support");
    expect(teams.writes).toHaveLength(1);

    // Editing: nothing to save keeps Save off; a blank name is explained, also when turning the team off.
    await expect(save).toBeDisabled();
    await name.fill("   ");
    await reject(save, t("teamsAdmin.nameRequired"));
    await save.focus();
    await reject(
      panel.getByRole("switch", { name: t("teamsAdmin.active"), exact: true }),
      t("teamsAdmin.nameRequired"),
    );
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(teams.writes).toHaveLength(1);
    await name.fill("Support");
    await expect(panel.locator(".field-error")).toHaveCount(0);
  });

  test(`the resend confirmation describes the phrase it needs (${locale})`, async ({
    page,
  }) => {
    await page.route("**/api/team", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const invitation = {
        ...data.invitations[0],
        state: "PENDING",
        role: "agent",
        delivery_state: "FAILED_TERMINAL",
        delivery_error_code: "INVITATION_DELIVERY_OUTCOME_UNKNOWN",
      };
      await route.fulfill({
        response,
        json: { ...data, invitations: [invitation] },
      });
    });
    await open(page, "team");
    const invitation = (await (await page.request.get("/api/team")).json())
      .invitations[0];
    await page
      .getByRole("row")
      .filter({ hasText: invitation.email })
      .getByRole("button", {
        name: t("tenant.team.actions.manage"),
        exact: true,
      })
      .click();
    await button(page, t("tenant.team.actions.reviewResend")).click();
    const confirmation = page.getByRole("alertdialog");
    const phrase = confirmation.getByRole("textbox", {
      name: t("tenant.team.resendConfirmation.label"),
      exact: true,
    });
    const token = t("tenant.team.resendConfirmation.token");
    await expect(
      confirmation.locator("#invitation-resend-instruction"),
    ).toBeVisible();
    await expect(phrase).toHaveAccessibleDescription(
      `${t("tenant.team.resendConfirmation.type")} ${token}`,
    );
    const resend = button(
      confirmation,
      t("tenant.team.actions.verifiedResend"),
    );
    await phrase.fill(token.toLowerCase());
    await expect(resend).toBeDisabled();
    await phrase.fill(token);
    await expect(resend).toBeEnabled();
    await expectNoSidewaysScroll(page);
  });
}
