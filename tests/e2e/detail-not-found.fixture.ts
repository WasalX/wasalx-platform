import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { waitForTenantView } from "./tenant-view-ready";

const deliveryId = "16000000-0000-4000-8000-000000000003";
const privacyPath = "/api/privacy/requests/72000000-0000-4000-8000-000000000001";
const bindingPath = "/api/groups/grp_riyadh/binding";

export function registerDetailNotFoundJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_owner") return;
  const t = createTranslator(getMessages(locale));
  const delivery = "tenant.deliveries.detail";
  const privacy = "tenant.privacy.detail";
  const group = "tenant.group.configuration";

  // Only intercept the record GET. A conflicting error code or a non-JSON body
  // must not change the outcome of a 404.
  async function failReads(page: Page, path: string, transientFirst = false) {
    await page.route(`**${path}`, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const status = transientFirst ? 503 : 404;
      transientFirst = false;
      expectFailure(page, path, status);
      return route.fulfill({
        status,
        json: { code: "CONFLICT", error: "PRIVATE_TEST_SENTINEL" },
      });
    });
  }

  async function expectMissing(
    page: Page,
    prefix: typeof delivery | typeof privacy | typeof group,
    returnTarget: Locator,
    escape = false,
  ) {
    const dialog = page.getByRole("dialog");
    const alert = dialog.getByRole("alert");
    const heading = alert.getByRole("heading", {
      level: 3, name: t(`${prefix}.notFoundTitle`), exact: true,
    });
    await expect(heading).toBeVisible();
    await expect(heading).toBeFocused();
    await expect(alert.getByText(t(`${prefix}.notFoundBody`), { exact: true })).toBeVisible();
    await expect(dialog).not.toContainText("PRIVATE_TEST_SENTINEL");
    await expect(dialog).not.toContainText(t("common.errors.conflict"));
    await expect(dialog).not.toContainText(t(`${prefix}.loading`));
    if (prefix === group) {
      await expect(dialog).not.toContainText(t("tenant.group.configuration.loadingDescription"));
    }
    const retry = prefix === delivery ? "tenant.deliveries.actions.retry"
      : prefix === privacy ? "tenant.privacy.common.tryAgain" : "common.actions.retry";
    await expect(dialog.getByRole("button", { name: t(retry), exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
    const back = alert.getByRole("button", { name: t(`${prefix}.back`), exact: true });
    await expect(back).toBeInViewport();
    if (escape) await page.keyboard.press("Escape");
    else await back.click();
    await expect(dialog).toHaveCount(0);
    await expect(returnTarget).toBeFocused();
    await expect(returnTarget).toBeVisible();
  }

  test("an unknown delivery link returns focus to the page heading", async ({ page }) => {
    const id = "16000000-0000-4000-8000-000000001528";
    const path = `/api/deliveries/${id}`;
    await page.route(`**${path}`, (route) => {
      expectFailure(page, path, 404);
      return route.fulfill({ status: 404, body: "PRIVATE_TEST_SENTINEL" });
    });
    await page.goto(`/app?view=deliveries&delivery=${id}`);
    await waitForTenantView(page, "deliveries");
    await expectMissing(page, delivery, page.getByRole("heading", {
      level: 1, name: t("tenant.title.deliveries"), exact: true,
    }));
    expect(new URL(page.url()).searchParams.has("delivery")).toBe(false);
  });

  test("a delivery missing on focus refresh drops the timeline and returns to its row", async ({ page }) => {
    await page.clock.install();
    await page.goto(`/app?view=deliveries&delivery=${deliveryId}`);
    const workspace = await waitForTenantView(page, "deliveries");
    const timeline = page.getByRole("dialog").getByText(t("tenant.deliveries.detail.currentState"), { exact: true });
    await expect(timeline).toBeVisible();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    await failReads(page, `/api/deliveries/${deliveryId}`);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.clock.runFor(32);
    await expect(timeline).toHaveCount(0);
    const row = workspace.getByRole("row").filter({ hasText: "Returns approvals" });
    await expectMissing(page, delivery, row.getByRole("button", {
      name: t("tenant.deliveries.actions.inspect"), exact: true,
    }), true);
  });

  for (const retry of [false, true]) {
    test(`a missing privacy request closes to its row on ${retry ? "retry" : "first load"}`, async ({ page }) => {
      await open(page, "settings");
      await page.getByRole("tab", { name: t("tenant.settings.sections.privacy"), exact: true }).click();
      const inspect = page.getByRole("row").filter({ hasText: "ABC1234567" })
        .getByRole("button", { name: t("tenant.privacy.action.inspect"), exact: true });
      await failReads(page, privacyPath, retry);
      await inspect.click();
      if (retry) {
        await page.getByRole("dialog").getByRole("button", {
          name: t("tenant.privacy.common.tryAgain"), exact: true,
        }).click();
      }
      await expectMissing(page, privacy, inspect, retry);
    });
  }

  for (const afterSave of [false, true]) {
    test(`a missing group closes without a discard prompt on ${afterSave ? "post-save refresh" : "first load"}`, async ({ page }) => {
      await open(page, "groups");
      const configure = page.getByRole("button", {
        name: t("tenant.group.configureNamed", { name: "Riyadh · Last mile" }), exact: true,
      });
      if (!afterSave) await failReads(page, bindingPath);
      await configure.click();
      if (afterSave) {
        const dialog = page.getByRole("dialog");
        await dialog.locator("#group-state").selectOption("DRAFT");
        await dialog.locator("#group-wasalx-name").fill("Edited group");
        // A binding save leaves the separate history draft unsaved.
        const retention = dialog.locator("#group-history-retention");
        await retention.fill((await retention.inputValue()) === "41" ? "42" : "41");
        await expect(dialog.getByRole("button", {
          name: t("tenant.group.history.save"), exact: true,
        })).toBeEnabled();
        await page.route(`**${bindingPath}`, (route) =>
          route.request().method() === "PUT"
            ? route.fulfill({ json: { revision: 2 } })
            : route.fallback(),
        );
        await failReads(page, bindingPath);
        await dialog.getByRole("button", {
          name: t("tenant.group.configuration.footer.save"), exact: true,
        }).click();
        await expect(dialog.locator("#group-wasalx-name")).toHaveCount(0);
        await expect(dialog).not.toContainText("Edited group");
      }
      await expectMissing(page, group, configure, afterSave);
    });
  }
}
