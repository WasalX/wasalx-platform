import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { waitForTenantView } from "./tenant-view-ready";

// Issue 1496: a connection that cannot be found shows one not-found state, with no
// loading line and no retry, whether it is unknown or belongs to another workspace.
// Runs in the tenant_admin shard at desktop and 390 px.

const unknownConnectionId = "12000000-0000-4000-8000-0000000014a6";
const otherWorkspaceConnectionId = "12000000-0000-4000-8000-0000000014a7";
const unavailableConnectionId = "12000000-0000-4000-8000-0000000014a8";

export function registerConnectionNotFoundJourneys(
  locale: Locale,
  role: string,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin") return;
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

  test("an unknown or other-workspace connection shows one not-found state without loading or retry", async ({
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
        name: t("tenant.title.connections"),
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

  test("a transient connection load failure keeps retry and drops the loading line", async ({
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
    const { dialog } = await openConnectionLink(page, unavailableConnectionId);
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
    const before = requests;
    await retry.click();
    await expect.poll(() => requests).toBe(before + 1);
    await expect(
      alert.getByText(t("tenant.connection.unavailable"), { exact: true }),
    ).toBeVisible();
  });
}
