import { waitForTenantView } from "./tenant-view-ready";
import { registerSliceOneJourneys } from "./slice-one.fixture";
import { registerInboxDayJourney } from "./inbox-day.fixture";
import { registerInboxReadOnlyNoteJourneys } from "./inbox-read-only-note.fixture";
import { registerSliceOneInboxJourneys } from "./slice-one-inbox.fixture";
import { registerSliceOneAdminAndAccessJourneys } from "./slice-one-admin-access.fixture";
import {
  expectPathFailure,
  installApplicationHooks,
  open,
  role,
  setExpectedNetworkErrors,
} from "./application-spec.fixture";
import { expect, test } from "@playwright/test";
import { englishMessages } from "../../lib/i18n/messages/en/index.ts";

installApplicationHooks();

(role === "tenant_owner" ? test : test.skip)(
  "alpha repair union renders truthful case team and paused summaries",
  async ({ page }, testInfo) => {
    test.skip(!["desktop", "mobile-390"].includes(testInfo.project.name));
    let linked = false;
    await page.route("**/api/cases*", async (route) => {
      const response = await route.fetch();
      const rows = (await response.json()) as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThan(1);
      const ended = {
        ...rows[0],
        state: "DETACHED",
        detached_at: new Date(Date.now() + 120_000).toISOString(),
        predecessor_correlation_id: null,
        replaced_by_correlation_id: linked ? rows[1].id : null,
      };
      const current = {
        ...rows[1],
        state: "OPEN",
        predecessor_correlation_id: linked ? rows[0].id : null,
        replaced_by_correlation_id: null,
      };
      await route.fulfill({ response, json: [ended, current] });
    });
    await open(page, "cases");
    // One link has ended, whether or not a newer case replaced it.
    const past = page
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name: "Ended", exact: true }) });
    await expect(past).toHaveCount(1);
    await expect(
      page.getByText("Ended now", { exact: true }),
    ).toBeVisible();
    linked = true;
    await page.reload();
    await expect(past).toHaveCount(1);
    await page
      .getByRole("group", { name: "Filter by status", exact: true })
      .getByRole("button", { name: "Ended", exact: true })
      .click();
    await expect(page.getByRole("status").filter({ hasText: /^1 case$/u })).toBeAttached();
    await expect(past).toHaveCount(1);

    await page.route("**/api/team", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.capabilities.can_invite = false;
      data.invitations = [];
      await route.fulfill({ response, json: data });
    });
    await open(page, "team");
    // Hidden invitations are named as restricted, never shown as none waiting.
    const team = page.locator(".team-layout");
    await expect(team.getByRole("table").getByRole("row").nth(1)).toBeVisible();
    await expect(
      team.getByText(
        englishMessages["tenant.team.invitations.restrictedBody"],
        { exact: true },
      ),
    ).toBeVisible();
    await expect(team.getByText("Invited", { exact: true })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Invite", exact: true }),
    ).toHaveCount(0);

    await page.route("**/api/dashboard", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const row = data.data.connections.find(
        (item: Record<string, unknown>) =>
          item.id === "12000000-0000-4000-8000-000000000001",
      );
      expect(row).toBeTruthy();
      Object.assign(row, {
        state: "PAUSED",
        provider_state: "STOPPED",
        provider_session_state: "STOPPED",
        action_reason: "The connection is paused.",
      });
      await route.fulfill({ response, json: data });
    });
    await open(page, "connections");
    const refreshed = page.waitForResponse((response) =>
      response.url().endsWith("/api/dashboard"),
    );
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await refreshed;
    const paused = page
      .getByRole("listitem")
      .filter({ hasText: "Operations line" });
    await expect(paused).toContainText("Paused");
    await expect(paused).not.toContainText("Needs reconnecting");
    await expect(
      page.getByRole("listitem").filter({ hasText: "Returns desk" }),
    ).toContainText("Needs reconnecting");
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "owner inspects delivery receipts and bounded review evidence",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");

    await open(page, "deliveries");
    await page.getByRole("button", { name: "Open message" }).first().click();
    const deliveryDialog = page.getByRole("dialog", {
      name: "Message details",
    });
    await expect(
      deliveryDialog.getByRole("heading", { name: "Message details" }),
    ).toBeVisible();
    await expect(
      deliveryDialog.getByRole("heading", { name: "Details", exact: true }),
    ).toBeVisible();
    await deliveryDialog
      .getByRole("button", { name: "Messages" })
      .click();
    await page.getByRole("button", { name: "To check" }).click();
    await expect(
      page.getByRole("button", { name: "To check" }),
    ).toHaveAttribute("aria-pressed", "true");
    const identifierReview = page.getByRole("row", {
      name: /Too many references in one message/iu,
    });
    await identifierReview.getByRole("button", { name: "Check" }).click();
    const reviewDialog = page.getByRole("dialog", {
      name: /Too many references in one message/iu,
    });
    await expect(reviewDialog).toBeVisible();
    await expect(
      reviewDialog.getByRole("heading", {
        name: /Too many references in one message/iu,
      }),
    ).toBeVisible();
    await reviewDialog.getByRole("button", { name: "Messages" }).click();
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "closed reviews show their disposition while retaining the original reason",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    for (const [state, heading] of [
      ["RESOLVED", "Checked"],
      ["DISCARDED", "Dismissed"],
    ]) {
      const review = {
        id: "33333333-3333-4333-8333-333333333333",
        state,
        version: 2,
        reason_code: "PROVIDER_OUTCOME_UNKNOWN",
        source_kind: "OUTBOUND",
        delivery_id: "44444444-4444-4444-8444-444444444444",
        created_at: new Date().toISOString(),
        safe_metadata: {},
      };
      await page.route("**/api/reviews", (route) =>
        route.fulfill({ json: [review] }),
      );
      await page.route(`**/api/reviews/${review.id}`, (route) =>
        route.fulfill({ json: review }),
      );
      await open(page, "deliveries");
      await page.getByRole("button", { name: /^To check/u }).click();
      await page
        .getByRole("row")
        .filter({ hasText: heading })
        .getByRole("button", { name: "Check", exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: heading, exact: true });
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByText("Nothing left to do. It was: Was this message sent?", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        dialog.getByRole("button", {
          name: "It was sent",
          exact: true,
        }),
      ).toHaveCount(0);
      await dialog
        .getByRole("button", { name: "Messages", exact: true })
        .click();
      await page.unroute("**/api/reviews");
      await page.unroute(`**/api/reviews/${review.id}`);
    }
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "unknown outcomes require separate completion confirmation and retain request identity",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    setExpectedNetworkErrors(page, [
      /\/api\/reviews\/(?:33333333-3333-4333-8333-333333333333|44444444-4444-4444-8444-444444444444)\/resolve$/u,
    ]);
    for (const item of [
      {
        reason: "Was this message sent?",
        action: "It was sent",
        title: "Record this message as sent?",
        code: "DELIVERY_CONFIRMED_SENT",
        confirmation: "SENT",
      },
      {
        reason: "Was this action done?",
        action: "It was done",
        title: "Record this action as done?",
        code: "ACTION_ALREADY_COMPLETED",
        confirmation: undefined,
      },
    ]) {
      const requests: Array<{
        key: string | undefined;
        body: Record<string, unknown>;
      }> = [];
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/api/reviews/*/resolve", async (route) => {
        requests.push({
          key: route.request().headers()["idempotency-key"],
          body: route.request().postDataJSON(),
        });
        await held;
        if (requests.length === 1) await route.abort("failed");
        else
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: "{}",
          });
      });
      await open(page, "deliveries");
      await page.getByRole("button", { name: /^To check/u }).click();
      await page
        .getByRole("row")
        .filter({ hasText: item.reason })
        .getByRole("button", { name: "Check", exact: true })
        .click();
      const reviewDialog = page.getByRole("dialog", {
        name: item.reason,
        exact: true,
      });
      const trigger = reviewDialog.getByRole("button", {
        name: item.action,
        exact: true,
      });
      await trigger.click();
      const confirmation = reviewDialog.getByRole("alertdialog", {
        name: item.title,
        exact: true,
      });
      await expect(confirmation).toBeVisible();
      await expect(
        confirmation.getByRole("button", { name: "Cancel", exact: true }),
      ).toBeFocused();
      expect(requests).toHaveLength(0);
      await page.keyboard.press("Escape");
      await expect(confirmation).toBeHidden();
      await expect(trigger).toBeFocused();
      expect(requests).toHaveLength(0);
      await trigger.click();
      const confirm = confirmation.getByRole("button", {
        name: item.action,
        exact: true,
      });
      await confirm.click();
      await expect.poll(() => requests.length).toBe(1);
      await expect(
        confirmation.getByRole("button", { name: "Saving…", exact: true }),
      ).toBeDisabled();
      expect(requests[0].body).toMatchObject({
        expectedVersion: 1,
        resolutionCode: item.code,
      });
      expect(requests[0].body.confirmation).toBe(item.confirmation);
      release();
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect.poll(() => requests.length).toBe(2);
      expect(requests[1].key).toBe(requests[0].key);
      expect(requests[0].key).toMatch(/^[0-9a-f-]{36}$/u);
      await expect(confirmation).toBeHidden();
      await expect(
        reviewDialog.getByRole("button", {
          name: "Messages",
          exact: true,
        }),
      ).toBeHidden();
      await page.unroute("**/api/reviews/*/resolve");
    }
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "delivery retry blocks overlapping clicks and reuses the uncertain request key",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    setExpectedNetworkErrors(page, [
      /\/api\/deliveries\/16000000-0000-4000-8000-000000000003\/retry$/u,
    ]);
    const keys: Array<string | undefined> = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/deliveries/*/retry", async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      if (keys.length === 1) {
        await held;
        await route.abort("failed");
      } else
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: "{}",
        });
    });
    await open(page, "deliveries");
    const row = page
      .getByRole("row")
      .filter({
        has: page.getByRole("button", { name: "Try again", exact: true }),
      })
      .first();
    await row.getByRole("button", { name: "Try again", exact: true }).click();
    const pending = page.getByRole("button", {
      name: "Trying…",
      exact: true,
    });
    await expect(pending).toBeDisabled();
    await expect.poll(() => keys.length).toBe(1);
    await pending.evaluate((button) => (button as HTMLButtonElement).click());
    expect(keys).toHaveLength(1);
    release();
    await expect(
      row.getByRole("button", { name: "Try again", exact: true }),
    ).toBeVisible();
    await row.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(() => keys.length).toBe(2);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/u);
    await expect(page.getByRole("status")).toContainText(
      "Trying to send it again.",
    );
    await row.getByRole("button", { name: "Try again", exact: true }).click();
    expect(keys).toHaveLength(2);
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "an open delivery timeline refreshes quietly while the operator is reading",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop");
    let requests = 0;
    let releaseRefresh = () => {};
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    await page.route(
      /\/api\/deliveries\/16000000-0000-4000-8000-000000000003$/u,
      async (route) => {
        requests += 1;
        const response = await route.fetch();
        const body = (await response.json()) as Record<string, unknown>;
        if (requests === 2) await refreshGate;
        await route.fulfill({
          response,
          json: {
            ...body,
            state: "QUEUED",
            hold_reason: "waiting_for_inbound",
            available_at: new Date(
              Date.now() + (requests === 1 ? 180_000 : 540_000),
            ).toISOString(),
          },
        });
      },
    );

    await page.goto(
      "/app?view=deliveries&delivery=16000000-0000-4000-8000-000000000003",
    );
    await waitForTenantView(page, "deliveries");
    const dialog = page.getByRole("dialog", { name: "Message details" });
    await expect(dialog.getByText("Next try:", { exact: true })).toBeVisible();
    await expect(
      dialog.getByText("in 3 minutes", { exact: true }),
    ).toBeVisible();
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await expect.poll(() => requests).toBe(2);
    await expect(dialog.getByText("Loading…", { exact: true })).toHaveCount(0);
    const refreshed = page.waitForResponse((response) =>
      response
        .url()
        .endsWith("/api/deliveries/16000000-0000-4000-8000-000000000003"),
    );
    releaseRefresh();
    await refreshed;
    await expect(
      dialog.getByText("in 9 minutes", { exact: true }),
    ).toBeVisible();
  },
);

registerSliceOneJourneys("en", role, open, expectPathFailure);
registerSliceOneInboxJourneys("en", role, open, expectPathFailure);
registerInboxDayJourney("en", role, open);
registerInboxReadOnlyNoteJourneys("en", role, open);
registerSliceOneAdminAndAccessJourneys("en", role, open, expectPathFailure);
