import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import type { InboxDetail, InboxTicket } from "../../lib/inbox-contract";
import { keepOpenPolicyJourney } from "./keep-open-policy.fixture";
import { waitForTenantView } from "./tenant-view-ready";

const deliveryId = "16000000-0000-4000-8000-000000000003";
const ticket: InboxTicket = {
  id: "142",
  number: "1142",
  title: "طلب Synthetic 7",
  updated_at: "2026-11-25T09:00:00.000Z",
  state: "open",
  closed: false,
  team: "Synthetic support",
  team_id: "2",
  owner: null,
  owner_id: "1",
  customer: "Synthetic customer",
  channel: "whatsapp",
};

function gate() {
  let open = () => {};
  let seen = () => {};
  const released = new Promise<void>((resolve) => {
    open = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    seen = resolve;
  });
  return { released, requested, open: () => open(), seen: () => seen() };
}

/** Browser checks for the Slice 4 fixes in #1341, #1348 and #1349, and the Arabic keep-open policy at tablet width. */
export function registerSliceFourRegressionJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  // Owner shards are at their time budget (#527).
  if (!["tenant_admin", "supervisor", "agent", "auditor"].includes(role))
    return;
  const t = createTranslator(getMessages(locale));
  const direction = locale === "ar" ? "rtl" : "ltr";
  const canConnect = role === "tenant_admin";
  const connectName = t("tenant.connections.connect");

  // #1341: one contextual Connect number action on Connections, never in the global top bar.
  test(`${locale} Connect number lives on Connections for ${role}, not in the top bar`, async ({
    page,
  }) => {
    for (const view of ["overview", "groups", "automation"]) {
      await open(page, view);
      await expect(
        page.locator(".topbar").getByRole("button", {
          name: connectName,
          exact: true,
          includeHidden: true,
        }),
      ).toHaveCount(0);
    }
    await open(page, "connections");
    await expect(
      page.locator(".topbar").getByRole("button", {
        name: connectName,
        exact: true,
        includeHidden: true,
      }),
    ).toHaveCount(0);
    const action = page.locator(".connections-panel").getByRole("button", {
      name: connectName,
      exact: true,
      includeHidden: true,
    });
    if (!canConnect) {
      await expect(
        page.getByRole("button", {
          name: connectName,
          exact: true,
          includeHidden: true,
        }),
      ).toHaveCount(0);
      return;
    }
    await expect(action).toHaveCount(1);
    await expect(action).toBeVisible();
    // A labelled action at every width, never a bare plus.
    await expect(action.locator(".connect-number-action-label")).toBeVisible();
    await expect(action.locator(".connect-number-action-label")).toHaveText(
      connectName,
    );
    await action.click();
    await expect(page.getByRole("dialog")).toBeVisible();
  });

  // #1348: a deep-linked conversation shows loading, not "unavailable", while the list and detail settle.
  if (role !== "auditor") {
    test(
      `${locale} Inbox deep link shows loading until the conversation opens for ${role}`,
      { tag: "@desktop-only" },
      async ({ page }) => {
        const list = gate();
        const show = gate();
        const detail: InboxDetail = {
          ...ticket,
          can_update: false,
          can_reply: false,
          teams: [],
          owners: [],
          states: [],
          owner_team_id: ticket.team_id,
          upload_constraints: {
            accepted: null,
            maximum_file_bytes: 1_024,
            maximum_files: 1,
            maximum_total_bytes: 1_024,
          },
        };
        await page.route("**/api/inbox", async (route) => {
          const { operation, input = {} } = route.request().postDataJSON() as {
            operation: string;
            input?: Record<string, unknown>;
          };
          if (operation === "CHECK")
            return route.fulfill({ json: { allowed: true } });
          if (operation === "LIST") {
            list.seen();
            await list.released;
            return route.fulfill({
              json: {
                items:
                  !input.ticket_number || input.ticket_number === ticket.number
                    ? [ticket]
                    : [],
                next_cursor: null,
              },
            });
          }
          if (input.ticket_id !== ticket.id) return route.fallback();
          if (operation === "SHOW") {
            show.seen();
            await show.released;
            return route.fulfill({ json: detail });
          }
          if (operation === "ARTICLES")
            return route.fulfill({ json: { items: [], next_cursor: null } });
          return route.fallback();
        });
        await page.goto(`/app?view=inbox&ticket=${ticket.number}`);
        const workspace = await waitForTenantView(page, "inbox");
        // The conversation pane, not the list's own loading line.
        const loading = workspace
          .locator('div[aria-busy="true"]')
          .filter({ hasText: t("inbox.loading") });
        const unavailable = workspace.getByText(t("inbox.unavailable"), {
          exact: true,
        });
        const heading = workspace.getByRole("heading", {
          level: 2,
          name: ticket.title,
          exact: true,
        });
        try {
          await list.requested;
          await expect(loading).toBeVisible();
          await expect(unavailable).toHaveCount(0);
          list.open();
          await show.requested;
          await expect(loading).toBeVisible();
          await expect(unavailable).toHaveCount(0);
          await expect(heading).toHaveCount(0);
        } finally {
          list.open();
          show.open();
        }
        await expect(heading).toBeVisible();
        await expect(loading).toHaveCount(0);
        await expect(unavailable).toHaveCount(0);
        await expect(page).toHaveURL(
          new RegExp(`[?&]ticket=${ticket.number}(?:&|$)`, "u"),
        );

        // Mixed Arabic and Latin text is isolated inline; the card and heading follow the page direction.
        const card = workspace
          .locator("strong")
          .filter({ has: page.locator("bdi", { hasText: ticket.title }) });
        for (const element of [card, heading]) {
          await expect(element).toHaveCount(1);
          expect(
            await element.evaluate((node) => ({
              dir: node.getAttribute("dir"),
              direction: getComputedStyle(node).direction,
              isolate: node.querySelector("bdi")?.getAttribute("dir"),
            })),
          ).toEqual({ dir: null, direction, isolate: "auto" });
        }
      },
    );
  }

  // #1348: the delivery drawer channel is localized.
  if (role === "tenant_admin" || role === "agent") {
    test(
      `${locale} delivery drawer shows the localized channel for ${role}`,
      { tag: "@desktop-only" },
      async ({ page }) => {
        await page.goto(`/app?view=deliveries&delivery=${deliveryId}`);
        await waitForTenantView(page, "deliveries");
        const drawer = page.getByRole("dialog", {
          name: t("tenant.deliveries.detail.title"),
          exact: true,
        });
        await expect(drawer).toBeVisible();
        const channel = drawer
          .locator("dl.connection-detail-facts > div")
          .filter({
            has: page.locator("dt", {
              hasText: new RegExp(
                `^${t("tenant.deliveries.detail.channel")}$`,
                "u",
              ),
            }),
          });
        await expect(channel.locator("dd")).toHaveText(
          t("inbox.channel.whatsapp"),
        );
      },
    );
  }

  if (role !== "tenant_admin") return;

  // Arabic keep-open runs at 390 px in the owner shard and at desktop width in
  // workflow-output.fixture.ts; cover the 820 px tablet here.
  if (locale === "ar") {
    test(
      "Arabic keep-open bot policy saves immutable drafts at tablet width",
      { tag: ["@tablet", "@tablet-only"] },
      async ({ page }, testInfo) => {
        expect(page.viewportSize()?.width).toBe(820);
        await keepOpenPolicyJourney(page, testInfo, "ar");
      },
    );
  }
}
