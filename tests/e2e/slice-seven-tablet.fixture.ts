import { expect, test, type Page } from "@playwright/test";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { isWithinBusinessHours } from "../../packages/core/src/business-hours";
import { adminFixture } from "../helpers/admin-bridge-fixture.mjs";

const bindingPath = "/api/groups/grp_riyadh/binding";
const historyPath = "/api/group-workspace/groups/grp_riyadh";
const grantsPath = `${historyPath}/grants`;
const settingsPath = "/api/settings";
const tablet = { tag: ["@tablet", "@tablet-only"] };
const writeHeaders = () => ({ "idempotency-key": crypto.randomUUID() });

function waitForWrite(page: Page, path: string, method: string) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === path &&
      response.request().method() === method,
  );
}

export function registerSliceSevenJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));
  const openDrawer = async (page: Page, name: string) => {
    await open(page, "groups");
    await expect(
      page.locator("html"),
      "Group configuration uses the selected language direction",
    ).toHaveAttribute("dir", textDirection(locale));
    await page
      .getByRole("button", {
        name: t("tenant.group.configureNamed", { name }),
        exact: true,
      })
      .click();
    return page.getByRole("dialog", { name, exact: true });
  };
  const saveBinding = (dialog: ReturnType<Page["getByRole"]>, state: string) =>
    dialog.getByRole("button", {
      name: t(
        state === "ACTIVE"
          ? "tenant.group.configuration.footer.saveActivate"
          : "tenant.group.configuration.footer.save",
      ),
      exact: true,
    });

  if (role === "tenant_admin") {
    test(
      "group calendar persists across New York local midnight",
      { tag: "@tablet" },
      async ({ page, request }, testInfo) => {
        const widths: Record<string, number> = {
          desktop: 1440,
          "mobile-390": 390,
          "tablet-820": 820,
        };
        expect(
          page.viewportSize()?.width,
          "Calendar journey uses the project's viewport",
        ).toBe(widths[testInfo.project.name]);
        const initial = await request.get(bindingPath);
        expect(
          initial.status(),
          "Read the binding before editing its calendar",
        ).toBe(200);
        const binding = await initial.json();
        const calendar = {
          id: "33",
          name: "New York midnight support",
          active: true,
          timezone: "America/New_York",
        };
        await page.route("**/api/zammad/routing-catalogs", async (route) => {
          const response = await route.fetch();
          const catalog = await response.json();
          await route.fulfill({
            response,
            json: { ...catalog, calendars: [...catalog.calendars, calendar] },
          });
        });

        await page.clock.setFixedTime(new Date("2026-11-29T04:59:59.999Z"));
        const name = binding.display_name;
        const dialog = await openDrawer(page, name);
        const mode = dialog.getByLabel(
          t("tenant.group.configuration.routing.businessHours"),
          { exact: true },
        );
        const picker = dialog.getByRole("combobox", {
          name: t("tenant.group.configuration.routing.calendar"),
          exact: true,
        });
        await mode.selectOption("ZAMMAD_CALENDAR");
        await picker.fill(calendar.name);
        const option = dialog
          .getByRole("option")
          .filter({ hasText: calendar.name });
        await expect(
          option,
          "Calendar selection shows its own time zone",
        ).toContainText(calendar.timezone);
        await option.click();
        const [response] = await Promise.all([
          waitForWrite(page, bindingPath, "PUT"),
          saveBinding(dialog, binding.binding_state).click(),
        ]);
        expect(
          response.status(),
          "The fixture API accepted the calendar binding",
        ).toBe(200);
        try {
          await expect(
            dialog.getByText(t("tenant.group.configuration.saved"), {
              exact: true,
            }),
            "The drawer confirms the calendar save",
          ).toBeVisible();
          const readback = await request.get(bindingPath);
          expect(readback.status(), "Read the binding after saving").toBe(200);
          const saved = await readback.json();
          expect(
            saved,
            "Persist the selected Zammad calendar on this binding",
          ).toMatchObject({
            id: binding.id,
            business_hours_mode: "ZAMMAD_CALENDAR",
            business_hours_calendar_id: calendar.id,
            binding_state: binding.binding_state,
          });
          const hours = {
            timeZone: calendar.timezone,
            workingHours: { sun: [["00:00", "00:15"]] as const },
            holidays: new Set<string>(),
          };
          const clock = async () =>
            new Date(await page.evaluate(() => Date.now()));
          expect(
            isWithinBusinessHours(hours, await clock()),
            "New York Saturday ends outside the Sunday window",
          ).toBe(false);
          await page.clock.setFixedTime(new Date("2026-11-29T05:00:00.000Z"));
          expect(
            isWithinBusinessHours(hours, await clock()),
            "The Sunday window opens at midnight in New York",
          ).toBe(true);
        } finally {
          const restored = await request.put(bindingPath, {
            headers: writeHeaders(),
            data: {
              ...response.request().postDataJSON(),
              businessHoursMode: binding.business_hours_mode,
              businessHoursCalendarId: binding.business_hours_calendar_id,
              afterHoursZammadGroupId:
                binding.after_hours_zammad_group_id ?? null,
              afterHoursAcknowledgementTemplate:
                binding.after_hours_acknowledgement_template ?? null,
              expectedRevision: (await response.json()).revision ?? 0,
            },
          });
          expect(
            restored.status(),
            "Restore the original calendar in the shared fixture",
          ).toBe(200);
        }
      },
    );

    test(
      "tablet Managed Groups saves a history grant and binding",
      tablet,
      async ({ page, request }) => {
        expect(
          page.viewportSize()?.width,
          "Managed Groups uses the tablet viewport",
        ).toBe(820);
        const initialBinding = await request.get(bindingPath);
        const initialHistory = await request.get(historyPath);
        expect(
          initialBinding.status(),
          "Read the group binding before editing",
        ).toBe(200);
        expect(
          initialHistory.status(),
          "Read existing history grants before adding one",
        ).toBe(200);
        const binding = await initialBinding.json();
        const { grants } = await initialHistory.json();
        const team = "Riyadh Operations";
        const dialog = await openDrawer(page, binding.display_name);
        const history = dialog.getByRole("region", {
          name: t("tenant.group.history.title"),
          exact: true,
        });
        const picker = history.getByRole("combobox", {
          name: t("tenant.group.history.access.team"),
          exact: true,
        });
        await picker.click();
        await expect(
          picker,
          "The localized grant picker is reachable inside the drawer",
        ).toBeFocused();
        await picker.fill(team);
        await history.getByRole("option").filter({ hasText: team }).click();
        const [grantResponse] = await Promise.all([
          waitForWrite(page, grantsPath, "POST"),
          history
            .getByRole("button", {
              name: t("tenant.group.history.access.add"),
              exact: true,
            })
            .click(),
        ]);
        expect(
          grantResponse.status(),
          "The fixture API accepted the team grant",
        ).toBe(200);
        const grant = await grantResponse.json();
        try {
          expect(
            grant,
            "The new grant identifies the selected support team",
          ).toMatchObject({
            id: expect.any(String),
            subject_type: "TEAM",
            subject_external_id: "2",
            duplicate: false,
          });
          const rows = history.locator(".group-history-grants > div");
          await expect(
            rows,
            "The grant drawer displays one additional grant",
          ).toHaveCount(grants.length + 1);
          await expect(
            history.getByRole("button", {
              name: `${t("common.actions.remove")}: ${team}`,
              exact: true,
            }),
            "The grant removal control is reachable in the localized drawer",
          ).toBeVisible();
          const readback = await request.get(historyPath);
          expect(readback.status(), "Read persisted group grants").toBe(200);
          expect(
            (await readback.json()).grants,
            "Exactly one team grant was persisted",
          ).toEqual([
            ...grants,
            { id: grant.id, subject_type: "TEAM", subject_external_id: "2" },
          ]);

          const priority =
            binding.default_priority === "high" ? "normal" : "high";
          await dialog
            .getByLabel(t("tenant.group.configuration.routing.priority"), {
              exact: true,
            })
            .selectOption(priority);
          const [saved] = await Promise.all([
            waitForWrite(page, bindingPath, "PUT"),
            saveBinding(dialog, binding.binding_state).click(),
          ]);
          expect(
            saved.status(),
            "The drawer footer submits the updated binding",
          ).toBe(200);
          try {
            await expect(
              dialog.getByText(t("tenant.group.configuration.saved"), {
                exact: true,
              }),
              "The drawer confirms the binding save",
            ).toBeVisible();
            const current = await request.get(bindingPath);
            expect(
              current.status(),
              "Read the binding after its priority changed",
            ).toBe(200);
            expect(
              await current.json(),
              "Persist the routing priority on the same binding",
            ).toMatchObject({
              id: binding.id,
              default_priority: priority,
              binding_state: binding.binding_state,
            });
          } finally {
            const restored = await request.put(bindingPath, {
              headers: writeHeaders(),
              data: {
                ...saved.request().postDataJSON(),
                defaultPriority: binding.default_priority,
                expectedRevision: (await saved.json()).revision ?? 0,
              },
            });
            expect(
              restored.status(),
              "Restore the original binding priority",
            ).toBe(200);
          }
        } finally {
          if (!grant.duplicate) {
            const removed = await request.delete(`${grantsPath}/${grant.id}`, {
              headers: writeHeaders(),
            });
            expect(
              removed.status(),
              "Remove the synthetic grant from the shared fixture",
            ).toBe(200);
          }
        }
      },
    );
  }

  if (["tenant_admin", "supervisor", "auditor"].includes(role)) {
    test(
      "tablet read-only workspace denies owner actions at the server",
      tablet,
      async ({ page, request }) => {
        expect(
          page.viewportSize()?.width,
          "Read-only settings use the tablet viewport",
        ).toBe(820);
        await open(page, "settings");
        await expect(
          page.getByText(t("tenant.settings.readOnly.title"), { exact: true }),
          "The settings form advertises read-only access",
        ).toBeVisible();
        await expect(
          page.locator("#workspace-name"),
          "The workspace name cannot be edited",
        ).not.toBeEditable();
        await expect(
          page.getByRole("region", { name: t("mailboxes.title"), exact: true }),
          "Mailbox administration is unavailable to non-owners",
        ).toHaveCount(0);
        const initial = await request.get(settingsPath);
        expect(
          initial.status(),
          "The read-only role can read workspace settings",
        ).toBe(200);
        const profile = await initial.json();
        const denied = await request.put(settingsPath, {
          data: {
            expectedVersion: profile.version,
            name: "Denied tablet settings",
          },
        });
        expect(
          denied.status(),
          "The server rejects owner settings writes by a non-owner",
        ).toBe(403);
        expect(
          await denied.json(),
          "The denial comes from the settings write permission",
        ).toEqual({ error: `Role ${role} lacks settings:write` });
        const readback = await request.get(settingsPath);
        expect(readback.status(), "Read settings after the denied write").toBe(
          200,
        );
        expect(
          await readback.json(),
          "The rejected write leaves persisted settings intact",
        ).toEqual(profile);
      },
    );
  }

  if (role === "tenant_owner") {
    test(
      "tablet owner persists workspace and mailbox settings and rejects stale writes",
      tablet,
      async ({ page, request }) => {
        expect(
          page.viewportSize()?.width,
          "The owner edits settings on the tablet viewport",
        ).toBe(820);
        const fixture = adminFixture();
        const mailbox = fixture.mailboxes[0]!;
        await page.route("**/api/inbox", async (route) => {
          const { operation, input } = route.request().postDataJSON();
          if (!(
            operation.startsWith("MAILBOX_") ||
            (operation === "TEAM_LIST" && input.limit === 100)
          )) {
            return route.fallback();
          }
          if (
            operation === "MAILBOX_SAVE" &&
            input.expected_version !== mailbox.version
          ) {
            return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
          }
          return route.fulfill({ json: fixture.execute(operation, input) });
        });

        const initial = await request.get(settingsPath);
        expect(
          initial.status(),
          "Read workspace settings before changing the profile",
        ).toBe(200);
        const profile = await initial.json();
        await open(page, "settings");
        const workspaceName = page.locator("#workspace-name");
        await expect(
          workspaceName,
          "The profile renders its saved workspace name",
        ).toHaveValue(profile.name);
        const updatedName = "Tablet workspace settings";
        await workspaceName.fill(updatedName);
        const [saved] = await Promise.all([
          waitForWrite(page, settingsPath, "PUT"),
          page
            .getByRole("tabpanel")
            .getByRole("button", {
              name: t("tenant.settings.actions.save"),
              exact: true,
            })
            .click(),
        ]);
        expect(
          saved.status(),
          "The owner saves workspace settings at tablet width",
        ).toBe(200);
        const input = saved.request().postDataJSON();
        try {
          await expect(
            page.getByText(t("tenant.settings.notice.saved"), { exact: true }),
            "The settings form confirms the save",
          ).toBeVisible();
          expect(
            input.expectedVersion,
            "The browser submits the version it read",
          ).toBe(profile.version);
          const stale = await request.put(settingsPath, {
            data: { ...input, name: "Stale tablet workspace name" },
          });
          expect(
            stale.status(),
            "The settings API rejects the previous version",
          ).toBe(409);
          const current = await request.get(settingsPath);
          expect(
            current.status(),
            "Read the workspace after the stale write",
          ).toBe(200);
          expect(
            await current.json(),
            "The stale writer cannot replace the saved profile",
          ).toMatchObject({
            name: updatedName,
            version: profile.version + 1,
          });
          await page.reload();
          await expect(
            workspaceName,
            "The new workspace name survives a reload",
          ).toHaveValue(updatedName);
        } finally {
          const restored = await request.put(settingsPath, {
            data: {
              ...input,
              name: profile.name,
              expectedVersion: (await saved.json()).version,
            },
          });
          expect(
            restored.status(),
            "Restore the original fixture workspace name",
          ).toBe(200);
        }

        const region = page.getByRole("region", {
          name: t("mailboxes.title"),
          exact: true,
        });
        const openMailbox = region
          .getByRole("button")
          .filter({ hasText: mailbox.config.email });
        const name = region.getByRole("textbox", {
          name: t("mailboxes.name"),
          exact: true,
        });
        const save = region.getByRole("button", {
          name: t("mailboxes.saveDraft"),
          exact: true,
        });
        const waitForMailbox = (operation: string) =>
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/api/inbox" &&
              response.request().method() === "POST" &&
              response.request().postDataJSON()?.operation === operation,
          );
        await expect(
          region.getByRole("listitem"),
          "The initial mailbox page contains two drafts",
        ).toHaveCount(2);
        await openMailbox.click();
        await expect(
          name,
          "The editor reads the persisted mailbox name",
        ).toHaveValue(mailbox.config.name);

        const originalVersion = mailbox.version;
        const otherName = "Mailbox saved by another operator";
        fixture.execute("MAILBOX_SAVE", {
          operation_id: crypto.randomUUID(),
          mailbox_id: mailbox.id,
          expected_version: originalVersion,
          config: { ...mailbox.config, name: otherName },
          credentials: {},
        });
        const currentVersion = mailbox.version;
        const draftName = "Tablet support mailbox";
        await name.fill(draftName);
        expectFailure(page, "/api/inbox", 409);
        const [conflict] = await Promise.all([
          waitForMailbox("MAILBOX_SAVE"),
          save.click(),
        ]);
        expect(
          conflict.status(),
          "The simulated mailbox API rejects the stale version",
        ).toBe(409);
        expect(
          conflict.request().postDataJSON().input.expected_version,
          "The rejected draft used the original version",
        ).toBe(originalVersion);
        await expect(
          region.getByRole("alert").filter({ hasText: t("mailboxes.unknown") }),
          "The stale mailbox attempt requires receipt reconciliation",
        ).toBeVisible();
        await expect(
          save,
          "A mailbox save is fenced while the receipt is unresolved",
        ).toBeDisabled();
        expect(
          fixture.writes,
          "Only the competing mailbox update applied",
        ).toHaveLength(1);
        expect(
          mailbox.config.name,
          "The stale request did not overwrite the competing draft",
        ).toBe(otherName);
        await region
          .getByRole("button", {
            name: t("mailboxes.cancelMissing"),
            exact: true,
          })
          .click();
        await expect(
          region.getByText(t("mailboxes.cancelled"), { exact: true }),
          "The fixture confirms the missing receipt was cancelled",
        ).toBeVisible();

        page.once("dialog", (confirmation) => void confirmation.accept());
        await openMailbox.click();
        await expect(
          name,
          "Reopening the mailbox shows the competing operator's draft",
        ).toHaveValue(otherName);
        await name.fill(draftName);
        const [accepted, readback] = await Promise.all([
          waitForMailbox("MAILBOX_SAVE"),
          waitForMailbox("MAILBOX_SHOW"),
          save.click(),
        ]);
        expect(
          accepted.status(),
          "The current mailbox version saves successfully",
        ).toBe(200);
        expect(
          accepted.request().postDataJSON().input.expected_version,
          "The reconciled write uses the current version",
        ).toBe(currentVersion);
        expect(
          readback.status(),
          "The browser reads the saved mailbox from the simulated API",
        ).toBe(200);
        expect(
          await readback.json(),
          "Read back the same mailbox with the new name and version",
        ).toMatchObject({
          id: mailbox.id,
          version: String(Number(currentVersion) + 1),
          config: { name: draftName },
        });
        await expect(
          region.getByRole("status").filter({ hasText: t("mailboxes.saved") }),
          "The mailbox editor confirms the accepted save",
        ).toBeVisible();
        expect(
          fixture.writes,
          "Only the competing and reconciled mailbox writes applied",
        ).toHaveLength(2);
        expect(
          fixture.mailboxes,
          "Editing a mailbox creates no extra records",
        ).toHaveLength(3);
      },
    );
  }
}
