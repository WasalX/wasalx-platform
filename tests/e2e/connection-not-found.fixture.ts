import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { waitForTenantView } from "./tenant-view-ready";

// Issue 1496: a connection that cannot be found shows one not-found state, with no
// loading line and no retry, whether it is unknown or belongs to another workspace.
// A loaded connection that turns not-found on a later refresh moves focus to the
// not-found heading and drops its unsaved drafts, so closing never asks to discard them.
// Runs in the tenant_admin shard at desktop and 390 px. The draft journey needs a role
// that may change settings, so it alone runs as tenant_owner.

const returnsConnectionId = "12000000-0000-4000-8000-000000000002";
const unknownConnectionId = "12000000-0000-4000-8000-0000000014a6";
const otherWorkspaceConnectionId = "12000000-0000-4000-8000-0000000014a7";
const unavailableConnectionId = "12000000-0000-4000-8000-0000000014a8";

export function registerConnectionNotFoundJourneys(
  locale: Locale,
  role: string,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin" && role !== "tenant_owner") return;
  // Register each journey for its one role; a skipped case would still cost shard time.
  const only = (owner: string): typeof test =>
    role === owner ? test : ((() => undefined) as unknown as typeof test);
  const adminTest = only("tenant_admin");
  const ownerTest = only("tenant_owner");
  const t = createTranslator(getMessages(locale));

  async function openConnectionLink(page: Page, id: string) {
    await page.goto(`/app?view=connections&connection=${id}`);
    const workspace = await waitForTenantView(page, "connections");
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
      exact: true,
    });
    await expect(dialog).toBeVisible();
    return { workspace, dialog };
  }

  // Without a loaded record the dialog polls its details every 2 s. Holding the clock
  // from before the page loads, and stepping it only until the dialog mounts, keeps
  // that poll from running unless a journey advances the clock.
  async function openConnectionLinkOnHeldClock(page: Page, id: string) {
    const start = Date.parse("2026-12-01T09:00:00.000Z");
    await page.clock.install({ time: start });
    await page.clock.pauseAt(start + 1_000);
    await page.goto(`/app?view=connections&connection=${id}`);
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
      exact: true,
    });
    await expect
      .poll(
        async () => {
          await page.clock.runFor(100);
          return dialog.isVisible();
        },
        { message: "Connection details should open" },
      )
      .toBe(true);
    // Run the first detail load, which starts on a zero-delay timer.
    await page.clock.runFor(32);
    return dialog;
  }

  async function expectFocusOn(page: Page, target: Locator) {
    await expect(target).toBeFocused();
    await expect(target).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          document.activeElement !== null &&
          document.activeElement !== document.body &&
          document.activeElement !== document.documentElement,
      ),
    ).toBe(true);
  }

  // Answers the connection's detail reads normally until it is removed, then with 404.
  async function routeRemovableConnection(page: Page) {
    const path = `/api/connections/${returnsConnectionId}`;
    const state = { removed: false };
    await page.route(`**${path}`, (route) => {
      if (!state.removed || route.request().method() !== "GET")
        return route.fallback();
      expectFailure(page, path, 404);
      return route.fulfill({
        status: 404,
        json: { code: "CONNECTION_NOT_FOUND", error: "PRIVATE_TEST_SENTINEL" },
      });
    });
    return state;
  }

  // Opens the loaded connection from a link, then holds the clock so no polling
  // refresh runs except the ones the journey triggers.
  async function openLoadedConnection(page: Page) {
    await page.clock.install();
    const { workspace, dialog } = await openConnectionLink(
      page,
      returnsConnectionId,
    );
    await expect(
      dialog.getByRole("heading", { level: 2, name: "Returns desk" }),
    ).toBeVisible();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    const rowAction = workspace.getByRole("button", {
      name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
      exact: true,
    });
    return { workspace, dialog, rowAction };
  }

  // The swap and its focus move commit together, so once the not-found title shows,
  // focus must already be off the page body and on the not-found heading.
  async function expectNotFoundHeadingFocused(page: Page, dialog: Locator) {
    await expect(
      dialog.getByText(t("tenant.connection.notFoundTitle"), { exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(() => document.activeElement === document.body),
    ).toBe(false);
    await expectFocusOn(
      page,
      dialog.getByRole("heading", {
        level: 3,
        name: t("tenant.connection.notFoundTitle"),
        exact: true,
      }),
    );
  }

  async function expectNoLoadingOrRetry(dialog: Locator) {
    await expect(
      dialog.getByText(t("tenant.connection.loadingLatestState")),
    ).toHaveCount(0);
    await expect(
      dialog.getByText(t("tenant.connection.loadingState")),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", {
        name: t("common.actions.retry"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.connection.retryRefresh"),
        exact: true,
      }),
    ).toHaveCount(0);
  }

  adminTest("an unknown or other-workspace connection shows one not-found state without loading or retry", async ({
    page,
  }) => {
    // The fixture portal answers an unknown ID with 404. Another workspace's connection
    // gets a 404 with a different body here, which must not change what the operator sees.
    // Each expected 404 is registered once the page is on the app origin.
    await page.route(`**/api/connections/${unknownConnectionId}`, (route) => {
      expectFailure(page, `/api/connections/${unknownConnectionId}`, 404);
      return route.fallback();
    });
    await page.route(
      `**/api/connections/${otherWorkspaceConnectionId}`,
      (route) => {
        expectFailure(
          page,
          `/api/connections/${otherWorkspaceConnectionId}`,
          404,
        );
        return route.fulfill({
          status: 404,
          json: {
            code: "CONNECTION_NOT_FOUND",
            error: "PRIVATE_TEST_SENTINEL",
          },
        });
      },
    );

    let { workspace, dialog } = await openConnectionLink(
      page,
      unknownConnectionId,
    );
    const alert = dialog.getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(
      alert.getByText(t("tenant.connection.notFoundTitle"), { exact: true }),
    ).toBeVisible();
    await expect(
      alert.getByText(t("tenant.connection.notFoundBody"), { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("heading", {
        level: 2,
        name: t("tenant.connection.detailsLabel"),
        exact: true,
      }),
    ).toBeVisible();
    await expectNoLoadingOrRetry(dialog);
    const back = alert.getByRole("button", {
      name: t("tenant.connection.backToConnections"),
      exact: true,
    });
    await expect(back).toBeInViewport();
    const unknownState = await dialog.innerText();
    expect(unknownState).not.toContain(unknownConnectionId);

    await back.click();
    await expect(dialog).toHaveCount(0);
    await expect
      .poll(() => new URL(page.url()).searchParams.get("connection"))
      .toBeNull();
    await expect(
      workspace.getByRole("heading", {
        level: 1,
        name: t("shell.place.channels"),
        exact: true,
      }),
    ).toBeVisible();

    ({ workspace, dialog } = await openConnectionLink(
      page,
      otherWorkspaceConnectionId,
    ));
    await expect(dialog.getByRole("alert")).toContainText(
      t("tenant.connection.notFoundTitle"),
    );
    await expectNoLoadingOrRetry(dialog);
    expect(await dialog.innerText()).toBe(unknownState);
    await expect(dialog).not.toContainText("PRIVATE_TEST_SENTINEL");
  });

  adminTest("a transient connection load failure keeps retry and drops the loading line", async ({
    page,
  }) => {
    let requests = 0;
    await page.route(
      `**/api/connections/${unavailableConnectionId}`,
      (route) => {
        requests++;
        expectFailure(page, `/api/connections/${unavailableConnectionId}`, 503);
        return route.fulfill({
          status: 503,
          json: { error: "PRIVATE_TEST_SENTINEL" },
        });
      },
    );
    const dialog = await openConnectionLinkOnHeldClock(
      page,
      unavailableConnectionId,
    );
    const alert = dialog.getByRole("alert");
    await expect(
      alert.getByText(t("tenant.connection.unavailable"), { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByText(t("tenant.connection.loadingLatestState")),
    ).toHaveCount(0);
    await expect(alert).not.toContainText(t("tenant.connection.notFoundTitle"));
    await expect(alert).not.toContainText("PRIVATE_TEST_SENTINEL");
    const retry = alert.getByRole("button", {
      name: t("common.actions.retry"),
      exact: true,
    });
    await expect(retry).toBeVisible();
    // Only the first load has run; the held clock keeps the poll from adding one.
    const before = requests;
    expect(before).toBe(1);
    await retry.click();
    await expect.poll(() => requests).toBe(before + 1);
    await expect(
      alert.getByText(t("tenant.connection.unavailable"), { exact: true }),
    ).toBeVisible();
  });

  adminTest("a loaded connection that turns not-found on a focus refresh moves focus to the not-found heading", async ({
    page,
  }) => {
    const connection = await routeRemovableConnection(page);
    const { dialog, rowAction } = await openLoadedConnection(page);
    const start = dialog.getByRole("button", {
      name: t("tenant.connection.lifecycle.action.start"),
      exact: true,
    });
    await start.focus();
    await expectFocusOn(page, start);

    // Returning to the tab refreshes the details, and the connection is gone.
    connection.removed = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.clock.runFor(32);
    await expect(start).toHaveCount(0);
    await expectNotFoundHeadingFocused(page, dialog);
    await expectNoLoadingOrRetry(dialog);
    await expect(dialog).not.toContainText("PRIVATE_TEST_SENTINEL");

    await dialog
      .getByRole("button", {
        name: t("tenant.connection.backToConnections"),
        exact: true,
      })
      .click();
    await expect(dialog).toHaveCount(0);
    await expectFocusOn(page, rowAction);
  });

  // Only a role that may change settings can leave this draft unfinished.
  ownerTest("a post-action refresh that answers 404 drops unsaved drafts and closes without a discard prompt", async ({
    page,
  }) => {
    const connection = await routeRemovableConnection(page);
    await page.route(
      `**/api/connections/${returnsConnectionId}/start`,
      (route) =>
        route.fulfill({
          status: 202,
          json: { operation: { type: "START", state: "QUEUED" } },
        }),
    );
    const { dialog, rowAction } = await openLoadedConnection(page);

    // An unfinished group messaging change is an unsaved draft.
    await dialog
      .getByRole("button", {
        name: t("tenant.connection.sendPolicy.initiationToggle"),
        exact: true,
      })
      .click();
    await dialog.locator("#waha-send-policy-reason").fill("Unfinished");
    await expect(dialog.locator(".connection-detail-shell")).toHaveAttribute(
      "data-unsaved",
      "true",
    );

    // Start succeeds, and the refresh after it finds the connection gone.
    connection.removed = true;
    const start = dialog.getByRole("button", {
      name: t("tenant.connection.lifecycle.action.start"),
      exact: true,
    });
    await start.click();
    await expectNotFoundHeadingFocused(page, dialog);
    await expect(
      dialog.locator(".connection-detail-shell"),
    ).not.toHaveAttribute("data-unsaved");

    // Escape closes at once: nothing is left to save, so nothing asks to discard it.
    await page.keyboard.press("Escape");
    await expect(
      page.getByText(t("tenant.dialog.discard.title"), { exact: true }),
    ).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    await expectFocusOn(page, rowAction);
  });

  adminTest("retrying a failed connection load keeps focus in the dialog", async ({
    page,
  }) => {
    await page.route(
      `**/api/connections/${unavailableConnectionId}`,
      (route) => {
        expectFailure(page, `/api/connections/${unavailableConnectionId}`, 503);
        return route.fulfill({
          status: 503,
          json: { error: "PRIVATE_TEST_SENTINEL" },
        });
      },
    );
    const dialog = await openConnectionLinkOnHeldClock(
      page,
      unavailableConnectionId,
    );
    const alert = dialog.getByRole("alert");
    const retry = alert.getByRole("button", {
      name: t("common.actions.retry"),
      exact: true,
    });
    await pressWhenReady(retry, "Enter");
    // The retry swaps the error for the loading state and back; focus stays on
    // the dialog heading instead of falling to the page body.
    await expectFocusOn(
      page,
      dialog.getByRole("heading", {
        level: 2,
        name: t("tenant.connection.detailsLabel"),
        exact: true,
      }),
    );
    await expect(
      alert.getByRole("heading", {
        level: 3,
        name: t("tenant.connection.unavailable"),
        exact: true,
      }),
    ).toBeVisible();
  });

  async function expectSingleAction(page: Page, action: "start" | "disconnect") {
    const { dialog } = await openLoadedConnection(page);
    const start = dialog.getByRole("button", {
      name: t("tenant.connection.lifecycle.action.start"),
      exact: true,
    });
    const confirm = dialog.getByRole("button", {
      name: t("tenant.connection.disconnect.confirm"),
      exact: true,
    });
    if (action === "disconnect") {
      await pressWhenReady(
        dialog.getByRole("button", {
          name: t("tenant.connection.disconnect.open"),
          exact: true,
        }),
        "Enter",
      );
      await expect(confirm).toBeDisabled();
      await dialog.locator(".connection-detail-disconnect input").fill(
        t("tenant.connection.disconnect.phrase"),
      );
    }
    const trigger = action === "start" ? start : confirm;
    const actionName = t(`tenant.connection.lifecycle.action.${action}`);
    let requests = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The accepted command's readback locks the lifecycle controls. Waiting
    // for that readback catches a second focus loss after the POST settles.
    await page.route(`**/api/connections/${returnsConnectionId}`, async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          latest_operation_type: action.toUpperCase(),
          latest_operation_state: "QUEUED",
        },
      });
    });
    await page.route(
      `**/api/connections/${returnsConnectionId}/${action}`,
      async (route) => {
        expect(route.request().method()).toBe("POST");
        requests++;
        await held;
        await route.fulfill({
          status: 202,
          json: { operation: { type: action.toUpperCase(), state: "QUEUED" } },
        });
      },
    );

    try {
      await pressWhenReady(trigger, "Enter");
      await expect.poll(() => requests).toBe(1);
      await expectFocusOn(page, trigger);
      await expect(trigger).toHaveAttribute("aria-busy", "true");
      await expect(trigger).toHaveAttribute("aria-disabled", "true");
      // Repeat on the already focused, deliberately unavailable control.
      await page.keyboard.press("Enter");
      await page.keyboard.press("Space");
      await trigger.dispatchEvent("click");
      await expectFocusOn(page, trigger);
    } finally {
      release();
    }
    const result = dialog.getByRole("status").filter({
      hasText: t("tenant.connection.lifecycle.accepted", { action: actionName }),
    });
    await expectFocusOn(page, result);
    await expect(
      dialog.getByText(
        t("tenant.connection.lifecycle.pending", {
          action: actionName,
          state: t("tenant.connection.lifecycle.state.queued"),
        }),
        { exact: true },
      ),
    ).toBeVisible();
    await expect(start).toHaveJSProperty("disabled", true);
    if (action === "disconnect") await expect(confirm).toHaveCount(0);
    await expectFocusOn(page, result);
    expect(requests).toBe(1);
  }

  adminTest("Start keeps keyboard focus while busy and submits once before handing focus to the result", async ({
    page,
  }) => {
    await expectSingleAction(page, "start");
  });

  adminTest("Disconnect submits once and hands focus to its result when confirmation disappears", async ({
    page,
  }) => {
    await expectSingleAction(page, "disconnect");
  });

  adminTest("a failed Start keeps its place and a retry respects focus moved during the request", async ({
    page,
  }) => {
    const { dialog } = await openLoadedConnection(page);
    const path = `/api/connections/${returnsConnectionId}/start`;
    const keys: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**${path}`, async (route) => {
      keys.push(route.request().headers()["idempotency-key"]!);
      if (keys.length === 1) {
        expectFailure(page, path, 503);
        return route.fulfill({ status: 503, json: { error: "UNAVAILABLE" } });
      }
      await held;
      return route.fulfill({ status: 202, json: {} });
    });
    const start = dialog.getByRole("button", {
      name: t("tenant.connection.lifecycle.action.start"),
      exact: true,
    });
    const retry = dialog.getByRole("button", {
      name: t("tenant.actions.retrySameRequest"),
      exact: true,
    });
    await pressWhenReady(start, "Space");
    await expect(retry).toBeVisible();
    await expectFocusOn(page, start);
    const back = dialog.getByRole("button", {
      name: t("shell.place.channels"),
      exact: true,
    });
    try {
      await pressWhenReady(retry, "Enter");
      await expect.poll(() => keys.length).toBe(2);
      await expectFocusOn(page, retry);
      await back.focus();
    } finally {
      release();
    }
    await expect(retry).toHaveCount(0);
    await expect(start).toBeEnabled();
    await expectFocusOn(page, back);
    expect(keys[0]).toBeTruthy();
    expect(keys).toEqual([keys[0], keys[0]]);
  });
}
