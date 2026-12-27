import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { openSettingsSection, waitForTenantView } from "./tenant-view-ready";
import { captureViewport } from "./viewport-capture";

// Issue 1528: a message, privacy request or group whose detail request answers 404 shows
// one not-found state with a way back and no retry, chosen from the status only.

const deliveryId = "16000000-0000-4000-8000-000000000003";
const unknownDeliveryId = "16000000-0000-4000-8000-000000001528";
const privacyPath =
  "/api/privacy/requests/72000000-0000-4000-8000-000000000001";
const bindingPath = "/api/groups/grp_riyadh/binding";
const groupName = "Riyadh · Field team";
const delivery = "tenant.deliveries.detail";
const privacy = "tenant.privacy.detail";
const group = "tenant.group.configuration";
const retryLabels = {
  [delivery]: "tenant.deliveries.actions.retry",
  [privacy]: "tenant.privacy.common.tryAgain",
  [group]: "common.actions.retry",
} as const;

export function registerDetailNotFoundJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  // Owners and admins hold the same permissions here; the admin shards have room.
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));

  // Only the record's reads fail. A misleading error code in the body must not change the outcome.
  async function failReads(
    page: Page,
    path: string,
    {
      transientFirst = false,
      held,
    }: {
      transientFirst?: boolean;
      held?: Promise<void>;
    } = {},
  ) {
    let transient = transientFirst;
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const status = transient ? 503 : 404;
      transient = false;
      await held;
      expectFailure(page, path, status);
      return route.fulfill({
        status,
        json: { code: "CONFLICT", error: "PRIVATE_TEST_SENTINEL" },
      });
    });
  }

  async function expectMissing(
    page: Page,
    prefix: keyof typeof retryLabels,
    returnTarget: Locator,
    closeWith: "back" | "Escape",
  ) {
    const dialog = page.getByRole("dialog");
    const alert = dialog.getByRole("alert");
    const heading = alert.getByRole("heading", {
      level: 3,
      name: t(`${prefix}.notFoundTitle`),
      exact: true,
    });
    await expect(heading).toBeVisible();
    await expect(heading).toBeFocused();
    await expect(
      alert.getByText(t(`${prefix}.notFoundBody`), { exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      locale === "ar" ? "rtl" : "ltr",
    );
    for (const absent of [
      "PRIVATE_TEST_SENTINEL",
      t("common.errors.conflict"),
      t(`${prefix}.loading`),
      ...(prefix === group ? [t(`${group}.loadingDescription`)] : []),
    ])
      await expect(dialog).not.toContainText(absent);
    await expect(
      dialog.getByRole("button", { name: t(retryLabels[prefix]), exact: true }),
    ).toHaveCount(0);
    await expect(dialog.getByRole("alertdialog")).toHaveCount(0);
    const back = alert.getByRole("button", {
      name: t(`${prefix}.back`),
      exact: true,
    });
    await expect(back).toBeInViewport({ ratio: 1 });
    // The whole card is on screen: neither end runs off the page.
    await expect(alert).toBeInViewport({ ratio: 1 });
    const info = test.info();
    await info.attach(
      `not-found-${prefix}-${closeWith}-${locale}-${info.project.name}`,
      { body: await captureViewport(page, heading), contentType: "image/png" },
    );

    if (closeWith === "Escape") await page.keyboard.press("Escape");
    else await back.click();
    await expect(dialog).toHaveCount(0);
    await expect(returnTarget).toBeFocused();
    await expect(returnTarget).toBeVisible();
  }

  test("an unknown message link shows not found and returns focus to the page heading", async ({
    page,
  }) => {
    await failReads(page, `/api/deliveries/${unknownDeliveryId}`);
    await page.goto(`/app?view=deliveries&delivery=${unknownDeliveryId}`);
    const workspace = await waitForTenantView(page, "deliveries");
    await expectMissing(
      page,
      delivery,
      workspace.getByRole("heading", { level: 1 }),
      "back",
    );
    expect(new URL(page.url()).searchParams.has("delivery")).toBe(false);
  });

  test("a message that is gone on a focus refresh drops its details and returns to its row", async ({
    page,
  }) => {
    await page.clock.install();
    await page.goto(`/app?view=deliveries&delivery=${deliveryId}`);
    const workspace = await waitForTenantView(page, "deliveries");
    const facts = page.getByRole("dialog").getByRole("heading", {
      name: t("tenant.deliveries.detail.currentState"),
      exact: true,
    });
    await expect(facts).toBeVisible();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    await failReads(page, `/api/deliveries/${deliveryId}`);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.clock.runFor(32);
    await expect(facts).toHaveCount(0);
    await expectMissing(
      page,
      delivery,
      workspace.locator(`[data-delivery-action="${deliveryId}"]`),
      "Escape",
    );
  });

  for (const retried of [false, true]) {
    test(`a privacy request that is gone on ${retried ? "retry" : "first load"} returns to its row`, async ({
      page,
    }) => {
      const panel = await openSettingsSection(page, "privacy");
      const row = panel
        .getByRole("listitem")
        .filter({ hasText: "ABC1234567" })
        .getByRole("button", { name: /ABC1234567/u });
      await failReads(page, privacyPath, { transientFirst: retried });
      await row.click();
      if (retried)
        await page
          .getByRole("dialog")
          .getByRole("button", {
            name: t("tenant.privacy.common.tryAgain"),
            exact: true,
          })
          .click();
      await expectMissing(page, privacy, row, retried ? "Escape" : "back");
    });
  }

  test("a group that is gone on first load returns to its row", async ({
    page,
  }) => {
    await open(page, "groups");
    const configure = page.getByRole("button", {
      name: t("tenant.group.configureNamed", { name: groupName }),
      exact: true,
    });
    await failReads(page, bindingPath);
    await configure.click();
    await expectMissing(page, group, configure, "back");
  });

  test("a group that is gone after a save drops newer edits without a discard prompt", async ({
    page,
  }) => {
    await open(page, "groups");
    const configure = page.getByRole("button", {
      name: t("tenant.group.configureNamed", { name: groupName }),
      exact: true,
    });
    await configure.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText(t("groupSetup.more"), { exact: true }).click();
    await dialog.locator("#group-state").selectOption("DRAFT");
    const name = dialog.locator("#group-wasalx-name");
    await name.fill("Edited group");
    await page.route(`**${bindingPath}`, (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({ json: { revision: 2 } })
        : route.fallback(),
    );
    // Hold the read that follows the save until a newer edit is on screen.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await failReads(page, bindingPath, { held });
    const reread = page.waitForRequest(
      (request) =>
        request.method() === "GET" &&
        new URL(request.url()).pathname === bindingPath,
    );
    await dialog
      .getByRole("button", {
        name: t("tenant.group.configuration.footer.save"),
        exact: true,
      })
      .click();
    await reread;
    await name.fill("Newer edit");
    await expect(
      dialog.getByText(t("tenant.group.configuration.footer.unsaved"), {
        exact: true,
      }),
    ).toBeVisible();
    release();
    await expect(name).toHaveCount(0);
    await expect(dialog).not.toContainText("Edited group");
    await expectMissing(page, group, configure, "Escape");
  });
}
