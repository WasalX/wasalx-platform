import { expect, test } from "@playwright/test";
import type { PlatformOverview } from "../../app/platform/platform-types";
import { formatNumber } from "../../lib/i18n/format";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const t = createTranslator(getMessages(locale));
const platformUrl = process.env.WASALX_E2E_PLATFORM_URL;
const state = process.env.WASALX_E2E_PLATFORM_STORAGE_STATE;
const worker = process.env.WASALX_E2E_PLATFORM_WORKER_KEY ?? "";
const ready = Boolean(
  platformUrl && state && worker && process.env.WASALX_E2E_REUSE_SERVER === "1",
);
const overviewPath = "/api/platform-console/operations/overview";
const modePath = `/api/platform-console/waha-workers/${worker}/mode`;

test.use({ storageState: state ?? { cookies: [], origins: [] } });

test("a stale worker write shows a conflict, reloads the worker and retries with the current version", async ({
  page,
}) => {
  test.skip(!ready, "Requires the hosted signed-in platform fixture");
  await page
    .context()
    .addCookies([
      {
        name: "wasalx_locale",
        value: locale,
        url: new URL(platformUrl!).origin,
      },
    ]);
  await page.goto(platformUrl!);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    locale === "ar" ? "rtl" : "ltr",
  );

  const overviewResponse = await page.request.get(overviewPath);
  expect(overviewResponse.ok()).toBe(true);
  const overview = (await overviewResponse.json()) as PlatformOverview;
  let current = overview.workers.find(
    ({ worker_key }) => worker_key === worker,
  )!;
  const version = Number(current.version);
  const writes: { body: unknown; key: string }[] = [];
  let conflictRefreshes = 0;
  await page.route(`**${overviewPath}`, (route) => {
    if (writes.length === 1) conflictRefreshes++;
    return route.fulfill({ json: { ...overview, workers: [current] } });
  });
  await page.route(`**${modePath}`, (route) => {
    const request = route.request();
    if (request.method() !== "PATCH") return route.fallback();
    writes.push({
      body: request.postDataJSON(),
      key: request.headers()["idempotency-key"],
    });
    if (writes.length === 1) {
      current = { ...current, capacity: 12, version: version + 1 };
      return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
    }
    current = { ...current, lifecycle_state: "DRAINING", version: version + 2 };
    return route.fulfill({ json: { ok: true } });
  });

  const drain = page.getByRole("button", {
    name: t("platform.workers.drainLabel", { worker }),
    exact: true,
  });
  const dialog = page.getByRole("dialog");
  const reason = "Fixture worker maintenance";
  const submitted = {
    version,
    lifecycleState: "DRAINING",
    rolloutMode: "STABLE",
    reason,
  };
  await drain.click();
  for (const status of [409, 200]) {
    await dialog
      .getByRole("textbox", {
        name: t("platform.form.operationalReason"),
        exact: true,
      })
      .fill(reason);
    const [response] = await Promise.all([
      page.waitForResponse(
        (response) => new URL(response.url()).pathname === modePath,
      ),
      dialog
        .getByRole("button", {
          name: t("platform.actions.beginDrain"),
          exact: true,
        })
        .click(),
    ]);
    expect(response.status()).toBe(status);
    if (status === 409) {
      expect(writes).toEqual([{ body: submitted, key: expect.any(String) }]);
      await Promise.all([
        expect
          .soft(
            page
              .getByText(t("common.errors.conflict"), { exact: true })
              .first(),
          )
          .toBeVisible(),
        expect
          .poll(() => conflictRefreshes, {
            message: "A stale worker write refreshes the overview",
          })
          .toBeGreaterThan(0),
      ]);
      const capacity = `${formatNumber(0, locale)}/${formatNumber(12, locale)}`;
      await expect(
        page.locator("#capacity").getByText(capacity, { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText(t("platform.feedback.accepted"), { exact: true }),
      ).toHaveCount(0);
      if (!(await dialog.isVisible())) await drain.click();
    }
  }
  expect(writes).toEqual([
    { body: submitted, key: expect.stringMatching(/^[0-9a-f-]{36}$/u) },
    {
      body: { ...submitted, version: version + 1 },
      key: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    },
  ]);
  expect(writes[1].key).not.toBe(writes[0].key);
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: t("platform.workers.reactivateLabel", { worker }),
      exact: true,
    }),
  ).toBeVisible();
});
