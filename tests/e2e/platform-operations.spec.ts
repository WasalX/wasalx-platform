import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import type { PlatformSetting } from "@wasalx/core/platform-settings";
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import type {
  PlatformHealth,
  PlatformOverview,
  PlatformSupportQueue,
  TenantOperation,
  WorkspaceClosure,
} from "../../app/platform/platform-types";
import { formatCurrency, formatDuration, formatNativeDateValue, formatNumber } from "../../lib/i18n/format";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { expectInterfaceFont, expectTableKeyCellsOnScreen } from "./design-evidence.fixture";
import { computedContrast, tokenColor } from "./control-contrast";
import { journeyCapturePath } from "./journey-captures.mjs";
import { captureViewport } from "./viewport-capture";
import { captureTableAtTablet } from "./tablet-table-capture";
import { frameDateFields } from "./native-date-frame";
import {
  openPlatformAccount,
  openPlatformPlace,
  openPlatformWorkspace,
} from "../support/platform-console.mjs";
import { requireSignedOperatorFixture } from "./fixture-prerequisites.mjs";
import { expectAxeClean } from "../helpers/axe";
import { expectFieldError } from "./field-errors";
import { expectNameStartsWithLabel } from "./label-in-name";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const t = createTranslator(getMessages(locale));
const platformUrl = process.env.WASALX_E2E_PLATFORM_URL;
const tenantName = process.env.WASALX_E2E_PLATFORM_TENANT_NAME;
const worker = process.env.WASALX_E2E_PLATFORM_WORKER_KEY ?? "";
const api = "/api/platform-console";
const createdAt = "2026-11-28T12:00:00.000Z";

test.beforeAll(() =>
  requireSignedOperatorFixture({
    tenantId: true,
    tenantName: true,
    worker: true,
  }),
);

test.beforeEach(async ({ page }) => {
  await page.context().addCookies([
    {
      name: "wasalx_locale",
      value: locale,
      url: new URL(platformUrl!).origin,
    },
  ]);
  // The hosted fixture seeds rows at the real time, so the page clock starts there too.
  await page.clock.install();
  await page.goto(platformUrl!);
  await expect(
    page.getByRole("cell", { name: tenantName!, exact: true }),
  ).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    locale === "ar" ? "rtl" : "ltr",
  );
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
});

test("health reads the signed queue matrix and recovers from an unavailable snapshot", async ({ page }) => {
  const path = `${api}/operations/health`;
  const health = page.locator("#health");
  const table = health.getByRole("table");
  const snapshot = page.waitForResponse((response) => new URL(response.url()).pathname === path);
  await openPlatformPlace(page, "health");
  const response = await snapshot;
  expect(response.status()).toBe(200);
  const result: PlatformHealth = await response.json();
  expect(result.version).toBe("v1");
  expect(result.services.map(({ service }) => service).sort()).toEqual([
    "connection", "delivery", "inbound", "notification_email", "privacy",
  ]);
  await expect(table.getByRole("rowheader")).toHaveCount(5);
  for (const key of ["connection", "delivery", "inbound", "notification_email", "privacy"] as const) {
    await expect(table.getByRole("rowheader", { name: t(`operator.health.${key}`), exact: true })).toBeVisible();
  }

  await openPlatformPlace(page, "tenants");
  await expect(health).toHaveCount(0);
  const tenant_id = "73000000-0000-4000-8000-000000000001";
  const queue = { queue_depth: 1, oldest_job_age_seconds: -30, lease_age_seconds: 0, dlq_count: 0, failure_rate: 0.125 };
  const fixture: PlatformHealth = {
    ...result,
    services: [
      { ...queue, service: "delivery", status: "operational" },
      { ...queue, service: "inbound", status: "degraded", oldest_job_age_seconds: 901 },
      { ...queue, service: "privacy", status: "NOT_ACTIVE" },
    ],
    degraded_connectors: ["DEGRADED", "ACTION_REQUIRED", "FAILED"].map((state, index) => ({
      tenant_id, connection_id: `74000000-0000-4000-8000-00000000000${index}`, state,
    })),
    provisioning_failures: [{ tenant_id, status: "FAILED_RETRYABLE", updated_at: createdAt }],
  };
  let reads = 0;
  await page.route(`**${path}`, (route) => ++reads === 1
    ? route.fulfill({ status: 503, json: { code: "SERVICE_UNAVAILABLE" } })
    : route.fulfill({ json: fixture }));
  await openPlatformPlace(page, "health");
  const error = health.getByRole("alert");
  await expect(error).toContainText(t("operator.health.loadFailed"));
  await expect(health.getByRole("status")).toHaveCount(0);
  await expect(table).toHaveCount(0);
  await error.getByRole("button", { name: t("platform.error.retry") }).click();
  await expect(table).toBeVisible();
  await expect(error).toHaveCount(0);
  await expect(health.getByRole("region")).toBeFocused();
  expect(reads).toBe(2);

  const rows = table.locator("tbody tr");
  await expect(rows.nth(0).locator("[data-hue=teal]")).toHaveText(t("platform.states.operational"));
  await expect(rows.nth(0).locator("td").nth(2)).toHaveText(formatDuration(0, locale));
  await expect(rows.nth(0).locator("td").nth(3)).toHaveText(formatNumber(0.125, locale, { style: "percent", maximumFractionDigits: 1 }));
  await expect(rows.nth(1).locator("[data-hue=amber]")).toHaveText(t("platform.states.degraded"));
  await expect(rows.nth(2).locator("[data-hue=amber]")).toHaveText(t("platform.states.unavailable"));
  await expect(health).not.toContainText("NOT_ACTIVE");
  await expect(health.locator("p [data-hue=amber]")).toHaveText([
    t("platform.states.degraded"), t("platform.states.action_required"),
  ]);
  await expect(health.locator("p [data-hue=coral]")).toHaveText([
    t("platform.states.failed"), t("platform.states.failed_retryable"),
  ]);
});

test("registry refreshes a conflicted setting before the next save", async ({ page }) => {
  const path = `${api}/settings/registry`;
  const key = "notification_defaults" as const;
  const current = await page.evaluate(async ({ path, key }) => {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`Registry read failed (${response.status})`);
    const { items } = await response.json() as { items: PlatformSetting[] };
    const setting = items.find((item) => item.key === key);
    if (setting?.key !== key) throw new Error("Missing registry setting");
    return setting;
  }, { path, key });
  expect(current).toMatchObject({ key, version: expect.any(Number) });
  // Only the initial display is out of sync. Both writes and the refresh use the signed operator API.
  const mismatch = current.version + 1;
  await page.route(`**${path}`, (route) => route.fulfill({
    json: { items: [{ ...current, version: mismatch }] },
  }), { times: 1 });
  // The paused fixture clock holds React's Suspense timer for the lazy Settings screen.
  await page.clock.resume();
  await openPlatformPlace(page, "settings");
  const registry = page.getByRole("region", { name: t("platformSettings.registry.title"), exact: true });
  await expect(registry).toBeVisible();
  await registry.getByRole("button", {
    name: t("platformSettings.actionFor", {
      action: t("platformSettings.change"),
      name: t("platformSettings.registry.notification_defaults.title"),
    }),
    exact: true,
  }).click();
  const email = registry.getByRole("checkbox", { name: t("platformSettings.registry.field.email") });
  const save = registry.getByRole("button", { name: t("platformSettings.save"), exact: true });
  await email.click();
  const submit = async () => {
    const response = page.waitForResponse((result) =>
      new URL(result.url()).pathname === `${path}/${key}` && result.request().method() === "PUT",
    );
    await save.click();
    return response;
  };
  const refresh = page.waitForResponse((result) =>
    new URL(result.url()).pathname === path && result.request().method() === "GET",
  );
  const conflict = await submit();
  expect(conflict.status()).toBe(409);
  expect(conflict.request().postDataJSON()).toEqual({
    expectedVersion: mismatch, value: { ...current.value, email: !current.value.email },
  });
  await expect(registry.getByRole("alert")).toHaveText(t("platformSettings.changed"));
  const refreshed = await refresh;
  expect(refreshed.status()).toBe(200);
  expect((await refreshed.json()).items).toContainEqual(current);
  await expect(email).toBeChecked({ checked: current.value.email });
  // A no-op save verifies the current version without changing other operator journeys.
  const saved = await submit();
  expect(saved.status()).toBe(200);
  expect(saved.request().postDataJSON()).toEqual({ expectedVersion: current.version, value: current.value });
  await expect(registry.getByRole("status")).toHaveText(t("platformSettings.saved"));
  await expect(email).toHaveCount(0);
});

test("tenant search retries a failed cursor and reaches workspace 201 without duplicates", async ({
  page,
}) => {
  const tenants: TenantOperation[] = Array.from(
    { length: 201 },
    (_, index) => ({
      tenant_id: `73000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      name: `Fixture workspace ${index + 1}`,
      slug: `fixture-workspace-${index + 1}`,
      tenant_state: "ACTIVE",
      created_at: createdAt,
      updated_at: createdAt,
    }),
  );
  const cursors = [
    "fixture-page-2",
    "fixture-page-3",
    "fixture-page-4",
    "fixture-page-5",
  ];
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
      const index = after ? cursors.indexOf(after) + 1 : 0;
      expect(Boolean(index)).toBe(Boolean(after));
      if (index === 1 && failNextPage) {
        failNextPage = false;
        return route.fulfill({
          status: 503,
          json: { code: "SERVICE_UNAVAILABLE" },
        });
      }
      const start = index * 50;
      return route.fulfill({
        json: {
          items: tenants.slice(index === 1 ? start - 1 : start, start + 50),
          next_cursor: cursors[index],
          limit: 50,
        },
      });
    },
  );

  const section = page.getByRole("main").locator("#tenants");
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
  await page.clock.runFor(300);
  await expect(empty).toBeVisible();
  await expect(rows).toHaveCount(1);
  await search.fill("Fixture");
  await page.clock.runFor(300);
  await expect(rows).toHaveCount(51);
  await more.click();
  const alert = section.getByRole("alert");
  await expect(alert).toContainText(t("platform.tenants.loadFailed"));
  await expect(rows).toHaveCount(51);
  await alert
    .getByRole("button", { name: t("platform.error.retry"), exact: true })
    .click();
  await expect(more).toBeEnabled();
  for (const count of [101, 151, 201, 202]) {
    await more.click();
    await expect(rows).toHaveCount(count);
  }
  await expect(
    section.getByText("Fixture workspace 201", { exact: true }),
  ).toBeVisible();
  await expect(
    section.getByText("Fixture workspace 50", { exact: true }),
  ).toHaveCount(1);
  await expect(more).toHaveCount(0);
  expect(reads).toEqual([
    ["50", "No matching workspace", ""],
    ["50", "Fixture", ""],
    ["50", "Fixture", cursors[0]],
    ["50", "Fixture", ""],
    ...cursors.map((cursor) => ["50", "Fixture", cursor]),
  ]);
});

test("workspace creation enforces name limits and distinguishes accepted and rejected writes", async ({
  page,
}, info) => {
  const writes: unknown[] = [];
  const options = {
    zammadVersions: ["9.1.0", "9.0.2"],
    resourceProfiles: ["small", "medium", "large"],
    regions: ["fixture-region-1", "fixture-region-2"],
  };
  let optionReads = 0;
  await page.route(`**${api}/tenants/deployment-options`, (route) =>
    ++optionReads === 1
      ? route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } })
      : route.fulfill({ json: options }),
  );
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
  const next = dialog.getByRole("button", {
    name: t("operator.new.next"),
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
      email: "owner@example.test",
      displayName: "Fixture Owner",
    },
    deployment: {
      region: "fixture-region-2",
      resourceProfile: "small",
      zammadVersion: "9.1.0",
    },
  };
  const ownerId = dialog.getByRole("textbox", {
    name: t("platform.form.ownerOidc"),
    exact: true,
  });
  for (const theme of ["dark", "light"] as const) {
    await setPlatformTheme(page, theme);
    await open.click();
    await dialog.getByRole("textbox", { name: t("platform.form.ownerName"), exact: true }).fill(workspace.owner.displayName);
    await dialog.getByRole("textbox", { name: t("platform.form.ownerEmail"), exact: true }).fill(workspace.owner.email);
    await capturePlatformState(page, info, "platform-workspace-creation", theme, dialog);
    await discardPlatformDialog(dialog);
    await expect(dialog).toHaveCount(0);
  }
  // The capture pass intentionally opens the same form before the
  // rejection-path assertions. Restore the first-read failure so the
  // original retry journey still exercises its unavailable-options branch.
  optionReads = 0;
  for (const rejected of [false, true]) {
    await open.click();
    await dialog
      .getByRole("textbox", { name: t("platform.form.ownerName"), exact: true })
      .fill(workspace.owner.displayName);
    await dialog
      .getByRole("textbox", {
        name: t("platform.form.ownerEmail"),
        exact: true,
      })
      .fill(workspace.owner.email);
    if (!rejected) {
      await name.pressSequentially("W");
      await next.click();
      expect(
        await name.evaluate(
          (input: HTMLInputElement) => input.validity.tooShort,
        ),
      ).toBe(true);
      await expect(name).toBeVisible();
      await expect(submit).toHaveCount(0);
      expect(writes).toEqual([]);

      await name.clear();
      await name.focus();
      // Chromium discards characters beyond maxlength before form submission.
      await page.keyboard.insertText("W".repeat(121));
      await expect(name).toHaveValue("W".repeat(120));
      expect(writes).toEqual([]);
    }
    await name.fill(workspace.name);
    await next.click();
    // The second step takes focus, and going back keeps what was typed.
    await expect(slug).toBeFocused();
    await dialog
      .getByRole("button", { name: t("operator.new.back"), exact: true })
      .click();
    await expect(name).toHaveValue(workspace.name);
    await next.click();
    await slug.fill(rejected ? "fixture-rejected" : workspace.slug);
    await expect(ownerId).toHaveCount(0);
    const region = dialog.getByRole("combobox", {
      name: t("platform.form.region"),
      exact: true,
    });
    if (!rejected) {
      await expect(dialog.getByRole("alert")).toContainText(
        t("operator.new.optionsFailed"),
      );
      await expect(submit).toBeDisabled();
      await dialog
        .getByRole("button", { name: t("platform.error.retry"), exact: true })
        .click();
      await expect(slug).toHaveValue(workspace.slug);
    }
    await expect(region.getByRole("option")).toHaveText(options.regions);
    await region.selectOption(workspace.deployment.region);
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

test("workspace creation asks for a sign-in ID only when accounts cannot be created", async ({
  page,
}) => {
  const owners: unknown[] = [];
  await page.route(`**${api}/tenants/deployment-options`, (route) =>
    route.fulfill({
      json: {
        zammadVersions: ["9.1.0"],
        resourceProfiles: ["small"],
        regions: ["fixture-region-1"],
      },
    }),
  );
  await page.route(`**${api}/tenants`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { owner } = route.request().postDataJSON();
    owners.push(owner);
    return owner.oidcSubject
      ? route.fulfill({ status: 202, json: { ok: true } })
      : route.fulfill({ status: 422, json: { code: "OWNER_ID_REQUIRED" } });
  });
  await page
    .getByRole("button", { name: t("platform.actions.newWorkspace"), exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  const field = (name: Parameters<typeof t>[0]) =>
    dialog.getByRole("textbox", { name: t(name), exact: true });
  const submit = dialog.getByRole("button", {
    name: t("platform.actions.startProvisioning"),
    exact: true,
  });
  await field("platform.form.workspaceName").fill("Fixture workspace");
  await field("platform.form.ownerName").fill("Fixture Owner");
  await field("platform.form.ownerEmail").fill("owner@example.test");
  await dialog
    .getByRole("button", { name: t("operator.new.next"), exact: true })
    .click();
  await field("platform.form.slug").fill("fixture-workspace");
  await submit.click();
  await expect(dialog.getByRole("alert")).toHaveText(t("operator.owner.idRequired"));
  await field("platform.form.ownerOidc").fill("fixture-owner-id");
  await submit.click();
  await expect(dialog).toHaveCount(0);
  const owner = { email: "owner@example.test", displayName: "Fixture Owner" };
  expect(owners).toEqual([owner, { ...owner, oidcSubject: "fixture-owner-id" }]);
});

test("storage retry is available only when ready and targets one closure version", async ({ page }) => {
  const path = `${api}/tenants/${process.env.WASALX_E2E_PLATFORM_TENANT_ID}/closure`;
  let ready = false;
  const blocked: WorkspaceClosure = {
    id: "73000000-0000-4000-8000-000000002223",
    state: "STORAGE_REMOVAL_BLOCKED",
    attention: "STORAGE_REMOVAL_BLOCKED",
    storage_removal: false,
    grace_days: 7,
    reason: "Contract ended",
    created_at: createdAt,
    version: "5",
    can_retry: false,
    can_cancel: false,
  };
  await page.route(`**${path}`, (route) =>
    route.fulfill({ json: { closure: { ...blocked, storage_removal_ready: ready, can_retry: ready } } }),
  );
  const writes: unknown[] = [];
  await page.route(`**${path}/retry`, (route) => {
    writes.push([route.request().method(), route.request().postDataJSON()]);
    return route.fulfill({ json: { closure: {
      ...blocked, state: "REMOVING", attention: null, version: 6, storage_removal: true,
    } } });
  });
  const openClosure = async () => {
    const read = page.waitForResponse((response) =>
      new URL(response.url()).pathname === path && response.request().method() === "GET",
    );
    await openPlatformWorkspace(page, tenantName!);
    expect((await read).status()).toBe(200);
  };
  // The closure GET can finish while React's lazy progress panel is still waiting on its Suspense timer.
  await page.clock.resume();
  await openClosure();
  const panel = page.getByRole("region", { name: t("operator.closing.title"), exact: true });
  await expect(panel.getByRole("alert")).toHaveText(t("operator.closing.attention.STORAGE_REMOVAL_BLOCKED"));
  await expect(panel.getByRole("button")).toHaveCount(0);
  await expect(panel.locator('[data-progress="done"]')).toHaveCount(4);
  await expect(panel.locator('[data-progress="failed"]')).toContainText(t("operator.closing.step.REMOVING"));

  await openPlatformPlace(page, "tenants");
  await expect(panel).toHaveCount(0);
  ready = true;
  await openClosure();
  await expect(panel.getByRole("alert")).toHaveText(t("operator.closing.storageReady"));
  expect(writes).toEqual([]);
  const retry = panel.getByRole("button", { name: t("operator.closing.retryStorage"), exact: true });
  await retry.click();
  await expect(panel.locator('[data-progress="current"]')).toContainText(t("operator.closing.step.REMOVING"));
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  expect(writes).toEqual([["POST", { expectedVersion: 5 }]]);
});

test("a workspace shows its first owner's invitation and sends it again once per request", async ({
  page,
}) => {
  const keys: (string | undefined)[] = [];
  const invitation = {
    email: "owner@example.test",
    display_name: "Fixture Owner",
    state: "EXPIRED",
    expires_at: createdAt,
    delivery_state: "FAILED_TERMINAL",
    workspace_active: true,
  };
  await page.route(`**${api}/tenants/*/owner-invitation`, (route) =>
    route.fulfill({
      json: {
        invitation:
          keys.length < 2
            ? invitation
            : { ...invitation, state: "PENDING", delivery_state: "PENDING" },
      },
    }),
  );
  await page.route(`**${api}/tenants/*/owner-invitation/resend`, (route) => {
    keys.push(route.request().headers()["idempotency-key"]);
    return keys.length === 1
      ? route.fulfill({ status: 503, json: {} })
      : route.fulfill({ status: 202, json: { accepted: true } });
  });
  await openPlatformWorkspace(page, tenantName!);
  const panel = page.getByRole("region", { name: t("operator.owner.title"), exact: true });
  await expect(panel).toContainText(invitation.email);
  await expect(panel.getByRole("status")).toHaveText(t("operator.owner.expired"));
  const resend = panel.getByRole("button", { name: t("operator.owner.resend"), exact: true });
  await resend.click();
  await expect(panel.getByRole("alert")).toHaveText(t("operator.owner.sendFailed"));
  await resend.click();
  await expect(panel.getByRole("status")).toHaveText(t("operator.owner.sending"));
  await expect(panel.getByRole("alert")).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

test("worker drain and reactivate send current versions and keep a rejected write open", async ({ page }, info) => {
    const overviewResponse = await page.request.get(
      `${api}/operations/overview`,
    );
    expect(overviewResponse.ok()).toBe(true);
    const overview = (await overviewResponse.json()) as PlatformOverview;
    const seeded = overview.workers.find(
      ({ worker_key }) => worker_key === worker,
    )!;
    let current = seeded;
    const writes: unknown[] = [];
    let capturePass = false;
    await page.route(`**${api}/operations/overview`, (route) =>
      route.fulfill({ json: { ...overview, workers: [current] } }),
    );
    await page.route(`**${api}/waha-workers/${worker}/mode`, (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      const body = route.request().postDataJSON();
      if (capturePass) {
        current = {
          ...current,
          lifecycle_state: body.lifecycleState,
          version: Number(current.version) + 1,
        };
        return route.fulfill({ json: { ok: true } });
      }
      writes.push(body);
      if (writes.length === 3) {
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

    const main = page.getByRole("main");
    const capacity = main.locator("#capacity");
    const drain = capacity.getByRole("button", {
      name: t("platform.workers.drainLabel", { worker }),
      exact: true,
    });
    const reactivate = capacity.getByRole("button", {
      name: t("platform.workers.reactivateLabel", { worker }),
      exact: true,
    });
    const dialog = page.getByRole("dialog");
    const reason = "Fixture worker maintenance";
    capturePass = true;
    for (const theme of ["dark", "light"] as const) {
      await setPlatformTheme(page, theme);
      current = { ...seeded, lifecycle_state: "ACTIVE" };
      await gotoPlatform(page, `worker-${theme}-active`);
      await expect(page.getByRole("cell", { name: tenantName!, exact: true })).toBeVisible();
      await openPlatformPlace(page, "capacity");
      await drain.click();
      await expect(dialog).toBeVisible();
      await capturePlatformState(page, info, "platform-worker-mode", theme, dialog);
      await dialog.getByRole("textbox", { name: t("platform.form.operationalReason"), exact: true }).fill(reason);
      await dialog.getByRole("button", { name: t("platform.actions.beginDrain"), exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(reactivate).toBeVisible();
      await reactivate.click();
      await expect(dialog).toBeVisible();
      await capturePlatformState(page, info, "platform-worker-reactivate", theme, dialog);
      await dialog.getByRole("button", { name: t("platform.actions.cancel"), exact: true }).click();
      await expect(dialog).toHaveCount(0);
    }
    capturePass = false;
    writes.length = 0;
    current = seeded;
    await gotoPlatform(page, "worker-final");
    await expect(page.getByRole("cell", { name: tenantName!, exact: true })).toBeVisible();
    await openPlatformPlace(page, "capacity");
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
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("alert")).toHaveText(
      t("platform.feedback.conflict"),
    );
    await expect(
      dialog.getByRole("button", {
        name: t("platform.actions.beginDrain"),
        exact: true,
      }),
    ).toBeEnabled();
    // The reload shows the concurrent drain, but the open dialog never turns into Reactivate.
    await expect(
      dialog.getByRole("button", {
        name: t("platform.actions.reactivateWorker"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      main
        .or(dialog)
        .getByText(t("platform.feedback.accepted"), { exact: true }),
    ).toHaveCount(0);
    await expect(
      main.or(dialog).getByText(t("platform.feedback.acceptedRefreshFailed"), {
        exact: true,
      }),
    ).toHaveCount(0);
  },
);

test("a support creation conflict directs the operator to review existing access", async ({
  page,
}, info) => {
  await page.route(`**${api}/support-access`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
  });

  const dialog = page.getByRole("dialog", {
    name: t("platform.dialog.support.title"),
  });
  for (const theme of ["dark", "light"] as const) {
    await setPlatformTheme(page, theme);
    await openPlatformPlace(page, "support");
    await page.getByRole("button", {
      name: t("platform.support.newRequest"),
      exact: true,
    }).click();
    await dialog.getByRole("combobox", { name: t("platform.form.workspace") }).selectOption(process.env.WASALX_E2E_PLATFORM_TENANT_ID!);
    await dialog.getByRole("textbox", { name: t("platform.form.operationalReason") }).fill("Fixture support request");
    await dialog.getByRole("button", {
      name: t("platform.actions.sendRequest"),
      exact: true,
    }).click();
    const alert = dialog.getByRole("alert");
    await expect(alert).toHaveText(t("platform.feedback.supportRequestConflict"));
    await capturePlatformState(page, info, "platform-support-creation-conflict", theme, alert, dialog);
    await discardPlatformDialog(dialog);
    await expect(dialog).toHaveCount(0);
  }
});

function pendingSupportRequest(id: string): PlatformSupportQueue["items"][number] {
  return {
    id,
    tenant_id: process.env.WASALX_E2E_PLATFORM_TENANT_ID!,
    tenant_name: tenantName!,
    state: "PENDING",
    scope: "OPERATIONAL_METADATA",
    is_requester: true,
    reason: "Fixture support request",
    requested_duration_seconds: 900,
    requested_at: createdAt,
    request_expires_at: "2026-11-29T12:00:00.000Z",
    version: 1,
  };
}

// Managers load the paginated queue on entry. Leave the overview unseeded
// so its temporary fallback cannot satisfy a queue assertion.
async function seedSupportQueue(page: Page, current: () => PlatformSupportQueue["items"][number]) {
  const overviewResponse = await page.request.get(`${api}/operations/overview`);
  expect(overviewResponse.ok()).toBe(true);
  await page.route(
    (url) => url.pathname === `${api}/support-access`,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      await expect(response).toBeOK();
      return route.fulfill({
        response,
        json: { items: [current()], next_cursor: null } satisfies PlatformSupportQueue,
      });
    },
  );
}

test("a support cancellation conflict reloads the open request", async ({
  page,
}, info) => {
  const request = pendingSupportRequest("73000000-0000-4000-8000-000000000098");
  const changed = { ...request, state: "CANCELLED", version: 2 };
  let conflicted = false;
  await seedSupportQueue(page, () => conflicted ? changed : request);
  await page.route(`**${api}/support-access/${request.id}`, (route) =>
    route.fulfill({ json: conflicted ? changed : request }),
  );
  await page.route(`**${api}/support-access/${request.id}/cancel`, (route) => {
    conflicted = true;
    return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
  });

  const drawer = page.getByRole("dialog", { name: tenantName!, exact: true });
  const cancel = drawer.getByRole("button", {
    name: t("platform.actions.cancelSupport"),
    exact: true,
  });
  for (const theme of ["dark", "light"] as const) {
    conflicted = false;
    await setPlatformTheme(page, theme);
    await gotoPlatform(page, `support-${theme}`);
    await expect(page.getByRole("cell", { name: tenantName!, exact: true })).toBeVisible();
    await openPlatformPlace(page, "support");
    await page.getByRole("button", {
      name: t("platform.support.inspectLabel", { tenant: tenantName!, code: "00000098" }),
      exact: true,
    }).click();
    await expect(drawer.getByText(t("platform.states.pending"), { exact: true })).toBeVisible();
    await cancel.click();
    await page.getByRole("alertdialog").getByRole("button", {
      name: t("platform.actions.cancelSupport"),
      exact: true,
    }).click();
    await expect(drawer.getByText(t("platform.states.cancelled"), { exact: true })).toBeVisible();
    const alert = drawer.getByRole("alert");
    await expect(alert).toHaveText(t("platform.feedback.conflict"));
    await capturePlatformState(page, info, "platform-support-cancellation-conflict", theme, alert, drawer);
    await expect(cancel).toHaveCount(0);
    await drawer.getByRole("button", { name: t("platform.actions.close"), exact: true }).click();
    await expect(drawer).toHaveCount(0);
    const queue = page.locator("#support");
    await expect(queue.getByText(t("platform.states.cancelled"), { exact: true })).toBeVisible();
    await expect(queue.getByRole("button", {
      name: t("operator.support.cancelLabel", { tenant: tenantName!, code: "00000098" }),
      exact: true,
    })).toHaveCount(0);
  }
});

// WCAG 2.5.3 Label in Name (#1508): the busy Review button keeps the
// workspace name visible and at the start of its accessible name.
test("the support Review button keeps its label while the request loads", async ({
  page,
}) => {
  const request = pendingSupportRequest("73000000-0000-4000-8000-000000000097");
  await seedSupportQueue(page, () => request);
  let releaseDetail!: () => void;
  const detailReleased = new Promise<void>((resolve) => {
    releaseDetail = resolve;
  });
  await page.route(`**${api}/support-access/${request.id}`, async (route) => {
    await detailReleased;
    return route.fulfill({ json: request });
  });

  // axe schedules its checks with timers, which a paused page clock holds.
  await page.clock.resume();
  await openPlatformPlace(page, "support");
  const label = tenantName!;
  const review = page.getByRole("button", {
    name: t("platform.support.inspectLabel", { tenant: tenantName!, code: "00000097" }),
    exact: true,
  });
  await expectNameStartsWithLabel(review, label);
  await expect(review).not.toHaveAttribute("aria-busy");
  await expectAxeClean(page);

  await review.click();
  await expect(review).toHaveAttribute("aria-busy", "true");
  await expect(review).toBeDisabled();
  await expect(review).toHaveText(label);
  await expectNameStartsWithLabel(review, label);
  await expectAxeClean(page);

  releaseDetail();
  await expect(
    page.getByRole("dialog", { name: tenantName!, exact: true }),
  ).toBeVisible();
  await expect(review).not.toHaveAttribute("aria-busy");
});

test("a worker conflict followed by a failed reload shows no success notice", async ({
  page,
}) => {
  const overviewPath = `${api}/operations/overview`;
  let startReload!: () => void;
  let releaseReload!: () => void;
  const reloadStarted = new Promise<void>((resolve) => {
    startReload = resolve;
  });
  const reloadReleased = new Promise<void>((resolve) => {
    releaseReload = resolve;
  });
  let writes = 0;
  await page.route(`**${overviewPath}`, async (route) => {
    if (!writes) return route.fallback();
    startReload();
    await reloadReleased;
    return route.fulfill({
      status: 503,
      json: { code: "SERVICE_UNAVAILABLE" },
    });
  });
  await page.route(`**${api}/waha-workers/${worker}/mode`, (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    writes++;
    return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
  });

  await openPlatformPlace(page, "capacity");
  await page
    .getByRole("button", {
      name: t("platform.workers.drainLabel", { worker }),
      exact: true,
    })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByRole("textbox", { name: t("platform.form.operationalReason") })
    .fill("Fixture worker maintenance");
  const alert = dialog.getByRole("alert");
  await dialog
    .getByRole("button", {
      name: t("platform.actions.beginDrain"),
      exact: true,
    })
    .click();
  try {
    await reloadStarted;
    await expect(alert).toHaveCount(0);
  } finally {
    releaseReload();
  }
  expect(writes).toBe(1);
  await expect(alert).toHaveText(t("platform.feedback.conflictRefreshFailed"));
  await expect(
    page.getByText(t("platform.feedback.accepted"), { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText(t("platform.feedback.acceptedRefreshFailed"), {
      exact: true,
    }),
  ).toHaveCount(0);
});

// #771: the console layout, ids and sign-out read from computed values, never screenshots.
async function verifyConsolePolish(page: Page) {
  const main = page.getByRole("main");
  const headerGap = await main
    .locator("header")
    .first()
    .evaluate((bar) => parseFloat(getComputedStyle(bar).columnGap) || 0);
  expect(headerGap, "Page header items keep a gap").toBeGreaterThan(0);

  const signOut = page.getByRole("button", {
    name: t("platform.actions.signOut"),
    exact: true,
  });
  await expect(signOut, "Sign-out stays in the account menu").toHaveCount(0);
  await openPlatformAccount(page);
  await expect(signOut.locator("svg")).toHaveCount(1);
  await expect(signOut).toHaveText(t("operator.account.signOut"));
  await page.keyboard.press("Escape");
  await expect(signOut).toHaveCount(0);

  const table = main.locator("#tenants").getByRole("table");
  expect(
    await table.innerText(),
    "No raw UUID in the workspace table",
  ).not.toMatch(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu,
  );
  const seeded = table.getByRole("row").filter({
    has: page.getByRole("cell", { name: tenantName!, exact: true }),
  });
  const time = seeded.locator("time");
  const [updatedAt, whiteSpace] = await time.evaluate(
    (element) =>
      [
        Date.parse(element.getAttribute("datetime") ?? ""),
        getComputedStyle(element).whiteSpace,
      ] as const,
  );
  expect(whiteSpace, "Relative times never wrap").toBe("nowrap");
  expect(
    updatedAt,
    "The seeded update is not in the page's future",
  ).toBeLessThanOrEqual(await page.evaluate(() => Date.now()));
  // DESIGN.md Content: the platform console shows a worker key only as a labelled mono reference.
  expect(worker, "The hosted fixture names its worker key").not.toBe("");
  // Every action of a workspace looks like a button on its own page.
  await openPlatformWorkspace(page, tenantName!);
  for (const key of [
    "operator.workspace.askSupport",
    "platform.navigation.usage",
    "platform.metaRouting.open",
    "platform.metaTransition.open",
  ] as const) {
    const action = main.getByRole("button", { name: t(key), exact: true });
    expect(
      await action.evaluate((button) => {
        const style = getComputedStyle(button);
        return (
          style.borderTopStyle !== "none" &&
          parseFloat(style.borderTopWidth) >= 1
        );
      }),
      `${key} looks like a button`,
    ).toBe(true);
  }
  await openPlatformPlace(page, "capacity");
  const capacity = main.locator("#capacity");
  const reference = capacity.locator("code", { hasText: worker });
  await expect(reference, "The worker key is one code reference").toHaveCount(
    1,
  );
  const { label, fontFamily, bareText } = await reference.evaluate((code) => {
    const section = code.closest("#capacity")!.cloneNode(true) as HTMLElement;
    section.querySelectorAll("code").forEach((node) => node.remove());
    return {
      label: (code.parentElement?.textContent ?? "")
        .replace(code.textContent ?? "", "")
        .trim(),
      fontFamily: getComputedStyle(code).fontFamily,
      bareText: section.textContent ?? "",
    };
  });
  expect(label, "The worker key reference has its label").toBe(
    t("platform.workers.keyLabel"),
  );
  expect(fontFamily, "The worker key reference is mono").toMatch(
    /mono|monospace/iu,
  );
  expect(bareText, "No bare worker key elsewhere in the list").not.toContain(
    worker,
  );
  // #1013: the whole key shows, wrapping instead of clipping its start in Arabic.
  const keyFit = await reference.evaluate((code) => {
    const line = code.parentElement!;
    const box = line.getBoundingClientRect();
    const key = code.getBoundingClientRect();
    return {
      wrap: getComputedStyle(code).overflowWrap,
      overflow: line.scrollWidth - line.clientWidth,
      inside: key.left >= box.left - 1 && key.right <= box.right + 1,
    };
  });
  expect(keyFit.wrap, "The worker key may wrap anywhere").toBe("anywhere");
  expect(
    keyFit.overflow,
    "The worker key line is not clipped",
  ).toBeLessThanOrEqual(0);
  expect(keyFit.inside, "The whole worker key is inside its line").toBe(true);

  await openPlatformPlace(page, "tenants");
  // #1013: primary actions use the violet primary, with its hover, as tenant screens do (#772).
  const primary = page.getByRole("button", {
    name: t("platform.actions.newWorkspace"),
    exact: true,
  });
  await expect(primary).toHaveCSS(
    "background-color",
    await tokenColor(primary, "--wx-color-accent-solid"),
  );
  await expect(primary).toHaveCSS(
    "color",
    await tokenColor(primary, "--wx-color-on-solid"),
  );
  expect(
    (await computedContrast(primary, "color", "self")).ratio,
    "Primary button text contrast",
  ).toBeGreaterThanOrEqual(4.5);
  await primary.hover();
  await expect(primary).toHaveCSS(
    "background-color",
    await tokenColor(primary, "--wx-color-accent-solid-hover"),
  );
  await page.mouse.move(0, 0);

  // #1013: the page heading uses the page-heading size; Arabic is never tracked.
  const heading = page.getByRole("heading", {
    name: t("platform.navigation.tenants"),
    exact: true,
  });
  await expect(heading).toHaveCSS(
    "font-size",
    await tokenSize(heading, "--wx-font-size-6"),
  );
  const metrics = page.getByRole("region", {
    name: t("platform.summary.label"),
  });
  if (locale === "ar") {
    await expectNoTracking({
      heading,
      metrics: metrics.locator("strong"),
      places: page.locator("#platform-navigation a"),
    });
  }
}

/** Resolves a size token to the computed px string the browser uses at the element. */
function tokenSize(element: Locator, token: string) {
  return element.evaluate((node, token) => {
    const probe = document.createElement("i");
    probe.style.fontSize = `var(${token})`;
    node.appendChild(probe);
    const size = getComputedStyle(probe).fontSize;
    probe.remove();
    return size;
  }, token);
}

async function expectNoTracking(targets: Record<string, Locator>) {
  for (const [name, target] of Object.entries(targets)) {
    expect(await target.count(), `${name} is present`).toBeGreaterThan(0);
    const spacings = await target.evaluateAll((nodes) =>
      nodes.map((node) => getComputedStyle(node).letterSpacing),
    );
    for (const spacing of spacings)
      expect(spacing, `${name} has no Arabic letter-spacing`).toBe("normal");
  }
}

async function setPlatformTheme(page: Page, theme: "dark" | "light") {
  const shell = page.locator(`[data-console].theme-${theme}`);
  if (await shell.isVisible()) return;
  await openPlatformAccount(page);
  await page.getByRole("button", {
    name: t(theme === "dark" ? "platform.theme.useDarkLabel" : "platform.theme.useLightLabel"),
    exact: true,
  }).click();
  await expect(shell).toBeVisible();
  const account = page.locator('button[aria-controls="platform-account"]');
  if ((await account.getAttribute("aria-expanded")) === "true")
    await account.click();
  await expect(account).toHaveAttribute("aria-expanded", "false");
}

async function gotoPlatform(page: Page, marker: string) {
  const target = new URL(platformUrl!);
  target.searchParams.set("journey", marker);
  // A paused Playwright clock also pauses the platform's streamed shell
  // scheduler during a full navigation. Let the shell hydrate, then return
  // to the controlled timeline used by these journeys.
  await page.clock.resume();
  await page.goto(target.href);
  await expect(page.getByRole("cell", { name: tenantName!, exact: true })).toBeVisible();
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
}

async function discardPlatformDialog(dialog: Locator) {
  await dialog
    .getByRole("button", { name: t("platform.actions.closeDialog"), exact: true })
    .click();
  const discard = dialog.getByRole("button", {
    name: t("platform.dialog.discard.discard"),
    exact: true,
  });
  if (await discard.count()) await discard.click();
}

async function capturePlatformState(page: Page, info: TestInfo, name: string, theme: "dark" | "light", subject: Locator, ...details: Locator[]) {
  await expect(subject).toBeVisible();
  await captureViewport(page, subject, details, {
    path: journeyCapturePath(name, info.project.name, theme, locale),
    animations: "disabled",
    caret: "hide",
    scale: "css",
  });
}

async function verifyStaleDialogPolish(dialog: Locator, conflict: Locator) {
  const panel = dialog.locator("section").first();
  const geometry = await panel.evaluate((element) => {
    const header = element.querySelector(":scope > header")!;
    return {
      width: element.getBoundingClientRect().width,
      inner: element.clientWidth,
      header: header.getBoundingClientRect().width,
      scrolls: element.scrollHeight > element.clientHeight,
    };
  });
  expect(geometry.width, "Dialogs are at most 520 px").toBeLessThanOrEqual(520);
  // A scrolling dialog's scrollbar is its edge; otherwise the divider runs border to border.
  if (!geometry.scrolls)
    expect(geometry.header, "The header divider runs edge to edge").toBeCloseTo(
      geometry.inner,
      0,
    );

  const warning = dialog
    .getByText(t("platform.dialog.suspend.warningTitle"), { exact: true })
    .locator("xpath=ancestor::div[1]");
  const [alertBox, warningBox] = await Promise.all([
    readyBoundingBox(conflict),
    readyBoundingBox(warning),
  ]);
  expect(
    warningBox!.y - (alertBox!.y + alertBox!.height),
    "The conflict and the advisory keep a gap",
  ).toBeGreaterThanOrEqual(8);
  const [alertBorder, warningBorder] = await Promise.all(
    [conflict, warning].map((box) =>
      box.evaluate((element) => getComputedStyle(element).borderTopColor),
    ),
  );
  expect(
    warningBorder,
    "The advisory is not styled as a second error",
  ).not.toBe(alertBorder);
  await expect(warning).not.toContainText(
    locale === "ar" ? /الدائمة|مسار/u : /durable|workflow|pretend/iu,
  );
}

async function verifyStaleSuspension(
  page: Page,
  testInfo: TestInfo,
  theme: "dark" | "light",
) {
  if (theme === "light") {
    await openPlatformAccount(page);
    await page
      .getByRole("button", {
        name: t("platform.theme.useLightLabel"),
        exact: true,
      })
      .click();
  }
  const capture = (name: string, subject: Locator, ...details: Locator[]) =>
    captureViewport(page, subject, details, {
      path: journeyCapturePath(name, testInfo.project.name, theme, locale),
      animations: "disabled",
      caret: "hide",
      scale: "css",
    });
  const main = page.getByRole("main");
  const sidebar = page.getByRole("complementary");
  await expect(
    main.and(page.locator(`.theme-${theme} #platform-main`)),
  ).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await expect(
    page.getByRole("heading", {
      name: t("platform.navigation.tenants"),
      exact: true,
    }),
  ).toBeInViewport();
  await openPlatformAccount(page);
  await expectInterfaceFont(locale, {
    "theme button": page.getByRole("button", {
      name: t(
        theme === "dark"
          ? "platform.theme.useLightLabel"
          : "platform.theme.useDarkLabel",
      ),
      exact: true,
    }),
    heading: page.getByRole("heading", {
      name: t("platform.navigation.tenants"),
      exact: true,
    }),
    "brand mark": sidebar.getByText("W", { exact: true }),
    places: sidebar.locator("#platform-navigation a"),
    avatar: page.locator('[aria-controls="platform-account"] > span'),
  });
  await page.keyboard.press("Escape");
  const tenantsRegion = main
    .locator("#tenants")
    .getByRole("region", { name: t("platform.tenants.tableLabel"), exact: true });
  const seededTenantRow = tenantsRegion.getByRole("row").filter({
    has: page.getByRole("cell", { name: tenantName!, exact: true }),
  });
  await expectTableKeyCellsOnScreen(page, "platform-console", tenantsRegion, [
    seededTenantRow.getByRole("button", { name: tenantName!, exact: true }),
    seededTenantRow.locator('td[data-column="status"]'),
  ]);
  if (testInfo.project.name === "mobile-390") {
    const cardCheck = await seededTenantRow.evaluate((row) => {
      const style = getComputedStyle(row);
      const box = row.getBoundingClientRect();
      const statusCell = row.querySelector('td[data-column="status"]')!.getBoundingClientRect();
      const gap =
        style.direction === "rtl"
          ? statusCell.left - box.left - parseFloat(style.paddingLeft)
          : box.right - parseFloat(style.paddingRight) - statusCell.right;
      return { display: style.display, gap };
    });
    expect(cardCheck.display).toBe("grid");
    expect(Math.abs(cardCheck.gap)).toBeLessThanOrEqual(1);
  }
  await capture(
    "platform-console",
    page.getByRole("heading", {
      name: t("platform.navigation.tenants"),
      exact: true,
    }),
    sidebar,
  );
  await captureTableAtTablet(page, testInfo, {
    name: "platform-console",
    theme,
    locale,
    region: main.locator("#tenants").getByRole("table"),
  });
  await verifyConsolePolish(page);

  const tenant: TenantOperation = {
    tenant_id: "73000000-0000-4000-8000-000000000099",
    name: "Fixture suspension workspace",
    slug: "fixture-suspension-workspace",
    tenant_state: "ACTIVE",
    created_at: createdAt,
    updated_at: createdAt,
    allowed_actions: ["SUSPEND"],
  };
  const refreshedAt = "2026-11-28T12:00:01.000Z";
  const refreshedTenant = { ...tenant, updated_at: refreshedAt };
  const writes: { body: unknown; key: string }[] = [];
  // Tenant list reads, keyed by how many suspend writes the server had seen.
  const reads: number[] = [];
  await page.route(
    (url) =>
      url.pathname === `${api}/operations/tenants` &&
      url.searchParams.get("query") === tenant.name,
    (route) => {
      reads[writes.length] = (reads[writes.length] ?? 0) + 1;
      return route.fulfill({
        json: { items: [writes.length ? refreshedTenant : tenant], limit: 50 },
      });
    },
  );
  await page.route(`**${api}/tenants/${tenant.tenant_id}/suspend`, (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    writes.push({
      body: request.postDataJSON(),
      key: request.headers()["idempotency-key"],
    });
    return writes.length === 1
      ? route.fulfill({ status: 409, json: { code: "CONFLICT" } })
      : route.fulfill({ status: 202, json: { ok: true } });
  });
  const section = main.locator("#tenants");
  await section
    .getByRole("textbox", { name: t("platform.tenants.searchLabel") })
    .fill(tenant.name);
  await page.clock.runFor(300);
  const row = section.getByRole("row").filter({
    has: page.getByRole("cell", { name: tenant.name, exact: true }),
  });
  const updated = row.locator("time");
  await expect(updated).toHaveAttribute("datetime", tenant.updated_at);
  // One workspace reads as singular; Arabic uses the count-label form for every count.
  await expect(section.getByRole("status")).toHaveText(
    locale === "en"
      ? "1 workspace"
      : t("platform.tenants.count", { count: formatNumber(1, locale) }),
  );
  await expect(row).not.toContainText(tenant.slug);
  await expect(row).not.toContainText(tenant.tenant_id);
  await openPlatformWorkspace(page, tenant.name);
  const actions = main.getByRole("region", {
    name: t("platform.tenants.columns.actions"),
    exact: true,
  });
  const pageUpdated = main.locator("time");
  await expect(main).not.toContainText(tenant.slug);
  await expect(main).not.toContainText(tenant.tenant_id);
  await actions
    .getByRole("button", {
      name: t("platform.actions.suspendShort"),
      exact: true,
    })
    .click();
  const dialog = page.getByRole("dialog");
  const reason = "Fixture suspension review";
  for (const status of [409, 202]) {
    await dialog
      .getByRole("textbox", {
        name: t("platform.form.suspensionReason"),
        exact: true,
      })
      .fill(reason);
    const [response] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
          `${api}/tenants/${tenant.tenant_id}/suspend`,
      ),
      dialog
        .getByRole("button", {
          name: t("platform.actions.requestSuspension"),
          exact: true,
        })
        .click(),
    ]);
    expect(response.status()).toBe(status);
    if (status === 409) {
      const conflict = dialog.getByRole("alert");
      await expect(conflict).toHaveText(t("platform.feedback.conflict"));
      await expect
        .poll(() => reads[1] ?? 0, {
          message: "A stale suspension reloads the tenant list",
        })
        .toBeGreaterThan(0);
      await expect(pageUpdated).toHaveAttribute("datetime", refreshedAt);
      await expect(
        page.getByText(t("platform.feedback.accepted"), { exact: true }),
      ).toHaveCount(0);
      await expect(dialog).toBeVisible();
      // WCAG 1.4.3: the destructive action is white text on the danger-solid fill in both themes.
      const destructive = dialog.getByRole("button", {
        name: t("platform.actions.requestSuspension"),
        exact: true,
      });
      await expect(destructive).toHaveCSS(
        "background-color",
        await tokenColor(destructive, "--wx-color-danger-solid"),
      );
      expect(
        (await computedContrast(destructive, "color", "self")).ratio,
        `danger button text contrast in ${theme}`,
      ).toBeGreaterThanOrEqual(4.5);
      await conflict.scrollIntoViewIfNeeded();
      await verifyStaleDialogPolish(dialog, conflict);
      await expectInterfaceFont(locale, {
        "dialog title": dialog.locator("#platform-dialog-title"),
      });
      if (locale === "ar")
        await expectNoTracking({
          "dialog title": dialog.locator("#platform-dialog-title"),
        });
      await capture("platform-stale-write", conflict, destructive);
    }
  }
  const key = expect.stringMatching(/^[0-9a-f-]{36}$/u);
  expect(writes).toEqual([
    { body: { reason }, key },
    { body: { reason }, key },
  ]);
  expect(writes[1].key).not.toBe(writes[0].key);
  await expect(dialog).toHaveCount(0);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: t("platform.feedback.accepted") }),
  ).toBeVisible();

  // #1445: the Meta routing observation time repeats its local wall-clock value below the
  // native field, in the page locale, as the field's description.
  const connectionId = "73000000-0000-4000-8000-000000000098";
  await page.route(
    `**${api}/operations/tenants/${tenant.tenant_id}/connections/${connectionId}/meta-routing-review`,
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            json: {
              connectionId,
              sessionId: "73000000-0000-4000-8000-000000000097",
              phoneNumberId: "100000000000001",
              accountId: null,
              declaration: null,
              review: null,
            },
          })
        : route.fallback(),
  );
  await actions
    .getByRole("button", { name: t("platform.metaRouting.open"), exact: true })
    .click();
  const routing = page.getByRole("dialog");
  const connectionInput = routing.getByRole("textbox", {
    name: t("platform.metaRouting.connectionReference"),
    exact: true,
  });
  const resolveButton = routing.getByRole("button", {
    name: t("platform.metaRouting.resolve"),
    exact: true,
  });
  await expect(resolveButton).toBeEnabled();
  await resolveButton.click();
  await expectFieldError(
    locale,
    routing,
    connectionInput,
    "meta-routing-connection-error",
    t("platform.metaRouting.connectionReferenceRequired"),
  );
  await expect(connectionInput).toBeFocused();
  const overlongInvalid = "not-a-uuid-at-all-12345678901234567890123";
  await connectionInput.fill(overlongInvalid);
  await expect(connectionInput).toHaveValue(overlongInvalid);
  await resolveButton.click();
  await expectFieldError(
    locale,
    routing,
    connectionInput,
    "meta-routing-connection-error",
    t("platform.metaRouting.connectionReferenceInvalid"),
  );
  await expect(connectionInput).toBeFocused();
  await connectionInput.fill(connectionId);
  await expect(connectionInput).not.toHaveAttribute("aria-invalid");
  await resolveButton.click();
  const observedAt = routing.getByLabel(t("platform.metaRouting.observedAt"), {
    exact: true,
  });
  await expect(observedAt).not.toHaveAttribute("aria-describedby");
  await observedAt.fill("2026-11-28T09:30");
  const observedLine = formatNativeDateValue(
    "2026-11-28T09:30",
    "datetime-local",
    locale,
  );
  expect(observedLine).toMatch(locale === "ar" ? /٢٠٢٦/u : /2026/u);
  await expect(observedAt).toHaveAccessibleDescription(observedLine);
  const shownLine = page.locator(
    `[id="${await observedAt.getAttribute("aria-describedby")}"]`,
  );
  await expect(shownLine).toHaveText(observedLine);
  // The input and its value line are both whole in the frame (ratio 1).
  await frameDateFields(shownLine.locator(".."), [observedAt, shownLine]);
  await capture("platform-meta-routing", shownLine, observedAt);
}

for (const theme of ["dark", "light"] as const) {
  test(`a stale tenant suspension in ${theme} shows a conflict, reloads and retries under a new key`, async ({
    page,
  }, testInfo) => {
    await verifyStaleSuspension(page, testInfo, theme);
  });
}

test("revenue uses currency totals and pages the signed invoice queue without gaps", async ({
  page,
}) => {
  const billing = page.locator("#billing");
  const queue = billing.getByRole("region", {
    name: t("operatorBilling.revenue.delinquency"),
  });
  const rows = queue.getByRole("listitem");
  const next = queue.getByRole("button", {
    name: t("operatorBilling.revenue.next"),
    exact: true,
  });
  const previous = queue.getByRole("button", {
    name: t("operatorBilling.revenue.previous"),
    exact: true,
  });
  const cursors: (string | null)[] = [];
  await page.route(
    (url) => url.pathname === `${api}/billing/revenue`,
    async (route) => {
      const query = new URL(route.request().url()).searchParams;
      cursors.push(query.get("cursor"));
      if (cursors.length === 2) return route.fulfill({ status: 503, json: {} });
      return route.continue();
    },
  );
  await openPlatformPlace(page, "billing");
  await billing
    .getByRole("button", {
      name: t("operatorBilling.section.revenue"),
      exact: true,
    })
    .click();
  const totals = billing.getByRole("region", {
    name: t("operatorBilling.revenue.title"),
  });
  await expect(totals.locator("dd")).toHaveText([
    formatCurrency(20.01, "SAR", locale),
    formatCurrency(10.01, "USD", locale),
    formatCurrency(240.06, "SAR", locale),
    formatCurrency(120.13, "USD", locale),
    formatCurrency(0, "SAR", locale),
    formatCurrency(11.02, "USD", locale),
    formatCurrency(2012.01, "SAR", locale),
    formatCurrency(0, "USD", locale),
  ]);
  await expect(previous).toBeDisabled();
  await expect(rows.first()).toContainText(
    t("operatorBilling.revenue.contact"),
  );
  await expect(rows.first()).toContainText(
    t("operatorBilling.revenue.state.SUSPENDED"),
  );
  await expect(queue).not.toContainText("SUSPENDED");
  if (locale === "ar") await expect(queue).not.toContainText("Contact payer");
  await expect(queue).toHaveCSS("direction", locale === "ar" ? "rtl" : "ltr");
  await expect(next).toBeVisible();
  expect(await billing.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);

  const amounts = rows.locator("p:nth-child(2) bdi");
  const expected = Array.from({ length: 201 }, (_, i) =>
    formatCurrency((901 + i) / 100, "SAR", locale),
  );
  expected.push(formatCurrency(11.02, "USD", locale));
  await expect(amounts).toHaveText(expected.slice(0, 50));
  await next.click();
  const alert = queue.getByRole("alert");
  await expect(alert).toContainText(t("operatorBilling.errors.load"));
  await expect(amounts).toHaveText(expected.slice(0, 50));
  await alert.getByRole("button", { name: t("billing.retry") }).click();
  await expect(alert).toHaveCount(0);
  for (let start = 50; start <= 200; start += 50) {
    if (start !== 50) await next.click();
    await expect(amounts).toHaveText(expected.slice(start, start + 50));
  }
  await expect(next).toBeDisabled();
  await expect(rows.last()).toContainText(t("operatorBilling.revenue.monitor"));
  await expect(rows.last()).toContainText(
    t("operatorBilling.revenue.state.NONE"),
  );
  if (locale === "ar") await expect(queue).not.toContainText("Monitor");
  await previous.click();
  await expect(amounts).toHaveText(expected.slice(150, 200));
  const cursor = (n: number) =>
    `41000000-1000-4000-8000-${String(n).padStart(12, "0")}`;
  expect(cursors).toEqual([
    null,
    cursor(50),
    cursor(50),
    cursor(100),
    cursor(150),
    cursor(200),
    cursor(150),
  ]);
});
