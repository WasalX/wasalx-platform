import { expect, test } from "@playwright/test";
import type { PlatformOverview } from "../../app/platform/platform-types";
import { formatNumber } from "../../lib/i18n/format";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { openPlatformPlace } from "../support/platform-console.mjs";
import { requireSignedOperatorFixture } from "./fixture-prerequisites.mjs";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const t = createTranslator(getMessages(locale));
const platformUrl = process.env.WASALX_E2E_PLATFORM_URL;
const worker = process.env.WASALX_E2E_PLATFORM_WORKER_KEY ?? "";
const overviewPath = "/api/platform-console/operations/overview";
const modePath = `/api/platform-console/waha-workers/${worker}/mode`;

test.beforeAll(() => requireSignedOperatorFixture({ worker: true }));

test("a stale worker write shows a conflict, reloads the worker and retries with the current version", async ({
  page,
}) => {
  const origin = new URL(platformUrl!).origin;
  await page
    .context()
    .addCookies([{ name: "wasalx_locale", value: locale, url: origin }]);
  await page.goto(platformUrl!);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    locale === "ar" ? "rtl" : "ltr",
  );

  // Read through the page: the browser replaces a kept connection that the server has just closed.
  const overviewRead = await page.evaluate(async (path) => {
    const response = await fetch(path);
    return { ok: response.ok, body: await response.json() };
  }, overviewPath);
  expect(overviewRead.ok).toBe(true);
  const overview = overviewRead.body as PlatformOverview;
  let current = overview.workers.find(
    ({ worker_key }) => worker_key === worker,
  )!;
  const version = Number(current.version);
  const writes: { body: unknown; key: string }[] = [];
  // Overview reloads, keyed by how many worker writes the server had seen.
  const refreshes: number[] = [];
  await page.route(`**${overviewPath}`, (route) => {
    refreshes[writes.length] = (refreshes[writes.length] ?? 0) + 1;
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
      return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
    }
    if (writes.length === 2) {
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
  const failed = page.getByText(t("platform.feedback.failed"), { exact: true });
  const conflict = page.getByText(t("platform.feedback.conflict"), {
    exact: true,
  });
  const accepted = page.getByText(t("platform.feedback.accepted"), {
    exact: true,
  });
  await openPlatformPlace(page, "capacity");
  await drain.click();
  for (const status of [503, 409, 200]) {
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
    if (status === 503) {
      await expect(dialog.getByRole("alert")).toHaveText(
        t("platform.feedback.failed"),
      );
      await expect(conflict).toHaveCount(0);
      await expect(dialog).toBeVisible();
    }
    if (status === 409) {
      await expect(dialog.getByRole("alert")).toHaveText(
        t("platform.feedback.conflict"),
      );
      await expect(failed).toHaveCount(0);
      await expect
        .poll(() => refreshes[2] ?? 0, {
          message: "A stale worker write refreshes the overview",
        })
        .toBeGreaterThan(0);
      const capacity = t("operator.workers.inUse", {
        used: formatNumber(0, locale),
        capacity: formatNumber(12, locale),
      });
      await expect(
        page
          .getByRole("main")
          .locator("#capacity")
          .getByText(capacity, { exact: true }),
      ).toBeVisible();
      await expect(accepted).toHaveCount(0);
      await expect(dialog).toBeVisible();
    }
  }
  const key = expect.stringMatching(/^[0-9a-f-]{36}$/u);
  expect(writes).toEqual([
    { body: submitted, key },
    { body: submitted, key },
    { body: { ...submitted, version: version + 1 }, key },
  ]);
  // A lost response replays its key; a stale write retries under a new one.
  expect(writes[1].key).toBe(writes[0].key);
  expect(writes[2].key).not.toBe(writes[1].key);
  // A plain failure leaves the overview alone.
  expect(refreshes[1]).toBeUndefined();
  await expect(dialog).toHaveCount(0);
  await expect(
    page
      .getByRole("main")
      .getByText(t("platform.feedback.accepted"), { exact: true }),
  ).toBeVisible();
  await expect(conflict).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: t("platform.workers.reactivateLabel", { worker }),
      exact: true,
    }),
  ).toBeVisible();
});
