import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { readStableLayout } from "../helpers/browser-readiness.mjs";
import { expectAxeClean } from "../helpers/axe";

const now = Date.parse("2026-11-25T12:00:00.000Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
// The server owns the threshold. This is not three times any default, so a fixed one in the page fails.
const staleAfterSeconds = 1_800;

const copy = {
  en: {
    nothing: "Nothing needs you",
    stale: "Help desk not checked recently · 6 hours ago",
    failed: "The help desk is not responding",
    any: /not checked recently/u,
  },
  ar: {
    nothing: "لا شيء يحتاج إليك",
    stale: "لم يُفحص نظام الدعم مؤخرًا · قبل ٦ ساعات",
    failed: "نظام الدعم لا يستجيب",
    any: /لم يُفحص نظام الدعم/u,
  },
} as const;

type Health = { state: string; last_healthy_at: string; stale: boolean };

/** A workspace where only the help desk's health can need attention. */
async function installWorkspace(page: Page, reading: { zammad: Health }) {
  await page.clock.setFixedTime(new Date(now));
  await page.route("**/api/reviews", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/reviews/summary", (route) =>
    route.fulfill({ json: { open: 0, attention: 0 } }),
  );
  await page.route("**/api/dashboard", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { connections: Record<string, unknown>[] } & Record<
        string,
        unknown
      >;
    };
    const working = body.data.connections.find(
      (row) => row.state === "WORKING",
    );
    if (!working) throw new Error("A working number fixture is required");
    Object.assign(body.data, {
      connections: [{ ...working, last_heartbeat_at: ago(1) }],
      deliveries: [],
      health: {
        status: "operational",
        deliveries: { total: 1, attention: 0 },
        zammad: {
          check_interval_seconds: staleAfterSeconds / 3,
          stale_after_seconds: staleAfterSeconds,
          ...reading.zammad,
        },
      },
    });
    await route.fulfill({ response, json: body });
  });
}

/** #1491: an old reading of the help desk is neither fine nor a failure. */
export function registerHelpDeskHealthJourney(
  locale: Locale,
  open: (page: Page, view: string) => Promise<unknown>,
) {
  test("Home shows an old help desk check as not checked recently, never as fine", async ({
    page,
  }) => {
    const text = copy[locale];
    const reading = {
      zammad: { state: "WORKING", last_healthy_at: ago(5), stale: false },
    };
    await installWorkspace(page, reading);
    await open(page, "overview");
    const refresh = () =>
      page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
    const main = page.locator("#main-content");
    const tag = (label: string) =>
      main.locator("[data-hue]").filter({ hasText: label });

    await refresh();
    await expect(tag(text.nothing)).toHaveAttribute("data-hue", "teal");
    await expect(main.getByText(text.any)).toHaveCount(0);

    reading.zammad = {
      state: "WORKING",
      last_healthy_at: ago(6 * 60),
      stale: true,
    };
    await refresh();
    await expect(tag(text.stale)).toHaveAttribute("data-hue", "gray");
    await expect(main.getByText(text.any)).toHaveCount(1);
    await expect(main.getByText(text.nothing)).toHaveCount(0);
    const fits = await readStableLayout(page, () =>
      tag(text.stale).evaluate((element) => {
        const box = element.getBoundingClientRect();
        return (
          element.scrollWidth <= element.clientWidth &&
          box.left >= 0 &&
          box.right <= document.documentElement.clientWidth
        );
      }),
    );
    expect(fits).toBe(true);
    await expectAxeClean(page);

    // The bell agrees, and an old check is not a problem to count.
    const bell = page.locator("button.notification");
    await expect(bell.locator("i")).toHaveCount(0);
    await bell.click();
    const panel = page.locator("#notifications");
    await expect(panel.getByText(text.stale, { exact: true })).toBeVisible();
    await expect(panel.getByText(text.nothing)).toHaveCount(0);
    await page.keyboard.press("Escape");

    // A failure stays a failure, however old its last good check is.
    reading.zammad = { ...reading.zammad, state: "DEGRADED" };
    await refresh();
    await expect(main.getByText(text.failed, { exact: true })).toBeVisible();
    await expect(main.getByText(text.any)).toHaveCount(0);
  });
}
