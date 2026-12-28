import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import type { InboxDetail, InboxTicket } from "../../lib/inbox-contract";
import {
  readStableLayout,
  readyBoundingBox,
} from "../helpers/browser-readiness.mjs";
import { keepOpenPolicyJourney } from "./keep-open-policy.fixture";
import { tenantWorkspace, waitForTenantView } from "./tenant-view-ready";
import { conversationPage, emptyConversationExtras } from "./conversation-page";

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
  customer: "عميل Synthetic 7",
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

  // #1341: one contextual Connect number action beside the Channels title, never in the rail.
  test(`${locale} Connect number lives on Connections for ${role}, not in the rail`, async ({
    page,
  }) => {
    for (const view of ["overview", "groups", "automation"]) {
      await open(page, view);
      await expect(
        page.locator("#primary-navigation").locator("..").getByRole("button", {
          name: connectName,
          exact: true,
          includeHidden: true,
        }),
      ).toHaveCount(0);
    }
    await open(page, "connections");
    await expect(
      page.locator("#primary-navigation").locator("..").getByRole("button", {
        name: connectName,
        exact: true,
        includeHidden: true,
      }),
    ).toHaveCount(0);
    const action = page.locator("#page-actions").getByRole("button", {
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
          const extras = emptyConversationExtras(operation);
          if (extras) return route.fulfill({ json: extras });
          if (operation === "CHECK")
            return route.fulfill({ json: { allowed: true } });
          if (operation === "CONVERSATION_LIST")
            return route.fulfill({ json: conversationPage([ticket]) });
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
          .filter({ hasText: t("conversation.loading") });
        const unavailable = workspace.getByText(t("inbox.unavailable"), {
          exact: true,
        });
        const heading = workspace.getByRole("heading", {
          level: 2,
          name: ticket.customer!,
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
          .getByRole("button")
          .filter({ hasText: `#${ticket.number}` });
        for (const element of [card, heading]) {
          await expect(element).toHaveCount(1);
          expect(
            await element.evaluate((node) => ({
              dir: node.getAttribute("dir"),
              direction: getComputedStyle(node).direction,
              isolated: [...node.querySelectorAll("bdi, b[dir=auto]")].some(
                (part) => part.textContent === "عميل Synthetic 7",
              ),
            })),
          ).toEqual({ dir: null, direction, isolated: true });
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

  // #1349: Managed Groups targets, the mobile connection filter and the Deliveries tab strip.
  test(`${locale} Groups selection, connection filter and Deliveries tabs keep target sizes and logical sides`, async ({
    page,
  }) => {
    const coarse = () =>
      page.evaluate(() => matchMedia("(any-pointer: coarse)").matches);
    const viewportWidth = page.viewportSize()!.width;
    await open(page, "groups");
    const checkbox = tenantWorkspace(page)
      .locator(".select-column input[type=checkbox]")
      .first();
    const box = (await readyBoundingBox(checkbox))!;
    const minimum = (await coarse()) ? 44 : 24;
    expect(box.width).toBeGreaterThanOrEqual(minimum);
    expect(box.height).toBeGreaterThanOrEqual(minimum);

    const filter = tenantWorkspace(page)
      .locator(".toolbar .filter-select")
      .first();
    await expect(filter.locator("select")).toBeVisible();
    const sides = await readStableLayout(page, () =>
      filter.evaluate((label) => {
        const select = label.querySelector<HTMLElement>("select")!;
        const chevron = getComputedStyle(label, "::after");
        const selectStyle = getComputedStyle(select);
        const toolbar = label.parentElement!;
        const toolbarStyle = getComputedStyle(toolbar);
        return {
          chevronLeft: parseFloat(chevron.left),
          chevronRight: parseFloat(chevron.right),
          paddingLeft: parseFloat(selectStyle.paddingLeft),
          paddingRight: parseFloat(selectStyle.paddingRight),
          labelWidth: label.getBoundingClientRect().width,
          selectWidth: select.getBoundingClientRect().width,
          toolbarContent:
            toolbar.clientWidth -
            parseFloat(toolbarStyle.paddingLeft) -
            parseFloat(toolbarStyle.paddingRight),
        };
      }),
    );
    // The chevron and its padding sit at the inline end: right in English, left in Arabic.
    const [chevronEnd, chevronStart] =
      direction === "rtl"
        ? [sides.chevronLeft, sides.chevronRight]
        : [sides.chevronRight, sides.chevronLeft];
    const [paddingEnd, paddingStart] =
      direction === "rtl"
        ? [sides.paddingLeft, sides.paddingRight]
        : [sides.paddingRight, sides.paddingLeft];
    expect(chevronEnd).toBeLessThan(chevronStart);
    expect(paddingEnd).toBeGreaterThan(paddingStart);
    if (viewportWidth <= 760) {
      expect(
        Math.abs(sides.labelWidth - sides.toolbarContent),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(sides.selectWidth - sides.labelWidth),
      ).toBeLessThanOrEqual(1);
    }

    await open(page, "deliveries");
    const tabs = page.getByRole("group", {
      name: t("tenant.deliveries.filterLabel"),
      exact: true,
    });
    await expect(tabs.getByRole("button").first()).toBeVisible();
    const strip = await readStableLayout(page, () =>
      tabs.evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          overflowX: style.overflowX,
          overscroll: style.overscrollBehaviorX,
          edges: node.getBoundingClientRect().toJSON() as DOMRect,
          buttons: [...node.querySelectorAll("button")].map(
            (button) => button.getBoundingClientRect().toJSON() as DOMRect,
          ),
          pageOverflow: document.documentElement.scrollWidth - innerWidth,
        };
      }),
    );
    expect(strip).toMatchObject({ overflowX: "auto", overscroll: "contain" });
    // The strip starts at the inline start and runs to the inline end: right in English, left in Arabic.
    const starts = strip.buttons.map((button) =>
      direction === "rtl"
        ? strip.edges.right - button.right
        : button.left - strip.edges.left,
    );
    expect(Math.abs(starts[0]!)).toBeLessThanOrEqual(1);
    expect(starts).toEqual([...starts].sort((left, right) => left - right));
    expect(new Set(starts).size).toBe(strip.buttons.length);
    for (const { width, height } of strip.buttons) {
      expect(width).toBeGreaterThanOrEqual(minimum);
      expect(height).toBeGreaterThanOrEqual(minimum);
    }
    expect(strip.pageOverflow).toBeLessThanOrEqual(1);
  });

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
