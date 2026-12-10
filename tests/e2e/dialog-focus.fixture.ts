import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { waitForTenantView } from "./tenant-view-ready";

// Issue 1495: a dialog opened from a link or a reload, and a dialog whose content
// swaps, leave focus on a visible, sensible element instead of the page body.
// Runs in the tenant_admin shard, the role that both reads connections and connects numbers.

const returnsConnectionId = "12000000-0000-4000-8000-000000000002";
const unknownConnectionId = "12000000-0000-4000-8000-0000000014a5";

export function registerDialogFocusJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));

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

  async function openConnectionLink(page: Page, id: string, reload = false) {
    await page.goto(`/app?view=connections&connection=${id}`);
    if (reload) await page.reload();
    const workspace = await waitForTenantView(page, "connections");
    const dialog = page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
      exact: true,
    });
    await expect(dialog).toBeVisible();
    return { workspace, dialog };
  }

  test("connection details opened from a link or reload return focus to the row action", async ({
    page,
  }) => {
    const rowAction = (workspace: Locator) =>
      workspace.getByRole("button", {
        name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
        exact: true,
      });

    // Opened from a link: the close button returns focus to the record's row action.
    let { workspace, dialog } = await openConnectionLink(
      page,
      returnsConnectionId,
    );
    await expect(
      dialog.getByRole("heading", { level: 2, name: "Returns desk" }),
    ).toBeVisible();
    await dialog
      .getByRole("button", {
        name: t("tenant.connection.closeDetails"),
        exact: true,
      })
      .click();
    await expect(dialog).toHaveCount(0);
    await expectFocusOn(page, rowAction(workspace));

    // Opened by a reload: Escape returns focus to the same row action.
    ({ workspace, dialog } = await openConnectionLink(
      page,
      returnsConnectionId,
      true,
    ));
    await expect(
      dialog.getByRole("heading", { level: 2, name: "Returns desk" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expectFocusOn(page, rowAction(workspace));

    // Opened by keyboard: Escape still returns focus to the control that opened it.
    await pressWhenReady(rowAction(workspace), "Enter");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("heading", { level: 2, name: "Returns desk" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expectFocusOn(page, rowAction(workspace));
  });

  test("a linked dialog with no row action returns focus to the page heading", async ({
    page,
  }) => {
    // Register the expected 404 once the page is on the app origin.
    await page.route(`**/api/connections/${unknownConnectionId}`, (route) => {
      expectFailure(page, `/api/connections/${unknownConnectionId}`, 404);
      return route.fallback();
    });
    const { dialog } = await openConnectionLink(page, unknownConnectionId);
    await expect(dialog.getByRole("alert")).toBeVisible();
    await dialog
      .getByRole("button", {
        name: t("tenant.connection.closeDetails"),
        exact: true,
      })
      .click();
    await expect(dialog).toHaveCount(0);
    await expectFocusOn(
      page,
      page.locator("#main-content").getByRole("heading", {
        level: 1,
        name: t("tenant.title.connections"),
        exact: true,
      }),
    );
  });

  test("Connect number moves focus to the manual setup heading when it replaces the focused button", async ({
    page,
  }) => {
    // Portal fixture responses only: hosted signup is off, so the manual path is offered.
    await page.route("**/api/connections/meta/signup/**", (route) =>
      route.fulfill({
        json: route.request().url().endsWith("/capabilities")
          ? { enabled: false, payerModes: ["CUSTOMER"] }
          : { attempt: null },
      }),
    );
    await open(page, "connections");
    await page
      .getByRole("button", {
        name: t("tenant.connections.connect"),
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.setup.ariaLabel"),
    });
    await expect(dialog).toBeVisible();
    await dialog
      .getByText(t("tenant.setup.providers.metaTitle"), { exact: true })
      .click();
    await dialog.getByLabel(t("tenant.setup.name.label")).fill("Manual focus");
    await dialog
      .getByRole("button", {
        name: t("tenant.setup.actions.continue"),
        exact: true,
      })
      .click();
    // Guided setup is off here, so manual setup is the step's primary button (#1500).
    const manual = dialog.getByRole("button", {
      name: t("tenant.metaSignup.guidedUnavailable.manual"),
      exact: true,
    });
    await pressWhenReady(manual, "Enter");
    await expect(manual).toHaveCount(0);
    await expect(
      dialog.getByRole("textbox", {
        name: t("tenant.setup.meta.phoneId"),
        exact: true,
      }),
    ).toBeVisible();
    await expectFocusOn(
      page,
      dialog.getByRole("heading", {
        level: 2,
        name: t("tenant.setup.steps.reviewTitle"),
        exact: true,
      }),
    );
  });
}
