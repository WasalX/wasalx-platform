import { expect, test, type Page } from "@playwright/test";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import type { OwnAccount } from "../../lib/own-account";
import { openAccount } from "./shell";
import { tenantWorkspace } from "./tenant-view-ready";

type HistoryPage = NonNullable<OwnAccount["sign_in_history"]>;

function event(index: number, action: string) {
  return {
    id: `91000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    action,
    created_at: new Date(Date.UTC(2026, 4, 5, 12, 0, -index)).toISOString(),
  };
}

export function registerAccountHistoryJourney(
  locale: Locale,
  open: (page: Page, view: string) => Promise<unknown>,
) {
  test("account security names each event across history pages", async ({
    page,
  }, testInfo) => {
    const copy = getMessages(locale);
    const last = event(3, "account.name_changed");
    const first: HistoryPage = {
      events: [
        event(1, "account.password_changed"),
        event(2, "account.authenticator_added"),
        last,
      ],
      next_cursor: last.id,
    };
    const older: HistoryPage = {
      events: [
        event(4, "account.authenticator_removed"),
        event(5, "account.sessions_ended"),
        event(6, "account.offboarded"),
        event(7, "account.signed_in"),
        event(8, "account.unrecognized"),
        event(9, "team.password_changed"),
        event(10, "password_changed"),
        event(11, "offboarded"),
      ],
      next_cursor: null,
    };
    // Keep the fixture account and answer only the separate history requests.
    const queries: string[] = [];
    await page.route(
      (url) => url.pathname === "/api/account/sign-in-history",
      (route) => {
        const { search } = new URL(route.request().url());
        queries.push(search);
        return route.fulfill({ json: search ? older : first });
      },
    );
    if (testInfo.project.name === "mobile-390") {
      await page.goto("/app?account=1");
    } else {
      await open(page, "overview");
      await openAccount(page);
    }

    const card = tenantWorkspace(page).getByRole("region", {
      name: copy["security.signIn.title"],
      exact: true,
    });
    await expect(card).toHaveCSS("direction", textDirection(locale));
    const titles = card.getByRole("listitem").locator("b");
    const initial = [
      copy["auditLog.action.account.password_changed"],
      copy["auditLog.action.account.authenticator_added"],
      copy["auditLog.action.account.name_changed"],
    ];
    await expect(titles).toHaveText(initial);
    expect(queries).toEqual([""]);

    const more = card.getByRole("button", {
      name: copy["common.more"],
      exact: true,
    });
    await more.click();
    await expect(titles).toHaveText([
      ...initial,
      copy["auditLog.action.account.authenticator_removed"],
      copy["auditLog.action.account.sessions_ended"],
      copy["account.memberAccessEnded"],
      copy["auditLog.action.account.signed_in"],
      copy["account.otherActivity"],
      copy["account.otherActivity"],
      copy["auditLog.action.account.password_changed"],
      copy["account.memberAccessEnded"],
    ]);
    expect(queries).toEqual(["", `?cursor=${last.id}`]);
    await expect(more).toHaveCount(0);
    await expect(card).not.toContainText(/account\.|team\.|unrecognized/u);
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
  });
}
