import { expect, test, type Locator, type Page } from "@playwright/test";
import { formatDuration, formatNumber } from "../../lib/i18n/format.ts";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../../lib/i18n/messages/en/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { adminFixture } from "../helpers/admin-bridge-fixture.mjs";

export function registerTeamFieldErrors(
  locale: "en" | "ar",
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  const t = createTranslator(locale === "ar" ? arabicMessages : englishMessages);
  const button = (scope: Page | Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });

  async function reject(
    submit: Locator,
    field: Locator,
    errorId: string,
    text: string,
    help?: string,
  ) {
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(field).toHaveAttribute(
      "aria-describedby",
      help ? `${errorId} support-decision-help` : errorId,
    );
    const error = field.page().locator(`.field-error#${errorId}`);
    await expect(error).toBeVisible();
    await expect(error).toHaveText(text);
    await expect(error).toHaveCSS("direction", locale === "ar" ? "rtl" : "ltr");
    await expect(field).toHaveAccessibleDescription(help ? `${text} ${help}` : text);
  }

  if (role === "tenant_owner") {
    test("support decisions explain invalid minutes and reasons before sending", async ({ page }) => {
      const response = await page.request.get("/api/support-access");
      expect(response.ok()).toBe(true);
      const [seed] = await response.json();
      let request = { ...seed, state: "PENDING", requested_duration_seconds: 900 };
      const decisions: { action: string; body: unknown }[] = [];
      await page.route("**/api/support-access", (route) => route.fulfill({ json: [request] }));
      await page.route("**/api/support-access/*/*", (route) => {
        const action = new URL(route.request().url()).pathname;
        decisions.push({ action, body: route.request().postDataJSON() });
        request = {
          ...request,
          state: action.endsWith("/approve") ? "APPROVED" : "REVOKED",
          version: request.version + 1,
        };
        return route.fulfill({ json: request });
      });
      await open(page, "support");
      await button(page, t("tenant.support.actions.review")).click();
      const confirmation = page.getByRole("alertdialog");
      const reason = confirmation.getByRole("textbox", {
        name: t("tenant.support.drawer.decisionReason"), exact: true,
      });
      const reasonHelp = t("tenant.support.drawer.reasonBody");
      const tooShort = t("tenant.support.drawer.reasonShort", { min: formatNumber(3, locale) });
      const errorId = "support-decision-error";
      const marker = confirmation.getByText(t("common.forms.required"), { exact: true });
      await button(page, t("tenant.support.actions.denyEllipsis")).click();
      await expect(marker).toBeVisible();
      await expect(reason).toHaveAccessibleDescription(reasonHelp);
      await reason.fill(" ab ");
      const deny = button(confirmation, t("tenant.support.actions.deny"));
      await reject(deny, reason, errorId, tooShort, reasonHelp);
      await reason.fill("one\ntwo");
      await reject(deny, reason, errorId, t("tenant.support.drawer.reasonControl"), reasonHelp);
      await button(confirmation, t("tenant.support.actions.cancel")).click();

      await button(page, t("tenant.support.actions.approveEllipsis")).click();
      const minutes = confirmation.getByRole("spinbutton", {
        name: t("tenant.support.drawer.grantedMinutes"), exact: true,
      });
      const approve = button(confirmation, t("tenant.support.actions.approve"));
      const help = t("tenant.support.drawer.approveBody");
      await expect(marker).toBeVisible();
      await expect(minutes).toHaveAccessibleDescription(help);
      await expect(confirmation.locator(".field-error")).toHaveCount(0);
      const range = t("tenant.support.drawer.minutesRange", {
        min: formatNumber(5, locale), max: formatDuration(900, locale),
      });
      for (const value of ["", "4", "16"]) {
        await minutes.fill(value);
        await reject(approve, minutes, errorId, range, help);
      }
      await minutes.fill("5.01");
      await reject(approve, minutes, errorId, t("tenant.support.drawer.minutesPrecision"), help);
      for (const value of ["5", "15", "5.5"]) {
        await minutes.fill(value);
        await expect(minutes).toHaveAccessibleDescription(help);
        await expect(minutes).not.toHaveAttribute("aria-invalid", "true");
      }
      expect(decisions).toEqual([]);
      await approve.click();
      await button(page, t("tenant.support.actions.revokeEllipsis")).click();
      expect(decisions).toEqual([{
        action: `/api/support-access/${seed.id}/approve`,
        body: { expectedVersion: seed.version, durationSeconds: 330 },
      }]);
      await expect(reason).toHaveAccessibleDescription(reasonHelp);
      await reason.clear();
      const revoke = button(confirmation, t("tenant.support.actions.revoke"));
      await reject(revoke, reason, errorId, tooShort, reasonHelp);
      await reason.fill(" abc ");
      await expect(reason).toHaveAccessibleDescription(reasonHelp);
      await expect(confirmation.locator(".field-error")).toHaveCount(0);
      expect(decisions).toHaveLength(1);
      await revoke.click();
      await expect(confirmation).toHaveCount(0);
      expect(decisions).toHaveLength(2);
      expect(decisions[1]).toEqual({
        action: `/api/support-access/${seed.id}/revoke`,
        body: { expectedVersion: seed.version + 1, reason: "abc" },
      });
    });
  }

  if (role === "tenant_admin") {
    test("support team creation and editing explain a missing name before saving", async ({ page }) => {
      const teams = adminFixture();
      await page.route("**/api/inbox", (route) => {
        const { operation, input } = route.request().postDataJSON() ?? {};
        if (!operation?.startsWith("TEAM_")) return route.fallback();
        return route.fulfill({ json: teams.execute(operation, input) });
      });
      await open(page, "team");
      await page.getByRole("tab", { name: t("tenant.team.tabs.teams") }).click();
      const panel = page.getByRole("region", { name: t("teamsAdmin.title"), exact: true });
      await button(panel, t("teamsAdmin.createTeam")).click();
      const name = panel.getByRole("textbox", { name: t("teamsAdmin.name"), exact: true });
      const save = button(panel, t("teamsAdmin.save"));
      await expect(panel.getByText(t("common.forms.required"), { exact: true })).toBeVisible();
      await expect(panel.locator(".field-error")).toHaveCount(0);
      await reject(save, name, "support-team-name-error", t("teamsAdmin.nameRequired"));
      await name.fill("Support\tteam");
      await reject(save, name, "support-team-name-error", t("common.forms.controlCharacters"));
      expect(teams.writes).toHaveLength(0);
      await name.fill("  Support  ");
      await expect(name).not.toHaveAttribute("aria-invalid", "true");
      await expect(name).toHaveAccessibleDescription("");
      await save.click();
      await expect(name).toHaveValue("Support");
      await expect(panel.getByText(t("teamsAdmin.edit"), { exact: true })).toBeVisible();
      await name.fill("   ");
      await reject(save, name, "support-team-name-error", t("teamsAdmin.nameRequired"));
      expect(teams.writes).toHaveLength(1);
      await name.fill("Support");
      await expect(panel.locator(".field-error")).toHaveCount(0);
    });

    test("resend confirmation describes the required phrase before enabling resend", async ({ page }) => {
      await page.route("**/api/team", async (route) => {
        const response = await route.fetch();
        const data = await response.json();
        const invitation = {
          ...data.invitations[0], state: "PENDING", role: "agent",
          delivery_state: "FAILED_TERMINAL",
          delivery_error_code: "INVITATION_DELIVERY_OUTCOME_UNKNOWN",
        };
        await route.fulfill({ response, json: { ...data, invitations: [invitation] } });
      });
      await open(page, "team");
      await button(page, t("tenant.team.actions.reviewResend")).click();
      const confirmation = page.getByRole("alertdialog");
      const input = confirmation.getByRole("textbox", {
        name: t("tenant.team.resendConfirmation.label"), exact: true,
      });
      const resend = button(confirmation, t("tenant.team.actions.verifiedResend"));
      const token = t("tenant.team.resendConfirmation.token");
      const instruction = `${t("tenant.team.resendConfirmation.type")} ${token}`;
      await expect(confirmation.locator("#invitation-resend-instruction")).toBeVisible();
      await expect(input).toHaveAccessibleDescription(instruction);
      await expect(resend).toBeDisabled();
      await input.fill(token.toLowerCase());
      await expect(resend).toBeDisabled();
      await input.fill(token);
      await expect(resend).toBeEnabled();
    });
  }
}
