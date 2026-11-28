import { expect, test } from "@playwright/test";
import type {
  PlatformOverview,
  TenantOperation,
} from "../../app/platform/platform-types";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const t = createTranslator(getMessages(locale));
const platformUrl = process.env.WASALX_E2E_PLATFORM_URL;
const state = process.env.WASALX_E2E_PLATFORM_STORAGE_STATE;
const tenantName = process.env.WASALX_E2E_PLATFORM_TENANT_NAME;
const worker = process.env.WASALX_E2E_PLATFORM_WORKER_KEY ?? "";
const ready = Boolean(
  platformUrl &&
  state &&
  tenantName &&
  worker &&
  process.env.WASALX_E2E_REUSE_SERVER === "1",
);
const api = "/api/platform-console";
const createdAt = "2026-11-28T12:00:00.000Z";

test.use({ storageState: state ?? { cookies: [], origins: [] } });
test.skip(!ready, "Requires the hosted signed-in platform fixture");

test.beforeEach(async ({ page }) => {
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
  await expect(page.getByText(tenantName!, { exact: true })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    locale === "ar" ? "rtl" : "ltr",
  );
});

test("tenant search shows an empty list and retries a failed cursor page without duplicates", async ({
  page,
}) => {
  const tenants: TenantOperation[] = Array.from({ length: 51 }, (_, index) => ({
    tenant_id: `73000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    name: `Fixture workspace ${index + 1}`,
    slug: `fixture-workspace-${index + 1}`,
    tenant_state: "ACTIVE",
    created_at: createdAt,
    updated_at: createdAt,
  }));
  const cursor = "fixture-next-page";
  const reads: string[][] = [];
  let failNextPage = true;
  await page.route(
    (url) => url.pathname === `${api}/operations/tenants`,
    (route) => {
      const params = new URL(route.request().url()).searchParams;
      const query = params.get("query") ?? "";
      const after = params.get("cursor") ?? "";
      if (!["Fixture", "No matching workspace"].includes(query))
        return route.fallback();
      reads.push([params.get("limit") ?? "", query, after]);
      if (query === "No matching workspace")
        return route.fulfill({ json: { items: [], limit: 50 } });
      if (!after)
        return route.fulfill({
          json: { items: tenants.slice(0, 50), next_cursor: cursor, limit: 50 },
        });
      if (failNextPage) {
        failNextPage = false;
        return route.fulfill({
          status: 503,
          json: { code: "SERVICE_UNAVAILABLE" },
        });
      }
      return route.fulfill({ json: { items: tenants.slice(49), limit: 50 } });
    },
  );

  const section = page.locator("#tenants");
  const rows = section.getByRole("table").getByRole("row");
  const search = section.getByRole("textbox", {
    name: t("platform.tenants.searchLabel"),
  });
  const empty = section.getByText(t("platform.tenants.empty"), { exact: true });
  const more = section.getByRole("button", {
    name: t("platform.tenants.loadMore"),
    exact: true,
  });
  await search.fill("No matching workspace");
  await expect(empty).toBeVisible();
  await expect(rows).toHaveCount(1);
  await search.fill("Fixture");
  await expect(rows).toHaveCount(51);
  await more.click();
  const alert = section.getByRole("alert");
  await expect(alert).toContainText(t("platform.tenants.loadFailed"));
  await expect(rows).toHaveCount(51);
  await alert
    .getByRole("button", { name: t("platform.error.retry"), exact: true })
    .click();
  await expect(more).toBeEnabled();
  await more.click();
  await expect(rows).toHaveCount(52);
  await expect(
    section.getByText("Fixture workspace 51", { exact: true }),
  ).toBeVisible();
  await expect(
    section.getByText("Fixture workspace 50", { exact: true }),
  ).toHaveCount(1);
  await expect(more).toHaveCount(0);
  expect(reads).toEqual([
    ["50", "No matching workspace", ""],
    ["50", "Fixture", ""],
    ["50", "Fixture", cursor],
    ["50", "Fixture", ""],
    ["50", "Fixture", cursor],
  ]);
});

test("workspace creation enforces name limits and distinguishes accepted and rejected writes", async ({
  page,
}) => {
  const writes: unknown[] = [];
  await page.route(`**${api}/tenants`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();
    writes.push(body);
    return body.slug === "fixture-rejected"
      ? route.fulfill({ status: 409, json: { code: "CONFLICT" } })
      : route.fulfill({ status: 202, json: { ok: true } });
  });

  const open = page.getByRole("button", {
    name: t("platform.actions.newWorkspace"),
    exact: true,
  });
  const dialog = page.getByRole("dialog", {
    name: t("platform.dialog.workspace.title"),
  });
  const name = dialog.getByRole("textbox", {
    name: t("platform.form.workspaceName"),
    exact: true,
  });
  const slug = dialog.getByRole("textbox", {
    name: t("platform.form.slug"),
    exact: true,
  });
  const submit = dialog.getByRole("button", {
    name: t("platform.actions.startProvisioning"),
    exact: true,
  });
  const workspace = {
    name: "Fixture workspace",
    slug: "fixture-workspace",
    retentionDays: 90,
    owner: {
      oidcSubject: "fixture-workspace-owner",
      email: "owner@example.test",
      displayName: "Fixture Owner",
    },
    deployment: {
      region: "sa-riyadh-1",
      resourceProfile: "small",
      zammadVersion: "7.1.3",
    },
  };
  for (const rejected of [false, true]) {
    await open.click();
    await slug.fill(rejected ? "fixture-rejected" : workspace.slug);
    await dialog
      .getByRole("textbox", { name: t("platform.form.ownerName"), exact: true })
      .fill(workspace.owner.displayName);
    await dialog
      .getByRole("textbox", {
        name: t("platform.form.ownerEmail"),
        exact: true,
      })
      .fill(workspace.owner.email);
    await dialog
      .getByRole("textbox", { name: t("platform.form.ownerOidc"), exact: true })
      .fill(workspace.owner.oidcSubject);
    if (!rejected) {
      await name.pressSequentially("W");
      await submit.click();
      expect(
        await name.evaluate(
          (input: HTMLInputElement) => input.validity.tooShort,
        ),
      ).toBe(true);
      await expect(dialog).toBeVisible();
      expect(writes).toEqual([]);

      await name.clear();
      await name.focus();
      // Chromium discards characters beyond maxlength before form submission.
      await page.keyboard.insertText("W".repeat(121));
      await expect(name).toHaveValue("W".repeat(120));
      expect(writes).toEqual([]);
    }
    await name.fill(workspace.name);
    await submit.click();

    if (!rejected) {
      await expect(dialog).toHaveCount(0);
      await expect(
        page
          .getByRole("status")
          .filter({ hasText: t("platform.feedback.accepted") }),
      ).toBeVisible();
      expect(writes).toEqual([workspace]);
    } else {
      await expect(dialog.getByRole("alert")).toHaveText(
        t("platform.feedback.failed"),
      );
      await expect(
        page.getByText(t("platform.feedback.accepted"), { exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByText(t("platform.feedback.acceptedRefreshFailed"), {
          exact: true,
        }),
      ).toHaveCount(0);
      expect(writes).toEqual([
        workspace,
        { ...workspace, slug: "fixture-rejected" },
      ]);
    }
  }
});

test("worker drain and reactivate send current versions and refresh a stale write", async ({
  page,
}) => {
  const overviewResponse = await page.request.get(`${api}/operations/overview`);
  expect(overviewResponse.ok()).toBe(true);
  const overview = (await overviewResponse.json()) as PlatformOverview;
  const seeded = overview.workers.find(
    ({ worker_key }) => worker_key === worker,
  )!;
  let current = seeded;
  let conflicted = false;
  let conflictRefreshes = 0;
  const writes: unknown[] = [];
  await page.route(`**${api}/operations/overview`, (route) => {
    if (conflicted) conflictRefreshes++;
    return route.fulfill({ json: { ...overview, workers: [current] } });
  });
  await page.route(`**${api}/waha-workers/${worker}/mode`, (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    writes.push(route.request().postDataJSON());
    if (writes.length === 3) {
      conflicted = true;
      current = { ...current, lifecycle_state: "DRAINING", version: 10 };
      return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
    }
    current = {
      ...current,
      lifecycle_state: writes.length === 1 ? "DRAINING" : "ACTIVE",
      version: Number(current.version) + 1,
    };
    return route.fulfill({ json: { ok: true } });
  });

  const drain = page.getByRole("button", {
    name: t("platform.workers.drainLabel", { worker }),
    exact: true,
  });
  const reactivate = page.getByRole("button", {
    name: t("platform.workers.reactivateLabel", { worker }),
    exact: true,
  });
  const dialog = page.getByRole("dialog");
  const reason = "Fixture worker maintenance";
  for (const [action, status] of [
    ["drain", 200],
    ["reactivate", 200],
    ["drain", 409],
  ] as const) {
    await (action === "drain" ? drain : reactivate).click();
    await dialog
      .getByRole("textbox", {
        name: t("platform.form.operationalReason"),
        exact: true,
      })
      .fill(reason);
    const [response] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
          `${api}/waha-workers/${worker}/mode`,
      ),
      dialog
        .getByRole("button", {
          name: t(
            action === "drain"
              ? "platform.actions.beginDrain"
              : "platform.actions.reactivateWorker",
          ),
          exact: true,
        })
        .click(),
    ]);
    expect(response.status()).toBe(status);
    // Successful writes close the dialog once and display the new action after refresh.
    if (status === 200) {
      await expect(dialog).toHaveCount(0);
      await expect(action === "drain" ? reactivate : drain).toBeVisible();
    }
  }
  expect(writes).toEqual([
    { version: 7, lifecycleState: "DRAINING", rolloutMode: "STABLE", reason },
    { version: 8, lifecycleState: "ACTIVE", rolloutMode: "STABLE", reason },
    { version: 9, lifecycleState: "DRAINING", rolloutMode: "STABLE", reason },
  ]);
  await expect(
    page.getByText(t("platform.feedback.accepted"), { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText(t("platform.feedback.acceptedRefreshFailed"), {
      exact: true,
    }),
  ).toHaveCount(0);
  await Promise.all([
    expect
      .soft(
        page.getByText(t("common.errors.conflict"), { exact: true }).first(),
      )
      .toBeVisible(),
    expect
      .poll(() => conflictRefreshes, {
        message: "A stale worker write refreshes the overview",
      })
      .toBeGreaterThan(0),
  ]);
  await expect(
    page
      .locator("#capacity")
      .getByText(t("platform.states.draining"), { exact: true }),
  ).toBeVisible();
});
