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
const customerCareBotId = "81000000-0000-4000-8000-000000000001";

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

  // #1517. Links select a view, bot or tab. Opening a draft is a separate action.
  for (const editor of [
    {
      name: "routing",
      view: "routing",
      url: "/app?view=routing",
      open: t("routing.versions.new"),
      panelSelector: "form.routing-editor",
      fallbackSelector: ".bot-version-list",
      title: t("routing.editor.title"),
      field: t("routing.editor.versionName"),
      close: t("automation.common.cancel"),
      discard: t("routing.editor.discard"),
    },
    {
      name: "bot flow",
      view: "automation",
      url: `/app?view=automation&bot=${customerCareBotId}&tab=versions`,
      open: t("bot.flow.clone"),
      panelSelector: "form.bot-flow-editor",
      fallbackSelector: ".bot-versions",
      title: t("bot.editor.title"),
      field: t("bot.editor.name"),
      close: t("bot.editor.close"),
      discard: t("bot.editor.discard"),
    },
    {
      name: "ticket workflow",
      view: "automation",
      url: "/app?view=automation&tab=ticket-events",
      ticket: true,
      open: t("eventRules.new"),
      choice: t("eventRules.event.reference_received"),
      panelSelector: "[data-event-rule-draft]",
      title: t("eventRules.new"),
      field: t("eventRules.name"),
      close: t("automation.common.cancel"),
      discard: t("bot.editor.discard"),
    },
  ]) {
    test(`${editor.name} editor returns focus after a link, reload and keyboard open`, async ({
      page,
    }) => {
      if (editor.ticket) {
        await page.route("**/api/bot-flows/ticket-events", (route) =>
          route.fulfill({ json: { bindings: [], groups: [], members: [] } }),
        );
      }
      await page.goto(editor.url);
      const workspace = await waitForTenantView(page, editor.view);
      const trigger = workspace.getByRole("button", {
        name: editor.open,
        exact: true,
      });
      const choice = editor.choice
        ? workspace
            .getByRole("group", { name: editor.open, exact: true })
            .getByRole("button", { name: editor.choice, exact: true })
        : null;
      const heading = page.getByRole("heading", {
        name: editor.title,
        exact: true,
      });
      const panel = workspace.locator(editor.panelSelector);
      const fallback = editor.fallbackSelector
        ? workspace
            .locator(editor.fallbackSelector)
            .getByRole("button", { pressed: true })
        : workspace.getByRole("heading", { level: 1 });

      for (const reload of [false, true]) {
        if (reload) {
          await page.reload();
          await waitForTenantView(page, editor.view);
        }
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(trigger).toBeVisible();
        await expect(trigger).toBeEnabled();
        if (choice) {
          await trigger.click();
          await expect(choice).toBeVisible();
        }
        // Dispatch without a pointer focus transfer to exercise the missing origin.
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement)
            document.activeElement.blur();
        });
        await expect(page.locator("body")).toBeFocused();
        await (choice ?? trigger).dispatchEvent("click");
        await expect(heading).toBeFocused();
        if (reload) await page.keyboard.press("Escape");
        else
          await panel
            .getByRole("button", { name: editor.close, exact: true })
            .click();
        await expect(heading).toHaveCount(0);
        await expectFocusOn(page, fallback);
        await expect(fallback).toBeInViewport();
      }

      await pressWhenReady(trigger, "Enter");
      if (choice) {
        await expect(choice).toBeVisible();
        await pressWhenReady(choice, "Enter");
      }
      await expect(heading).toBeFocused();
      const field = panel.getByRole("textbox", {
        name: editor.field,
        exact: true,
      });
      await field.fill("Synthetic draft");
      await page.keyboard.press("Escape");
      const confirmation = page.getByRole(
        editor.ticket ? "alertdialog" : "dialog",
      );
      await expect(confirmation).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(confirmation).toHaveCount(0);
      await expect(field).toHaveValue("Synthetic draft");
      await expectFocusOn(page, field);
      await page.keyboard.press("Escape");
      await confirmation
        .getByRole("button", { name: editor.discard, exact: true })
        .click();
      await expect(heading).toHaveCount(0);
      await expectFocusOn(page, trigger);
      await expect(trigger).toBeInViewport();
    });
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
        name: t("shell.place.channels"),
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
        name: t("shell.place.channels"),
        exact: true,
      })
      .click();
    await expect(dialog).toHaveCount(0);
    await expectFocusOn(
      page,
      page.locator("#main-content").getByRole("heading", {
        level: 1,
        name: t("shell.place.channels"),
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
    await dialog.getByLabel(t("tenant.setup.name.label")).fill("Manual focus");
    await dialog
      .getByText(t("tenant.setup.providers.metaTitle"), { exact: true })
      .click();
    const manual = dialog.getByRole("button", {
      name: t("tenant.metaSignup.manual"),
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
