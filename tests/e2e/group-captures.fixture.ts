import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import {
  groupFormFromDetail,
  type GroupConfigurationDetail,
} from "../../app/groups/model";
import type { Locale } from "../../lib/i18n/locales";
import { localeMetadata } from "../../lib/i18n/locales";
import { getMessages, type MessageKey } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { groupCaptureTitle } from "./journey-captures.mjs";
import { captureInBothThemes } from "./theme-capture";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";

const group = { id: "grp_riyadh", name: "Riyadh · Field team" };
const bindingPath = `/api/groups/${group.id}/binding`;
const historyPath = `/api/group-workspace/groups/${group.id}`;
const invitePath = `/api/groups/${group.id}/invite-link`;
const calendar = { id: "2", name: "Riyadh business hours" };
const team = { id: "2", name: "Riyadh Operations" };
const afterHoursTeam = "Escalations";
const acknowledgement = {
  en: "We are closed now and will answer in the morning.",
  ar: "نحن خارج أوقات العمل وسنرد صباحًا.",
};

/** Saves a working-hours calendar and one history grant, so each frame shows a stored row. */
async function seedGroup(request: APIRequestContext) {
  const headers = () => ({ "idempotency-key": crypto.randomUUID() });
  const read = async <T>(path: string) => {
    const response = await request.get(path);
    expect(response.ok()).toBe(true);
    return (await response.json()) as T;
  };
  const binding = await read<GroupConfigurationDetail>(bindingPath);
  const form = groupFormFromDetail(binding);
  const saved = await request.put(bindingPath, {
    headers: headers(),
    data: {
      ...form,
      businessHoursMode: "ZAMMAD_CALENDAR",
      businessHoursCalendarId: calendar.id,
      maxIdentifiers: Number(form.maxIdentifiers),
      retentionDays: Number(form.retentionDays),
      expectedRevision: Number(binding.binding_revision ?? 0),
    },
  });
  expect(saved.ok()).toBe(true);
  const granted = await request.post(`${historyPath}/grants`, {
    headers: headers(),
    data: { subjectType: "TEAM", subjectExternalId: team.id },
  });
  expect(granted.ok()).toBe(true);
  expect(await read(bindingPath)).toMatchObject({
    zammad_group_id: team.id,
    business_hours_mode: "ZAMMAD_CALENDAR",
    business_hours_calendar_id: calendar.id,
  });
  expect(await read(historyPath)).toMatchObject({
    visibility: "RESTRICTED",
    grants: [{ subject_type: "TEAM", subject_external_id: team.id }],
  });
}

/**
 * Every select on screen shows its whole text: one line of the chosen option,
 * in the select's own font, is no taller than the select's content box (#1769).
 * The browser centers that line, and block padding clips it without changing
 * the control's size, so checking the control alone cannot catch it.
 */
async function expectSelectTextFits(record: Locator, tab: string) {
  const selects = record.locator("select").filter({ visible: true });
  await expect(selects.first()).toBeVisible();
  await record.page().evaluate(() => document.fonts.ready);
  const measured = await selects.evaluateAll((elements) =>
    elements.map((element) => {
      const { selectedOptions } = element as unknown as HTMLSelectElement;
      const style = getComputedStyle(element);
      const line = document.createElement("span");
      line.textContent = selectedOptions[0]?.text ?? "";
      line.style.cssText = "position:fixed;visibility:hidden;white-space:pre";
      line.style.font = style.font;
      // A select always draws its text at the font's own line height.
      line.style.lineHeight = "normal";
      element.parentElement!.appendChild(line);
      const text = line.getBoundingClientRect().height;
      line.remove();
      return {
        id: element.id,
        text,
        room:
          element.clientHeight -
          parseFloat(style.paddingBlockStart) -
          parseFloat(style.paddingBlockEnd),
      };
    }),
  );
  for (const { id, text, room } of measured) {
    expect(text, `${tab} ${id} has text to measure`).toBeGreaterThan(0);
    expect(room, `${tab} ${id} text is not clipped`).toBeGreaterThanOrEqual(
      text,
    );
  }
}

/** The icon of a history grant stands in the middle of its tile (#1769). */
async function expectGrantIconCentered(grant: Locator) {
  const offset = await grant
    .locator("span[aria-hidden]")
    .first()
    .evaluate((tile) => {
      const outer = tile.getBoundingClientRect();
      const inner = tile.querySelector("svg")!.getBoundingClientRect();
      return [
        outer.left + outer.width / 2 - inner.left - inner.width / 2,
        outer.top + outer.height / 2 - inner.top - inner.height / 2,
      ].map(Math.abs);
    });
  for (const distance of offset) expect(distance).toBeLessThanOrEqual(1);
}

async function captureGroupPage(
  page: Page,
  viewport: string,
  locale: Locale,
  open: (page: Page, view: string) => Promise<void>,
) {
  const t = createTranslator(getMessages(locale));
  await installWorkspaceReadFixture(page, "tenant_admin");
  // The fixture server has no provider, so the invite answers are synthetic. Nothing here may write.
  await page.route(`**${invitePath}**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") return route.abort("failed");
    return route.fulfill({
      json: path.endsWith("/capability")
        ? { supported: true, eligible: true }
        : { inviteLink: "https://example.invalid/fixture/group-invite/first" },
    });
  });
  const writes: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() !== "GET" && pathname.startsWith("/api/group"))
      writes.push(`${request.method()} ${pathname}`);
  });

  await open(page, "groups");
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    localeMetadata[locale].direction,
  );
  await page
    .getByRole("button", {
      name: t("tenant.group.configureNamed", { name: group.name }),
      exact: true,
    })
    .click();
  const record = page.getByRole("dialog", { name: group.name, exact: true });
  const openTab = (key: MessageKey) =>
    record.getByRole("tab", { name: t(key), exact: true }).click();
  const capture = (name: string, subject: Locator, shown: Locator[]) =>
    captureInBothThemes(page, { name, viewport, locale, subject, shown });

  const destination = record.locator("#group-zammad");
  await expect(destination).toHaveValue(team.name);
  await expect(record.locator("#group-rule-set")).not.toHaveValue("");
  await expectSelectTextFits(record, "cases");
  await capture("group-configuration", destination, [
    record.locator("#group-rule-set"),
    destination,
    record.locator("#group-assignment"),
  ]);

  await openTab("groupSetup.tab.hours");
  const hours = record.locator('section[aria-labelledby="group-off"]');
  const calendarField = hours.locator("#group-business-hours-calendar");
  await expect(hours.locator("#group-business-hours")).toHaveValue(
    "ZAMMAD_CALENDAR",
  );
  await expect(calendarField).toHaveValue(calendar.name);
  // The after-hours answer stays a draft: the theme changes in place, so both frames keep it.
  const afterHours = hours.locator("#group-after-hours-zammad");
  await afterHours.fill(afterHoursTeam);
  await hours.getByRole("option").filter({ hasText: afterHoursTeam }).click();
  await expect(afterHours).toHaveValue(afterHoursTeam);
  await expect(hours.getByRole("listbox")).toHaveCount(0);
  const answer = hours.locator("#group-after-hours-acknowledgement");
  await answer.fill(acknowledgement[locale]);
  await expectSelectTextFits(record, "hours");
  await capture("group-business-hours", hours, [
    hours.locator("#group-business-hours"),
    calendarField,
    afterHours,
    answer,
  ]);

  await openTab("groupSetup.tab.access");
  const readers = record.locator('section[aria-labelledby="group-readers"]');
  const grant = readers.locator(".group-history-grants > div");
  await expect(grant).toHaveCount(1);
  await expect(grant).toContainText(team.name);
  await expectSelectTextFits(record, "access");
  await expectGrantIconCentered(grant);
  await capture("group-history-access", readers, [
    readers.locator("#group-history-visibility"),
    grant,
    grant.getByRole("button", {
      name: `${t("common.actions.remove")}: ${team.name}`,
      exact: true,
    }),
    readers.locator("#group-history-subject"),
  ]);

  const invite = record.getByRole("region", {
    name: t("tenant.group.invite.title"),
    exact: true,
  });
  const action = (key: MessageKey) =>
    invite.getByRole("button", { name: t(key), exact: true });
  await action("tenant.group.invite.get").click();
  const ready = invite.getByText(t("tenant.group.invite.ready"), {
    exact: true,
  });
  await expect(ready).toBeVisible();
  // The link itself stays hidden until someone asks to see it, so no frame holds it.
  await expect(invite.getByRole("textbox")).toHaveCount(0);
  await capture("group-invite", invite, [
    action("tenant.group.invite.copy"),
    action("tenant.group.invite.show"),
    action("tenant.group.invite.reset"),
    ready,
  ]);
  expect(writes).toEqual([]);
}

async function captureViewports(
  browser: Browser,
  locale: Locale,
  open: (page: Page, view: string) => Promise<void>,
) {
  for (const [viewport, width, height] of [
    ["desktop", 1440, 1000],
    ["mobile-390", 390, 844],
  ] as const)
    await test.step(`Capture the group page at ${viewport}`, async () => {
      const mobile = viewport === "mobile-390";
      const page = await browser.newPage({
        viewport: { width, height },
        isMobile: mobile,
        hasTouch: mobile,
      });
      const problems: string[] = [];
      page.on("pageerror", (error) => problems.push(error.message));
      try {
        await captureGroupPage(page, viewport, locale, open);
      } finally {
        await page.close();
      }
      expect(problems).toEqual([]);
    });
}

/**
 * Design captures of one group's page. Tablet cases run on the last
 * administrator shard, so this case opens its own desktop and phone pages
 * there and the longer first two shards gain no work.
 */
export function registerGroupCaptures(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "tenant_admin") return;
  test(
    groupCaptureTitle,
    { tag: ["@tablet", "@tablet-only"] },
    async ({ browser, request }) => {
      await seedGroup(request);
      await captureViewports(browser, locale, open);
    },
  );
}
