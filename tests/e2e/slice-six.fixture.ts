import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { localeMetadata } from "../../lib/i18n/locales";
import { formatNumber } from "../../lib/i18n/format";
import { expectFieldError } from "./field-errors";
import {
  openSettingsSection,
  tenantWorkspace,
  waitForTenantView,
} from "./tenant-view-ready";
import {
  expectFieldEndButton,
  expectValueDirection,
} from "./ui-regression.fixture";
import { getMessages, type MessageKey } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { adminFixture } from "../helpers/admin-bridge-fixture.mjs";
import { mailboxJourneyTitle } from "./journey-captures.mjs";
import { verifyMailboxLifecycle } from "./mailbox-lifecycle.fixture";
import { captureInBothThemes } from "./theme-capture";
import { isWithinBusinessHours } from "../../packages/core/src/business-hours";

const profilePath = "/api/settings";
const defaultsPath = "/api/group-workspace/settings";
const bindingPath = "/api/groups/grp_riyadh/binding";
const historyPath = "/api/group-workspace/groups/grp_riyadh";
const detailsPath = `${historyPath}/details`;

export function registerSliceSixJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));

  if (role !== "tenant_owner") {
    test("workspace writes are denied at the server for read-only roles", async ({
      request,
    }) => {
      const headers = { "idempotency-key": "slice-six-role-boundary" };
      const checks: [string, string][] = [
        [profilePath, "settings:write"],
        [defaultsPath, "settings:write"],
      ];
      if (role !== "tenant_admin") {
        checks.push(
          [bindingPath, "group:write"],
          [historyPath, "group:write"],
          [detailsPath, "group:write"],
        );
        const shown = await request.get(historyPath);
        expect(shown.ok()).toBe(true);
        expect(await shown.json()).not.toHaveProperty("details");
        const revoke = await request.delete(
          `${historyPath}/grants/synthetic-grant`,
          { headers },
        );
        expect(revoke.status()).toBe(403);
        expect(await revoke.json()).toEqual({
          error: `Role ${role} lacks group:write`,
        });
      }
      for (const [path, permission] of checks) {
        const response = await request.put(path, {
          headers,
          data: { expectedVersion: 1 },
        });
        expect(response.status()).toBe(403);
        expect(await response.json()).toEqual({
          error: `Role ${role} lacks ${permission}`,
        });
      }
    });
  }

  if (role === "tenant_owner" || role === "tenant_admin") {
    test("workspace appearance follows member policy without changing editable defaults", async ({
      page,
      request,
    }) => {
      const response = await request.get(profilePath);
      expect(response.ok()).toBe(true);
      const profile = {
        ...(await response.json()),
        accent_color: "#123456",
        default_theme: "LIGHT",
        logo_sha256: null,
        presentation: { accent_color: "#AABBCC", default_theme: "DARK" },
      };
      const writes: Record<string, unknown>[] = [];
      await page.route(`**${profilePath}`, async (route) => {
        if (route.request().method() === "PUT") {
          const input = route.request().postDataJSON();
          writes.push(input);
          profile.name = input.name;
          profile.version++;
        }
        await route.fulfill({ json: profile });
      });
      await open(page, "settings");
      await expect(
        page.locator('[data-application-ready="true"]'),
      ).toHaveAttribute("dir", localeMetadata[locale].direction);
      const panel = tenantWorkspace(page).locator("#settings-panel");
      const avatar = panel
        .getByRole("group", {
          name: t("tenant.settings.general.logo"),
          exact: true,
        })
        .locator(".workspace-avatar");
      await expect(avatar).toBeVisible();
      await expect(avatar).toHaveCSS("background-color", "rgb(170, 187, 204)");
      const accent = panel.locator("#workspace-accent");
      const theme = panel.getByLabel(t("tenant.settings.general.theme"), {
        exact: true,
      });
      if (role === "tenant_admin") {
        await expect(accent).toHaveText(profile.presentation.accent_color);
        await expect(theme).toBeDisabled();
        await expect(theme).toHaveValue(profile.presentation.default_theme);
        expect(writes).toEqual([]);
        return;
      }
      await expect(accent).toHaveValue("#123456");
      await expect(theme).toHaveValue(profile.default_theme);
      const name = panel.getByRole("textbox", {
        name: t("tenant.settings.general.name"),
        exact: true,
      });
      await name.fill("Updated workspace");
      await page.locator('button[form="settings-form"]').click();
      await expect(
        page.getByText(t("tenant.settings.notice.saved"), { exact: true }),
      ).toBeVisible();
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        name: "Updated workspace",
        accentColor: "#123456",
        defaultTheme: "LIGHT",
      });
      expect(writes[0]).not.toHaveProperty("presentation");
      await expect(avatar).toHaveCSS("background-color", "rgb(170, 187, 204)");
    });
  }

  if (role === "tenant_admin") {
    test.describe("Group business hours", () => {
      const saveCalendar = async ({
        page,
        request,
      }: {
        page: Page;
        request: APIRequestContext;
      }) => {
        const initial = await request.get(bindingPath);
        expect(initial.ok()).toBeTruthy();
        const binding = await initial.json();
        const calendar = {
          id: "33",
          name: "New York midnight support",
          active: true,
          timezone: "America/New_York",
        };
        await page.route("**/api/zammad/routing-catalogs", async (route) => {
          const upstream = await route.fetch();
          const catalog = await upstream.json();
          await route.fulfill({
            response: upstream,
            json: { ...catalog, calendars: [...catalog.calendars, calendar] },
          });
        });

        const beforeMidnight = new Date("2026-11-29T04:59:59.999Z");
        await page.clock.setFixedTime(beforeMidnight);
        await open(page, "groups");
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.locator("html")).toHaveAttribute(
          "dir",
          localeMetadata[locale].direction,
        );
        const workspace = await waitForTenantView(page, "groups");
        const groupName = binding.display_name || binding.provider_display_name;
        await workspace
          .getByRole("button", {
            name: t("tenant.group.configureNamed", { name: groupName }),
            exact: true,
          })
          .click();
        const dialog = page.getByRole("dialog", {
          name: groupName,
          exact: true,
        });
        await dialog
          .getByRole("tab", { name: t("groupSetup.tab.hours"), exact: true })
          .click();
        await dialog
          .locator("#group-business-hours")
          .selectOption("ZAMMAD_CALENDAR");
        await dialog
          .locator("#group-business-hours-calendar")
          .fill(calendar.name);
        const option = dialog
          .getByRole("option")
          .filter({ hasText: calendar.name });
        await expect(option).toContainText(calendar.timezone);
        await option.click();
        // "Save and turn on" is offered only when saving turns the group on.
        const save = dialog.getByRole("button", {
          name: t("tenant.group.configuration.footer.save"),
          exact: true,
        });
        await expect(save).toBeEnabled();
        const [response] = await Promise.all([
          page.waitForResponse(
            (result) =>
              new URL(result.url()).pathname === bindingPath &&
              result.request().method() === "PUT",
          ),
          save.click(),
        ]);
        expect(response.ok()).toBeTruthy();
        try {
          const readback = await request.get(bindingPath);
          expect(readback.ok()).toBeTruthy();
          const policy = await readback.json();
          expect(policy).toMatchObject({
            business_hours_mode: "ZAMMAD_CALENDAR",
            business_hours_calendar_id: calendar.id,
          });
          const hours = {
            timeZone: calendar.timezone,
            workingHours: { sun: [["00:00", "00:15"]] as const },
            holidays: new Set<string>(),
          };
          const currentInstant = async () =>
            new Date(await page.evaluate(() => Date.now()));
          expect(isWithinBusinessHours(hours, await currentInstant())).toBe(
            false,
          );
          await page.clock.setFixedTime(new Date("2026-11-29T05:00:00.000Z"));
          expect(isWithinBusinessHours(hours, await currentInstant())).toBe(
            true,
          );
        } finally {
          const restore = await request.put(bindingPath, {
            headers: { "idempotency-key": crypto.randomUUID() },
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
          expect(restore.ok()).toBeTruthy();
        }
      };
      test(
        "saved New York calendar opens at local Sunday midnight @desktop-only",
        saveCalendar,
      );
      test(
        "touch calendar",
        { tag: "@tablet" },
        async ({ page, request }, testInfo) => {
          test.skip(testInfo.project.name === "desktop");
          await saveCalendar({ page, request });
        },
      );
    });

    test(
      "Managed Groups grant drawer adds and removes history access",
      { tag: ["@tablet", "@tablet-only"] },
      async ({ page, request }) => {
        const grantsPath = `${historyPath}/grants`;
        const headers = () => ({ "idempotency-key": crypto.randomUUID() });
        const readHistory = async () => {
          const response = await request.get(historyPath);
          expect(response.ok()).toBeTruthy();
          return response.json();
        };
        const initial = await readHistory();
        const initialBinding = await request.get(bindingPath);
        expect(initialBinding.ok()).toBeTruthy();
        const binding = await initialBinding.json();
        const groupName = binding.display_name || binding.provider_display_name;
        const teamName = "Riyadh Operations";
        const team = { subject_type: "TEAM", subject_external_id: "2" };
        expect(initial.grants).not.toContainEqual(
          expect.objectContaining(team),
        );
        const pressure = Array.from({ length: 20 }, (_, index) => ({
          id: `synthetic-grant-${index}`,
          subject_type: "TEAM",
          subject_external_id: "1",
        }));
        // Exercise the scroll container with display-only grants while writes and
        // readback pass through the fixture API.
        await page.route(`**${historyPath}`, async (route) => {
          if (route.request().method() !== "GET") return route.fallback();
          const response = await route.fetch();
          const history = await response.json();
          await route.fulfill({
            response,
            json: {
              ...history,
              visibility: "RESTRICTED",
              grants: [...pressure, ...history.grants],
            },
          });
        });

        await open(page, "groups");
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.locator("html")).toHaveAttribute(
          "dir",
          localeMetadata[locale].direction,
        );
        const workspace = await waitForTenantView(page, "groups");
        await workspace
          .getByRole("button", {
            name: t("tenant.group.configureNamed", { name: groupName }),
            exact: true,
          })
          .click();
        const dialog = page.getByRole("dialog", {
          name: groupName,
          exact: true,
        });
        await dialog
          .getByRole("tab", { name: t("groupSetup.tab.access"), exact: true })
          .click();
        const history = dialog.getByRole("tabpanel", {
          name: t("groupSetup.tab.access"),
          exact: true,
        });
        const picker = history.getByRole("combobox", {
          name: t("tenant.group.history.access.team"),
          exact: true,
        });
        const grants = history.locator(".group-history-grants > div");
        const remove = history.getByRole("button", {
          name: `${t("common.actions.remove")}: ${teamName}`,
          exact: true,
        });
        const footer = dialog.locator(".group-drawer-footer");
        const save = footer.locator('button[type="submit"]');

        try {
          await expect(grants).toHaveCount(
            pressure.length + initial.grants.length,
          );
          await picker.click();
          await expect(picker).toBeFocused();
          await picker.fill(teamName);
          await history
            .getByRole("option", { name: new RegExp(teamName, "u") })
            .click();
          const [added] = await Promise.all([
            page.waitForResponse(
              (result) =>
                new URL(result.url()).pathname === grantsPath &&
                result.request().method() === "POST",
            ),
            history
              .getByRole("button", {
                name: t("tenant.group.history.access.add"),
                exact: true,
              })
              .click(),
          ]);
          expect(added.ok()).toBeTruthy();
          expect(added.request().postDataJSON()).toEqual({
            subjectType: team.subject_type,
            subjectExternalId: team.subject_external_id,
          });
          await expect(
            history.getByText(t("tenant.group.history.access.granted"), {
              exact: true,
            }),
          ).toBeVisible();
          const stored = (await readHistory()).grants;
          expect(stored).toEqual([
            ...initial.grants,
            { id: expect.any(String), ...team },
          ]);
          const grant = stored.at(-1);
          await expect(grants).toHaveCount(
            pressure.length + initial.grants.length + 1,
          );
          await remove.click({ trial: true });
          const [revoked] = await Promise.all([
            page.waitForResponse(
              (result) =>
                new URL(result.url()).pathname ===
                  `${grantsPath}/${grant.id}` &&
                result.request().method() === "DELETE",
            ),
            remove.click(),
          ]);
          expect(revoked.ok()).toBeTruthy();
          await expect(grants).toHaveCount(
            pressure.length + initial.grants.length,
          );
          await expect(remove).toHaveCount(0);
          expect((await readHistory()).grants).toEqual(initial.grants);
          await dialog
            .getByRole("tab", { name: t("groupSetup.tab.cases"), exact: true })
            .click();
          await dialog.getByText(t("groupSetup.more"), { exact: true }).click();
          await dialog
            .locator("#group-wasalx-name")
            .fill("Synthetic tablet draft");
          await save.click({ trial: true });
          await footer
            .getByRole("button", {
              name: t("common.actions.close"),
              exact: true,
            })
            .click({ trial: true });
        } finally {
          const { grants: currentGrants } = await readHistory();
          const remaining = currentGrants.find(
            (grant: { subject_type: string; subject_external_id: string }) =>
              grant.subject_type === team.subject_type &&
              grant.subject_external_id === team.subject_external_id,
          );
          if (remaining) {
            const cleanup = await request.delete(
              `${grantsPath}/${remaining.id}`,
              { headers: headers() },
            );
            expect(cleanup.ok()).toBeTruthy();
          }
        }
      },
    );

    test("auth errors keep the correct sign-in links and a failed language change can be retried", async ({
      page,
      request,
      baseURL,
    }) => {
      const response = await request.post("/api/locale", {
        headers: { origin: new URL(baseURL!).origin },
        data: { locale: "fr" },
      });
      expect(response.status()).toBe(400);
      expect(await response.json()).toEqual({ code: "LOCALE_INVALID" });
      expect(response.headers()["set-cookie"]).toBeUndefined();

      const tenantErrors = [
        ["invalid_state", "auth.error.invalidState", false],
        ["authentication_failed", "auth.error.default", false],
        ["identity", "auth.error.identity", true],
        ["membership", "auth.error.membership", true],
        ["unavailable", "auth.error.unavailable", false],
        ["unknown", "auth.error.default", false],
      ] as const satisfies ReadonlyArray<
        readonly [string, MessageKey, boolean]
      >;
      for (const [reason, detail, promptLogin] of tenantErrors) {
        await page.goto(`/auth/error?reason=${reason}`);
        const main = page.getByRole("main");
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(
          main.getByRole("heading", { name: t("auth.error.title") }),
        ).toBeVisible();
        await expect(main.getByText(t(detail), { exact: true })).toBeVisible();
        await expect(
          main.getByRole("link", { name: t("auth.error.action") }),
        ).toHaveAttribute(
          "href",
          `/auth/login?${promptLogin ? "prompt=login&" : ""}return_to=/app`,
        );
      }

      await page.goto("/auth/error?reason=invalid_state");
      expectFailure(page, "/api/locale", 503);
      await page.route(
        "**/api/locale",
        (route) => route.fulfill({ status: 503, json: {} }),
        { times: 1 },
      );
      const nextLocale = locale === "en" ? "ar" : "en";
      const switchTo = page.getByRole("button", {
        name: localeMetadata[nextLocale].label,
        exact: true,
      });
      await switchTo.click();
      await expect(
        page.getByRole("alert").filter({ hasText: t("common.errors.generic") }),
      ).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(switchTo).toHaveAttribute("aria-pressed", "false");
      const retry = page.waitForResponse(
        (result) =>
          new URL(result.url()).pathname === "/api/locale" &&
          result.request().method() === "POST",
      );
      await switchTo.click();
      const accepted = await retry;
      expect(accepted.status()).toBe(204);
      expect(accepted.request().postDataJSON()).toEqual({ locale: nextLocale });
      await expect(page.locator("html")).toHaveAttribute("lang", nextLocale);
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        localeMetadata[nextLocale].direction,
      );
      await expect(page).toHaveURL(/\/auth\/error\?reason=invalid_state$/u);
    });

    test("Managed Groups distinguishes an empty workspace from zero matches and filters by connection", async ({
      page,
      request,
    }) => {
      await open(page, "groups");
      const response = await request.get("/api/groups?limit=200");
      expect(response.ok()).toBeTruthy();
      const groups = (await response.json()) as {
        id: string;
        name: string;
        connection_id: string;
      }[];
      expect(groups.length).toBeGreaterThan(1);
      const first = (await (
        await request.get("/api/groups?limit=1")
      ).json()) as typeof groups;
      expect(first).toEqual(groups.slice(0, 1));
      const next = await request.get(
        `/api/groups?limit=1&after=${encodeURIComponent(groups[0]!.id)}`,
      );
      expect(next.ok()).toBeTruthy();
      expect(await next.json()).toEqual(groups.slice(1, 2));
      const end = await request.get(
        `/api/groups?limit=200&after=${encodeURIComponent(groups.at(-1)!.id)}`,
      );
      expect(end.ok()).toBeTruthy();
      expect(await end.json()).toEqual([]);

      const target = groups.at(-1)!;
      const list = page.getByRole("table").filter({
        has: page.getByRole("columnheader", {
          name: t("tenant.group.columns.group"),
          exact: true,
        }),
      });
      await expect(
        list.getByText(groups[0]!.name, { exact: true }),
      ).toBeVisible();
      const connectionFilter = page.getByRole("combobox", {
        name: t("tenant.group.filterByConnection"),
        exact: true,
      });
      // Reproduce the staged SSR copy that can outlive the live Groups view.
      await connectionFilter.evaluate((select) => {
        const staged = document.createElement("div");
        staged.hidden = true;
        staged.appendChild(select.closest("label")!.cloneNode(true));
        document.body.appendChild(staged);
      });
      const filtered = page.waitForResponse(
        (result) =>
          new URL(result.url()).pathname === "/api/groups" &&
          new URL(result.url()).searchParams.get("connection") ===
            target.connection_id,
      );
      await connectionFilter.selectOption(target.connection_id);
      expect(await (await filtered).json()).toEqual(
        groups.filter((group) => group.connection_id === target.connection_id),
      );
      await expect(list.getByText(target.name, { exact: true })).toBeVisible();
      await expect(
        list.getByText(groups[0]!.name, { exact: true }),
      ).toHaveCount(0);

      const search = page.getByRole("textbox", {
        name: t("tenant.group.search"),
      });
      await search.fill("no-such-qa-group");
      await expect(
        list.getByText(t("tenant.group.empty.noMatchTitle")),
      ).toBeVisible();
      await search.clear();
      await connectionFilter.selectOption("all");
      await expect(
        list.getByText(groups[0]!.name, { exact: true }),
      ).toBeVisible();
      await page.route("**/api/dashboard", async (route) => {
        const upstream = await route.fetch();
        const body = await upstream.json();
        body.data.groups = [];
        await route.fulfill({ response: upstream, json: body });
      });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(
        list.getByText(t("tenant.group.empty.noneTitle")),
      ).toBeVisible();
      await expect(
        list.getByText(t("tenant.group.empty.noMatchTitle")),
      ).toHaveCount(0);
    });

    test("group history refreshes a stale version and rotates the write key before saving", async ({
      page,
      request,
    }) => {
      const initial = await request.get(historyPath);
      expect(initial.ok()).toBeTruthy();
      const history = await initial.json();
      const writes: {
        version: number;
        days: number;
        key: string | undefined;
      }[] = [];
      await page.route(`**${historyPath}`, async (route) => {
        if (route.request().method() === "GET") {
          return route.fulfill({
            json: { ...history, version: history.version + writes.length },
          });
        }
        const input = route.request().postDataJSON();
        writes.push({
          version: input.expectedVersion,
          days: input.retentionDays,
          key: route.request().headers()["idempotency-key"],
        });
        if (writes.length === 1)
          return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
        return route.fulfill({
          json: {
            ...history,
            version: history.version + 2,
            retention_days: input.retentionDays,
          },
        });
      });
      await open(page, "groups");
      const group = await (await request.get(bindingPath)).json();
      const name = group.display_name || group.provider_display_name;
      await page
        .getByRole("button", {
          name: t("tenant.group.configureNamed", { name }),
          exact: true,
        })
        .click();
      const dialog = page.getByRole("dialog");
      await dialog
        .getByRole("tab", { name: t("groupSetup.tab.access"), exact: true })
        .click();
      const retention = dialog.locator("#group-history-retention");
      const days = history.retention_days === 41 ? 42 : 41;
      await retention.fill(String(days));
      expectFailure(page, historyPath, 409);
      await dialog
        .getByRole("button", {
          name: t("tenant.group.configuration.footer.save"),
          exact: true,
        })
        .click();
      await expect(
        dialog.getByText(t("tenant.group.history.saved"), { exact: true }),
      ).toBeVisible();
      await expect(retention).toHaveValue(String(days));
      expect(writes).toEqual([
        { version: history.version, days, key: expect.any(String) },
        { version: history.version + 1, days, key: expect.any(String) },
      ]);
      expect(writes[1]!.key).not.toBe(writes[0]!.key);
    });

    test("group binding retries after reopening on a stale revision, and history access can be revoked and regranted", async ({
      page,
      request,
    }, testInfo) => {
      const initial = await request.get(bindingPath);
      expect(initial.ok()).toBeTruthy();
      const binding = await initial.json();
      const revisions: number[] = [];
      const keys: string[] = [];
      const calendar = {
        id: "33",
        name: "New York hours",
        active: true,
        timezone: "America/New_York",
      };
      const afterHoursGroup = {
        id: "34",
        name: "Night desk",
        active: true,
        serviceIdentityCanCreate: true,
      };
      // #1514: synthetic names whose direction differs from the page's in one locale or the other.
      const directionGroups = [
        {
          id: "35",
          name: "+966 11 000",
          active: true,
          serviceIdentityCanCreate: true,
        },
        {
          id: "36",
          name: "مكتب الليل",
          active: true,
          serviceIdentityCanCreate: true,
        },
      ];
      const calendarWrites: unknown[] = [];
      await page.route("**/api/zammad/routing-catalogs", async (route) => {
        const upstream = await route.fetch();
        const catalog = await upstream.json();
        await route.fulfill({
          response: upstream,
          json: {
            ...catalog,
            groups: [...catalog.groups, afterHoursGroup, ...directionGroups],
            calendars: [...catalog.calendars, calendar],
          },
        });
      });
      await page.route(`**${bindingPath}`, async (route) => {
        const revision = Number(binding.binding_revision ?? 0);
        if (route.request().method() === "GET") {
          return route.fulfill({
            json: { ...binding, binding_revision: revision + revisions.length },
          });
        }
        const input = route.request().postDataJSON();
        revisions.push(input.expectedRevision);
        keys.push(route.request().headers()["idempotency-key"] ?? "");
        calendarWrites.push([
          input.businessHoursMode,
          input.businessHoursCalendarId,
          input.afterHoursZammadGroupId,
          input.afterHoursAcknowledgementTemplate,
        ]);
        if (revisions.length === 1)
          return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
        return route.fulfill({
          json: { revision: revision + revisions.length },
        });
      });
      const grantsPath = `${historyPath}/grants`;
      const team = { subjectType: "TEAM", subjectExternalId: "2" };
      const headers = (operation: string) => ({
        "idempotency-key": `slice-six-${operation}-${locale}-${crypto.randomUUID()}`,
      });
      const seed = await request.post(grantsPath, {
        headers: headers("grant"),
        data: team,
      });
      expect(seed.ok()).toBeTruthy();
      const grant = await seed.json();
      expect(grant).toMatchObject({
        duplicate: false,
        subject_external_id: team.subjectExternalId,
      });
      try {
        await open(page, "groups");
        const groupName = binding.display_name || binding.provider_display_name;
        const configure = page.getByRole("button", {
          name: t("tenant.group.configureNamed", { name: groupName }),
          exact: true,
        });
        const dialog = page.getByRole("dialog");
        const name = dialog.locator("#group-wasalx-name");
        const state = dialog.locator("#group-state");
        const save = dialog.getByRole("button", {
          name: t("tenant.group.configuration.footer.save"),
          exact: true,
        });
        const businessHours = dialog.locator("#group-business-hours");
        const afterHoursDestination = dialog.locator(
          "#group-after-hours-zammad",
        );
        const afterHoursAcknowledgement = dialog.locator(
          "#group-after-hours-acknowledgement",
        );
        const edit = async () => {
          await configure.click();
          await dialog.getByText(t("groupSetup.more"), { exact: true }).click();
          await state.selectOption("DRAFT");
          await name.fill("Slice Six Group Binding");
          await dialog
            .getByRole("tab", { name: t("groupSetup.tab.hours"), exact: true })
            .click();
          await businessHours.selectOption("ALWAYS");
          await expect(afterHoursDestination).toHaveCount(0);
          await expect(afterHoursAcknowledgement).toHaveCount(0);
          await businessHours.selectOption("ZAMMAD_CALENDAR");
          await dialog
            .locator("#group-business-hours-calendar")
            .fill(calendar.name);
          const option = dialog.getByRole("option", {
            name: /New York hours/u,
          });
          await expect(
            option.getByText(calendar.timezone, { exact: true }),
          ).toBeVisible();
          await option.click();
          await expect(afterHoursAcknowledgement).toHaveAttribute(
            "aria-describedby",
            "group-after-hours-help",
          );
          await expect(dialog.locator("#group-after-hours-help")).toHaveText(
            t("tenant.group.configuration.routing.afterHoursHelp"),
          );
          await afterHoursDestination.fill(afterHoursGroup.name);
          await dialog.getByRole("option", { name: /Night desk/u }).click();
          await afterHoursAcknowledgement.fill("We are closed now.");
        };
        await edit();
        expectFailure(page, bindingPath, 409);
        await save.click();
        await expect(
          dialog.getByText(t("common.errors.conflict"), { exact: true }),
        ).toBeVisible();
        await expect(
          dialog.getByText(t("tenant.group.configuration.saved"), {
            exact: true,
          }),
        ).toHaveCount(0);
        await expect(name).toHaveValue("Slice Six Group Binding");
        await dialog
          .getByRole("button", {
            name: t("shell.place.channels"),
            exact: true,
          })
          .click();
        await page
          .getByRole("button", {
            name: t("tenant.group.configuration.discard.confirm"),
            exact: true,
          })
          .click();
        await expect(dialog).toHaveCount(0);
        await edit();
        await save.click();
        await expect(
          dialog.getByText(t("tenant.group.configuration.saved"), {
            exact: true,
          }),
        ).toBeVisible();
        const revision = Number(binding.binding_revision ?? 0);
        expect(revisions).toEqual([revision, revision + 1]);
        expect(keys[0]).toBeTruthy();
        expect(keys[1]).toBeTruthy();
        expect(keys[1]).not.toBe(keys[0]);
        expect(calendarWrites).toEqual([
          [
            "ZAMMAD_CALENDAR",
            calendar.id,
            afterHoursGroup.id,
            "We are closed now.",
          ],
          [
            "ZAMMAD_CALENDAR",
            calendar.id,
            afterHoursGroup.id,
            "We are closed now.",
          ],
        ]);

        const clearAfterHours = dialog.getByRole("button", {
          name: t("tenant.group.routing.clear", {
            field: t(
              "tenant.group.configuration.routing.afterHoursDestination",
            ),
          }),
          exact: true,
        });
        if (testInfo.project.name === "mobile-390") {
          // #1514: on a touch phone the 44 px clear target stays inside the field and off its text and caret for a Latin,
          // a digit-only and an Arabic-script value, and while the focused field is empty, on English and Arabic pages.
          const expectClearTarget = async () => {
            await clearAfterHours.scrollIntoViewIfNeeded();
            await expectFieldEndButton(afterHoursDestination, clearAfterHours);
            await expectValueDirection(afterHoursDestination);
          };
          await expect(afterHoursDestination).toHaveValue(afterHoursGroup.name);
          await expectClearTarget();
          for (const group of directionGroups) {
            await afterHoursDestination.fill(group.name);
            await dialog
              .getByRole("option")
              .filter({ hasText: group.name })
              .click();
            await expect(afterHoursDestination).toHaveValue(group.name);
            await expectClearTarget();
          }
          // Choosing an option leaves the field focused, so empty it the way a person clearing the text would.
          await afterHoursDestination.fill("");
          await expect(afterHoursDestination).toBeFocused();
          await expect(afterHoursDestination).toHaveValue("");
          await expectClearTarget();
          await afterHoursAcknowledgement.focus();
          await expect(afterHoursDestination).toHaveValue(
            directionGroups.at(-1)!.name,
          );
        }
        await clearAfterHours.click();
        await afterHoursAcknowledgement.fill("");
        await save.click();
        await expect(
          dialog.getByText(t("tenant.group.configuration.saved"), {
            exact: true,
          }),
        ).toBeVisible();
        expect(calendarWrites[2]).toEqual([
          "ZAMMAD_CALENDAR",
          calendar.id,
          null,
          null,
        ]);

        await dialog
          .getByRole("tab", { name: t("groupSetup.tab.access"), exact: true })
          .click();
        const teamName = "Riyadh Operations";
        const remove = dialog.getByRole("button", {
          name: `${t("common.actions.remove")}: ${teamName}`,
          exact: true,
        });
        const deleted = page.waitForResponse(
          (result) =>
            new URL(result.url()).pathname === `${grantsPath}/${grant.id}` &&
            result.request().method() === "DELETE",
        );
        await remove.click();
        expect((await deleted).ok()).toBeTruthy();
        await expect(remove).toHaveCount(0);
        await expect(
          dialog.getByText(t("tenant.group.history.access.revoked"), {
            exact: true,
          }),
        ).toBeVisible();
        await dialog.locator("#group-history-subject").fill(teamName);
        await dialog
          .getByRole("option", { name: new RegExp(teamName, "u") })
          .click();
        const added = page.waitForResponse(
          (result) =>
            new URL(result.url()).pathname === grantsPath &&
            result.request().method() === "POST",
        );
        await dialog
          .getByRole("button", {
            name: t("tenant.group.history.access.add"),
            exact: true,
          })
          .click();
        const addedResponse = await added;
        expect(addedResponse.ok()).toBeTruthy();
        expect(addedResponse.request().postDataJSON()).toEqual(team);
        await expect(remove).toBeVisible();
        const readback = await request.get(historyPath);
        expect(readback.ok()).toBeTruthy();
        const history = await readback.json();
        expect(history.grants).toEqual([
          {
            id: expect.any(String),
            subject_type: team.subjectType,
            subject_external_id: team.subjectExternalId,
          },
        ]);
        expect(history.grants[0].id).not.toBe(grant.id);
      } finally {
        const history = await (await request.get(historyPath)).json();
        for (const row of history.grants.filter(
          (item: { subject_type: string; subject_external_id: string }) =>
            item.subject_type === team.subjectType &&
            item.subject_external_id === team.subjectExternalId,
        )) {
          expect(
            (
              await request.delete(`${grantsPath}/${row.id}`, {
                headers: headers("cleanup"),
              })
            ).ok(),
          ).toBeTruthy();
        }
      }
    });
  }

  if (role === "tenant_owner") {
    test(mailboxJourneyTitle, async ({ page }, testInfo) => {
      const viewport = testInfo.project.name;
      // One case holds both journeys, so the owner shards list no new case (#527).
      await test.step("An address goes from an empty list to a working, paged one", () =>
        verifyMailboxLifecycle(page, viewport, locale, expectFailure));
      const fixture = adminFixture();
      const mailbox = fixture.mailboxes[0]!;
      const writes: { version: string; operationId: string }[] = [];
      await page.route("**/api/inbox", async (route) => {
        const { operation, input } = route.request().postDataJSON();
        if (!(
          operation.startsWith("MAILBOX_") ||
          (operation === "TEAM_LIST" && input.limit === 100)
        )) {
          return route.fallback();
        }
        if (operation === "MAILBOX_SAVE") {
          writes.push({
            version: input.expected_version,
            operationId: input.operation_id,
          });
          if (input.expected_version !== mailbox.version) {
            expectFailure(page, "/api/inbox", 409);
            return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
          }
        }
        return route.fulfill({ json: fixture.execute(operation, input) });
      });
      await open(page, "settings");
      await openSettingsSection(page, "mailboxes");
      const region = page.getByRole("region", { name: t("mailboxes.title") });
      const openMailbox = region
        .getByRole("button")
        .filter({ hasText: mailbox.config.email });
      const address = region.getByRole("textbox", {
        name: t("mailboxes.address"),
        exact: true,
      });
      const name = region.getByRole("textbox", {
        name: t("mailboxes.name"),
        exact: true,
      });
      const port = region
        .getByRole("group", { name: t("mailboxes.inbound"), exact: true })
        .getByRole("spinbutton", { name: t("mailboxes.port"), exact: true });
      // Save stands beside the page title, outside the section.
      const save = page.getByRole("button", {
        name: t("mailboxes.saveDraft"),
        exact: true,
      });
      await openMailbox.click();
      await expect(name).toHaveValue(mailbox.config.name);
      await address.fill("invalid-address");
      await save.click();
      expect(
        await address.evaluate(
          (field: HTMLInputElement) => field.validity.typeMismatch,
        ),
      ).toBe(true);
      expect(writes).toEqual([]);
      await captureInBothThemes(page, {
        name: "mailbox-invalid-address",
        viewport,
        locale,
        subject: address,
        shown: [address],
      });
      await address.fill(mailbox.config.email);
      await port.fill("65536");
      await save.click();
      expect(
        await port.evaluate(
          (field: HTMLInputElement) => field.validity.rangeOverflow,
        ),
      ).toBe(true);
      expect(writes).toEqual([]);
      await captureInBothThemes(page, {
        name: "mailbox-invalid-port",
        viewport,
        locale,
        subject: port,
        shown: [port],
      });
      await port.fill(String(mailbox.config.inbound.port));

      const originalVersion = mailbox.version;
      fixture.execute("MAILBOX_SAVE", {
        operation_id: crypto.randomUUID(),
        mailbox_id: mailbox.id,
        expected_version: originalVersion,
        config: { ...mailbox.config, name: "Other operator's draft" },
        credentials: {},
      });
      const currentVersion = mailbox.version;
      await name.fill("Reconciled mailbox draft");
      await save.click();
      await expect(
        region.getByRole("alert").filter({ hasText: t("mailboxes.unknown") }),
      ).toBeVisible();
      await expect(
        region.getByText(t("mailboxes.saved"), { exact: true }),
      ).toHaveCount(0);
      await expect(save).toBeDisabled();
      await region
        .getByRole("button", {
          name: t("mailboxes.cancelMissing"),
          exact: true,
        })
        .click();
      await expect(
        region.getByText(t("mailboxes.cancelled"), { exact: true }),
      ).toBeVisible();
      // The help desk recorded the cancellation, so the stale save cannot apply later.
      expect(fixture.receipts.get(writes[0]!.operationId)).toEqual({
        state: "CANCELLED",
      });
      page.once("dialog", (confirmation) => void confirmation.accept());
      // The way back stands beside the page title, outside the section.
      await page
        .getByRole("button", { name: t("mailboxes.title"), exact: true })
        .click();
      await openMailbox.click();
      await expect(name).toHaveValue("Other operator's draft");
      await name.fill("Reconciled mailbox draft");
      await save.click();
      await expect(
        region.getByText(t("mailboxes.saved"), { exact: true }),
      ).toBeVisible();
      expect(writes.map(({ version }) => version)).toEqual([
        originalVersion,
        currentVersion,
      ]);
      expect(writes[1]!.operationId).not.toBe(writes[0]!.operationId);
      expect(mailbox.config.name).toBe("Reconciled mailbox draft");
    });

    test("workspace settings recover an unavailable profile and reject invalid name, slug and session", async ({
      page,
      request,
    }) => {
      const initial = await request.get(profilePath);
      expect(initial.ok()).toBeTruthy();
      const profile = await initial.json();
      await page.route(
        `**${profilePath}`,
        (route) => {
          expectFailure(page, profilePath, 503);
          return route.fulfill({
            status: 503,
            json: { code: "SERVICE_UNAVAILABLE" },
          });
        },
        { times: 1 },
      );
      await open(page, "settings");
      await expect(
        page
          .getByRole("alert")
          .filter({ hasText: t("tenant.settings.errors.unavailable") }),
      ).toBeVisible();
      await page
        .getByRole("button", {
          name: t("tenant.settings.actions.tryAgain"),
          exact: true,
        })
        .click();
      const panel = tenantWorkspace(page).locator("#settings-panel");
      const name = panel.getByRole("textbox", {
        name: t("tenant.settings.general.name"),
        exact: true,
      });
      const slug = panel.locator("#workspace-slug");
      // Company sign-in has a Save of its own on the same page.
      const save = page.locator('button[form="settings-form"]', {
        hasText: t("tenant.settings.actions.save"),
      });
      const discard = page.getByRole("button", {
        name: t("tenant.settings.actions.discard"),
        exact: true,
      });
      await expect(name).toHaveValue(profile.name);
      await name.fill("A");
      await expect(
        page.getByText(t("tenant.settings.validation.name"), { exact: true }),
      ).toBeVisible();
      await expect(save).toBeDisabled();
      await name.fill(profile.name);
      await slug.fill("invalid--slug");
      await expect(
        page.getByText(t("tenant.settings.validation.slug"), { exact: true }),
      ).toBeVisible();
      await expect(save).toBeDisabled();
      await discard.click();
      await openSettingsSection(page, "security");
      // Only allowed lengths can be chosen, and each one is at least 15 minutes and at most a day.
      const session = panel.locator("#session-timeout");
      // The lengths load with the settings, so wait for them before reading.
      await expect(session.locator('option[value="1440"]')).toBeAttached();
      const minutes = await session
        .locator("option")
        .evaluateAll((options) =>
          options.map((option) => Number((option as HTMLOptionElement).value)),
        );
      expect(Math.min(...minutes)).toBe(15);
      expect(Math.max(...minutes)).toBe(1440);
      await expect(save).toHaveCount(0);
      await session.selectOption("15");
      await expect(save).toBeEnabled();
      await discard.click();

      let version = profile.version;
      let savedName = profile.name;
      const attempts: { name: string; expectedVersion: number }[] = [];
      await page.route(`**${profilePath}`, async (route) => {
        if (route.request().method() === "GET")
          return route.fulfill({
            json: { ...profile, name: savedName, version },
          });
        const input = route.request().postDataJSON();
        attempts.push({
          name: input.name,
          expectedVersion: input.expectedVersion,
        });
        if (input.expectedVersion !== version)
          return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
        savedName = input.name;
        version += 1;
        return route.fulfill({
          json: { ...profile, name: savedName, version },
        });
      });
      await openSettingsSection(page, "general");
      const draft = "Slice Six Settings";
      await name.fill(draft);
      version += 1;
      expectFailure(page, profilePath, 409);
      await save.click();
      await expect(
        page.getByText(t("common.errors.conflict"), { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText(t("tenant.settings.notice.saved"), { exact: true }),
      ).toHaveCount(0);
      await expect(name).toHaveValue(draft);
      await discard.click();
      await page.reload();
      await expect(name).toHaveValue(profile.name);
      await name.fill(draft);
      await save.click();
      await expect(
        page.getByText(t("tenant.settings.notice.saved"), { exact: true }),
      ).toBeVisible();
      expect(attempts).toEqual([
        { name: draft, expectedVersion: profile.version },
        { name: draft, expectedVersion: profile.version + 1 },
      ]);
    });

    test("group-history defaults persist at both retention bounds", async ({
      page,
      request,
    }) => {
      const initial = await request.get(defaultsPath);
      expect(initial.ok()).toBeTruthy();
      const defaults = await initial.json();
      const data = {
        enabled: defaults.group_workspace_enabled,
        visibility: defaults.group_history_default_visibility,
      };
      const write = (expectedVersion: number, retentionDays: number) =>
        request.put(defaultsPath, {
          data: { ...data, expectedVersion, retentionDays },
          headers: {
            "idempotency-key": `slice-six-defaults-${expectedVersion}`,
          },
        });
      const bounds =
        defaults.group_history_default_retention_days === 1
          ? [3650, 1]
          : [1, 3650];
      try {
        await open(page, "settings");
        await openSettingsSection(page, "groupHistory");
        await page
          .getByRole("button", {
            name: t("security.privacy.edit"),
            exact: true,
          })
          .click();
        const retention = page.locator("#group-history-default-retention");
        const save = tenantWorkspace(page)
          .locator("#settings-panel")
          .getByRole("button", {
            name: t("tenant.settings.actions.save"),
            exact: true,
          });
        // #1516: a rejected value is named under the field and never sent; the version check below proves it.
        await retention.fill("3651");
        await save.click();
        await expect(retention).toBeFocused();
        await expectFieldError(
          locale,
          tenantWorkspace(page).locator("#settings-panel"),
          retention,
          "group-history-default-retention-error",
          t("tenant.group.configuration.blockers.retention", {
            min: formatNumber(1, locale),
            max: formatNumber(3650, locale),
          }),
          "group-history-default-retention-error group-history-default-retention-help",
        );
        for (const [index, days] of bounds.entries()) {
          await retention.fill(String(days));
          const pending = page.waitForResponse(
            (result) =>
              new URL(result.url()).pathname === defaultsPath &&
              result.request().method() === "PUT",
          );
          await save.click();
          const response = await pending;
          expect(response.ok()).toBeTruthy();
          expect(response.request().postDataJSON()).toMatchObject({
            retentionDays: days,
            expectedVersion: defaults.version + index,
          });
          // Save goes with the unsaved change, so the result takes focus (#1529).
          await expect(
            page
              .getByRole("status")
              .filter({ hasText: t("tenant.settings.groupHistory.saved") }),
          ).toBeFocused();
          expect(await (await request.get(defaultsPath)).json()).toMatchObject({
            group_history_default_retention_days: days,
          });
        }
      } finally {
        const current = await (await request.get(defaultsPath)).json();
        if (
          current.group_history_default_retention_days !==
          defaults.group_history_default_retention_days
        ) {
          expect(
            (
              await write(
                current.version,
                defaults.group_history_default_retention_days,
              )
            ).ok(),
          ).toBeTruthy();
        }
      }
    });
  }
}
