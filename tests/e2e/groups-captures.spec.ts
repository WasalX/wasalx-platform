import { expect, test, type Locator } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { localeMetadata } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import {
  groupsCaptureTitle,
  groupsCaptureViewports,
  journeyCapturePath,
} from "./journey-captures.mjs";
import { waitForTenantView } from "./tenant-view-ready";
import { captureViewport } from "./viewport-capture";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const t = createTranslator(getMessages(locale));
const captureTime = "2026-10-15T12:00:00.000Z";
const group = { id: "grp_riyadh", name: "Riyadh · Last mile" };
const team = { id: "2", name: "Riyadh Operations" };
const calendar = { id: "2", name: "Riyadh business hours" };
const invitePath = `**/api/groups/${group.id}/invite-link`;

for (const theme of ["light", "dark"] as const) {
  test(`${groupsCaptureTitle} in ${theme}`, async ({ page }, testInfo) => {
    await page.clock.setFixedTime(new Date(captureTime));
    await page.addInitScript(
      (value) => localStorage.setItem("wasalx.theme", value),
      theme,
    );

    // Keep the fixture server read-only and frame a saved calendar and grant.
    await page.route(`**/api/groups/${group.id}/binding`, async (route) => {
      expect(route.request().method()).toBe("GET");
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          business_hours_mode: "ZAMMAD_CALENDAR",
          business_hours_calendar_id: calendar.id,
        },
      });
    });
    await page.route("**/api/zammad/routing-catalogs", async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({
        response,
        json: { ...(await response.json()), fetchedAt: captureTime },
      });
    });
    await page.route(
      `**/api/group-workspace/groups/${group.id}`,
      async (route) => {
        expect(route.request().method()).toBe("GET");
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.fulfill({
          response,
          json: {
            ...(await response.json()),
            visibility: "RESTRICTED",
            grants: [
              {
                id: "capture-team-grant",
                subject_type: "TEAM",
                subject_external_id: team.id,
              },
            ],
          },
        });
      },
    );
    await page.route(`${invitePath}/capability`, (route) =>
      route.fulfill({ json: { supported: true, eligible: true } }),
    );
    await page.route(invitePath, (route) => {
      expect(route.request().method()).toBe("GET");
      return route.fulfill({
        json: {
          inviteLink: "https://example.invalid/fixture/group-invite/first",
        },
      });
    });

    await page.goto("/app?view=groups");
    const main = await waitForTenantView(page, "groups");
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      localeMetadata[locale].direction,
    );
    await expect(page.locator('[data-application-ready="true"]')).toHaveCSS(
      "color-scheme",
      theme,
    );
    await main
      .getByRole("button", {
        name: t("tenant.group.configureNamed", { name: group.name }),
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", { name: group.name, exact: true });
    await expect(dialog).toHaveJSProperty("open", true);
    await expect(
      dialog.getByText(t("tenant.group.configuration.routing.verified"), {
        exact: true,
      }),
    ).toBeVisible();

    const region = (name: string) =>
      dialog.getByRole("region", { name, exact: true });
    const invite = region(t("tenant.group.invite.title"));
    const getInvite = invite.getByRole("button", {
      name: t("tenant.group.invite.get"),
      exact: true,
    });
    await expect(getInvite).toBeEnabled();
    await expect(
      dialog.getByRole("button", {
        name: t("nativeRouting.check"),
        exact: true,
      }),
    ).toBeVisible();

    const capture = async (
      name: string,
      subject: Locator,
      ...details: Locator[]
    ) => {
      // Center the required controls, since the enclosing section can exceed
      // the space between the drawer header and footer on a phone.
      const controls = [subject, ...details];
      const boxes = await Promise.all(
        controls.map(async (control) => {
          const box = await readyBoundingBox(control);
          if (!box) throw new Error(`Missing control bounds for ${name}`);
          return box;
        }),
      );
      const top = Math.min(...boxes.map((box) => box.y));
      const bottom = Math.max(...boxes.map((box) => box.y + box.height));
      await dialog.locator(".group-config-form").evaluate(
        (form, center) => {
          form.scrollTop +=
            center - form.getBoundingClientRect().top - form.clientHeight / 2;
        },
        (top + bottom) / 2,
      );
      for (const control of controls)
        await expect(control, name).toBeInViewport({ ratio: 1 });
      await captureViewport(page, subject, details, {
        path: journeyCapturePath(
          name,
          groupsCaptureViewports[testInfo.project.name],
          theme,
          locale,
        ),
        animations: "disabled",
        caret: "hide",
        scale: "css",
      });
    };

    const context = region(t("tenant.group.configuration.context.title"));
    const groupName = context.locator("#group-wasalx-name");
    await expect(groupName).toBeEditable();
    await expect(groupName).toHaveValue(group.name);
    const destination = context.getByRole("combobox", {
      name: t("tenant.group.configuration.routing.destination"),
      exact: true,
    });
    await expect(destination).toHaveValue(team.name);
    await capture("group-configuration", groupName, destination);

    const routing = region(t("tenant.group.configuration.routing.title"));
    const hours = routing.getByRole("combobox", {
      name: t("tenant.group.configuration.routing.businessHours"),
      exact: true,
    });
    const calendarField = routing.getByRole("combobox", {
      name: t("tenant.group.configuration.routing.calendar"),
      exact: true,
    });
    await expect(hours).toHaveValue("ZAMMAD_CALENDAR");
    await expect(calendarField).toHaveValue(calendar.name);
    const afterHours = routing.getByRole("combobox", {
      name: `${t("tenant.group.configuration.routing.afterHoursDestination")} ${t("tenant.group.routing.optional")}`,
      exact: true,
    });
    const acknowledgement = routing.locator(
      "#group-after-hours-acknowledgement",
    );
    await capture(
      "group-business-hours",
      calendarField,
      hours,
      afterHours,
      acknowledgement,
    );

    const history = region(t("tenant.group.history.title"));
    const picker = history.getByRole("combobox", {
      name: t("tenant.group.history.access.team"),
      exact: true,
    });
    const grant = history.getByRole("button", {
      name: `${t("common.actions.remove")}: ${team.name}`,
      exact: true,
    });
    await expect(picker).toBeEnabled();
    await expect(grant).toBeEnabled();
    await capture(
      "group-history-grants",
      picker,
      history.locator(".group-history-grants > div"),
      grant,
    );

    await getInvite.click();
    const copy = invite.getByRole("button", {
      name: t("tenant.group.invite.copy"),
      exact: true,
    });
    const show = invite.getByRole("button", {
      name: t("tenant.group.invite.show"),
      exact: true,
    });
    const reset = invite.getByRole("button", {
      name: t("tenant.group.invite.reset"),
      exact: true,
    });
    await expect(invite.getByRole("status")).toHaveText(
      t("tenant.group.invite.ready"),
    );
    await expect(copy).toBeEnabled();
    await expect(show).toHaveAttribute("aria-expanded", "false");
    await expect(reset).toBeEnabled();
    await capture(
      "group-invite",
      copy,
      invite.getByRole("status"),
      show,
      reset,
    );
  });
}
