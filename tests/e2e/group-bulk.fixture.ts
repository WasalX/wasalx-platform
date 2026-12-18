import {
  expect,
  test,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format";
import { localeMetadata, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { waitForTenantView } from "./tenant-view-ready";

const groupsPath = "/api/groups";
const bulkPath = `${groupsPath}/bulk-toggle`;
const groupIds = ["grp_riyadh", "grp_jeddah"];
const selectionLimit = 100;

type Group = {
  id: string;
  name: string;
  enabled: number;
  binding_revision: number;
};

async function readGroups(page: Page): Promise<Group[]> {
  const response = await page.request.get(groupsPath);
  expect(response.status()).toBe(200);
  return response.json();
}

function bulkPayload(groups: Group[], enabled: boolean) {
  return {
    ids: groups.map(({ id }) => id),
    enabled,
    expectedRevisions: Object.fromEntries(
      groups.map(({ id, binding_revision }) => [id, binding_revision]),
    ),
  };
}

function isBulkWrite(request: Request) {
  return (
    request.method() === "POST" && new URL(request.url()).pathname === bulkPath
  );
}

export function registerGroupBulkJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectBackendError: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));
  const number = (value: number) => formatNumber(value, locale);
  const actions = (scope: Locator) =>
    scope.getByRole("region", {
      name: t("tenant.group.bulk.actionsLabel"),
      exact: true,
    });
  const button = (scope: Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });
  const selection = (scope: Locator, name: string) =>
    scope.getByRole("checkbox", {
      name: t("tenant.group.selection.selectNamed", { name }),
      exact: true,
    });
  const automation = (scope: Locator, name: string) =>
    button(scope, t("tenant.group.automationNamed", { name }));
  const openGroups = async (page: Page) => {
    await page.clock.setFixedTime(new Date("2026-11-28T23:30:00.000Z"));
    await open(page, "groups");
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      localeMetadata[locale].direction,
    );
    return waitForTenantView(page, "groups");
  };

  if (role === "supervisor") {
    test(
      "Managed groups bulk writes are denied to a supervisor",
      { tag: "@desktop-only" },
      async ({ page }) => {
        const workspace = await openGroups(page);
        const before = await readGroups(page);
        const selected = groupIds.map((id) =>
          before.find((row) => row.id === id)!,
        );
        for (const { name } of selected)
          await expect(automation(workspace, name)).toBeDisabled();
        await expect(workspace.getByRole("checkbox")).toHaveCount(0);
        await expect(actions(workspace)).toHaveCount(0);

        for (const enabled of [false, true]) {
          const response = await page.request.post(bulkPath, {
            headers: { "idempotency-key": `supervisor-bulk-${enabled}` },
            data: bulkPayload(selected, enabled),
          });
          expect(response.status()).toBe(403);
          expect(await response.json()).toEqual({
            error: "Role supervisor lacks group:write",
          });
          expect(await readGroups(page)).toEqual(before);
        }
      },
    );
  }

  if (role !== "tenant_admin") return;

  const tablet = { tag: ["@tablet", "@tablet-only"] };
  test(
    "Managed groups bulk pause and activation read back after cancel, retry and partial results",
    tablet,
    async ({ page }) => {
      const attempts: Request[] = [];
      page.on("request", (request) => {
        if (isBulkWrite(request)) attempts.push(request);
      });
      let committedPause: unknown;
      await page.route(
        `**${bulkPath}`,
        async (route) => {
          // Commit the write at the server, then simulate an unavailable response to the browser.
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          committedPause = await response.json();
          await route.fulfill({
            status: 503,
            json: { code: "SERVICE_UNAVAILABLE" },
          });
        },
        { times: 1 },
      );

      const workspace = await openGroups(page);
      expectBackendError(page, bulkPath, 503);
      const before = await readGroups(page);
      const selected = groupIds.map((id) =>
        before.find((row) => row.id === id)!,
      );
      for (const { name } of selected) {
        await expect(automation(workspace, name)).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await selection(workspace, name).check();
      }
      const pause = button(
        actions(workspace),
        t("tenant.group.bulk.pauseSelectedOpen"),
      );
      const pauseDialog = page.getByRole("dialog", {
        name: t("tenant.group.bulk.pauseTitle", { count: number(2) }),
        exact: true,
      });
      const confirmPause = button(
        pauseDialog,
        t("tenant.group.bulk.pauseSelected"),
      );
      await pause.click();
      await button(pauseDialog, t("common.actions.cancel")).click();
      await expect(pauseDialog).toBeHidden();
      expect(attempts).toHaveLength(0);
      expect(await readGroups(page)).toEqual(before);

      await pause.click();
      await confirmPause.click();
      const error = t("common.errors.unavailable");
      const alert = pauseDialog.getByRole("alert");
      await expect(alert).toBeVisible();
      await expect(alert).toHaveText(error);
      await expect(alert).toBeInViewport();
      const retry = button(pauseDialog, t("common.actions.retry"));
      await expect(retry).toBeVisible();
      await expect(retry).toBeInViewport();
      await expect(retry).toBeFocused();
      await expect(retry).toHaveAccessibleDescription(error);
      await page.keyboard.press("Shift+Tab");
      await expect(
        button(pauseDialog, t("common.actions.cancel")),
      ).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(retry).toBeFocused();
      expect(committedPause).toEqual({
        requested: 2,
        succeeded: 2,
        failed: 0,
        results: groupIds.map((id) => ({ id, ok: true })),
      });
      const paused = selected.map((row) => ({
        ...row,
        enabled: 0,
        binding_state: "PAUSED",
        binding_revision: row.binding_revision + 1,
      }));
      expect(await readGroups(page)).toEqual(expect.arrayContaining(paused));

      const replay = page.waitForResponse((response) =>
        isBulkWrite(response.request()),
      );
      await page.keyboard.press("Enter");
      const replayed = await replay;
      expect(replayed.status()).toBe(200);
      expect(await replayed.json()).toEqual(committedPause);
      expect(attempts).toHaveLength(2);
      expect(attempts.map((request) => request.postDataJSON())).toEqual(
        Array(2).fill(bulkPayload(selected, false)),
      );
      const key = attempts[0].headers()["idempotency-key"];
      expect(key).toBeTruthy();
      expect(attempts[1].headers()["idempotency-key"]).toBe(key);
      await expect(
        workspace
          .getByRole("status")
          .getByText(t("tenant.group.bulk.paused", { count: number(2) }), {
            exact: true,
          }),
      ).toBeVisible();
      expect(await readGroups(page)).toEqual(expect.arrayContaining(paused));

      await page.reload();
      await waitForTenantView(page, "groups");
      for (const { name } of paused) {
        await expect(automation(workspace, name)).toHaveAttribute(
          "aria-pressed",
          "false",
        );
        await selection(workspace, name).check();
      }
      const activate = button(
        actions(workspace),
        t("tenant.group.bulk.activateSelectedOpen"),
      );
      const [current, concurrentlySaved] = paused;
      await page.route(
        `**${bulkPath}`,
        async (route) => {
          // Save a newer revision after the browser has sent the selected revisions.
          const concurrent = await page.request.post(
            `${groupsPath}/${concurrentlySaved.id}/toggle`,
            {
              headers: { "idempotency-key": "parallel-group-pause" },
              data: {
                enabled: false,
                expectedRevision: concurrentlySaved.binding_revision,
              },
            },
          );
          expect(concurrent.status()).toBe(200);
          expect(await concurrent.json()).toEqual({ ok: true });
          await route.continue();
        },
        { times: 1 },
      );
      await activate.click();
      const activation = page.waitForResponse((response) =>
        isBulkWrite(response.request()),
      );
      await button(
        page.getByRole("dialog"),
        t("tenant.group.bulk.activateSelected"),
      ).click();
      const partial = await activation;
      expect(partial.status()).toBe(207);
      expect(partial.request().postDataJSON()).toEqual(
        bulkPayload(paused, true),
      );
      expect(await partial.json()).toMatchObject({
        requested: 2,
        succeeded: 1,
        failed: 1,
        results: [
          { id: current.id, ok: true },
          { id: concurrentlySaved.id, ok: false },
        ],
      });
      await expect(
        workspace.getByRole("alert").getByText(
          t("tenant.group.bulk.partial", {
            succeeded: number(1),
            failed: number(1),
          }),
          { exact: true },
        ),
      ).toBeVisible();
      await expect(automation(workspace, current.name)).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(
        automation(workspace, concurrentlySaved.name),
      ).toHaveAttribute("aria-pressed", "false");
      await expect(selection(workspace, current.name)).not.toBeChecked();
      await expect(selection(workspace, concurrentlySaved.name)).toBeChecked();
      const active = {
        ...current,
        enabled: 1,
        binding_state: "ACTIVE",
        binding_revision: current.binding_revision + 1,
      };
      const stillPaused = {
        ...concurrentlySaved,
        binding_revision: concurrentlySaved.binding_revision + 1,
      };
      expect(await readGroups(page)).toEqual(
        expect.arrayContaining([active, stillPaused]),
      );

      await page.reload();
      await waitForTenantView(page, "groups");
      await selection(workspace, stillPaused.name).check();
      await activate.click();
      const recovered = page.waitForResponse((response) =>
        isBulkWrite(response.request()),
      );
      await button(
        page.getByRole("dialog"),
        t("tenant.group.bulk.activateSelected"),
      ).click();
      const saved = await recovered;
      expect(saved.status()).toBe(200);
      expect(saved.request().postDataJSON()).toEqual(
        bulkPayload([stillPaused], true),
      );
      expect(await saved.json()).toEqual({
        requested: 1,
        succeeded: 1,
        failed: 0,
        results: [{ id: stillPaused.id, ok: true }],
      });
      await expect(
        workspace
          .getByRole("status")
          .getByText(
            t("tenant.group.bulk.activated.one", { count: number(1) }),
            { exact: true },
          ),
      ).toBeVisible();
      await expect(automation(workspace, stillPaused.name)).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(await readGroups(page)).toEqual(
        expect.arrayContaining([
          active,
          {
            ...stillPaused,
            enabled: 1,
            binding_state: "ACTIVE",
            binding_revision: stillPaused.binding_revision + 1,
          },
        ]),
      );
    },
  );

  test(
    "Managed groups bulk activation saves both paused bindings",
    tablet,
    async ({ page }) => {
      const before = await readGroups(page);
      const selected = groupIds.map((id) =>
        before.find((row) => row.id === id)!,
      );
      const pause = await page.request.post(bulkPath, {
        headers: { "idempotency-key": "prepare-two-paused-groups" },
        data: bulkPayload(selected, false),
      });
      expect(pause.status()).toBe(200);
      const paused = selected.map((row) => ({
        ...row,
        enabled: 0,
        binding_state: "PAUSED",
        binding_revision: row.binding_revision + 1,
      }));
      expect(await readGroups(page)).toEqual(expect.arrayContaining(paused));

      const workspace = await openGroups(page);
      for (const { name } of paused) {
        await expect(automation(workspace, name)).toHaveAttribute(
          "aria-pressed",
          "false",
        );
        await selection(workspace, name).check();
      }
      await button(
        actions(workspace),
        t("tenant.group.bulk.activateSelectedOpen"),
      ).click();
      const dialog = page.getByRole("dialog", {
        name: t("tenant.group.bulk.activateTitle", { count: number(2) }),
        exact: true,
      });
      const saved = page.waitForResponse((response) =>
        isBulkWrite(response.request()),
      );
      await button(dialog, t("tenant.group.bulk.activateSelected")).click();
      const activation = await saved;
      expect(activation.status()).toBe(200);
      expect(activation.request().postDataJSON()).toEqual(
        bulkPayload(paused, true),
      );
      expect(await activation.json()).toEqual({
        requested: 2,
        succeeded: 2,
        failed: 0,
        results: groupIds.map((id) => ({ id, ok: true })),
      });
      await expect(
        workspace
          .getByRole("status")
          .getByText(t("tenant.group.bulk.activated", { count: number(2) }), {
            exact: true,
          }),
      ).toBeVisible();
      for (const { name } of paused) {
        await expect(automation(workspace, name)).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(selection(workspace, name)).not.toBeChecked();
      }
      expect(await readGroups(page)).toEqual(
        expect.arrayContaining(
          paused.map((row) => ({
            ...row,
            enabled: 1,
            binding_state: "ACTIVE",
            binding_revision: row.binding_revision + 1,
          })),
        ),
      );
    },
  );

  test(
    "Managed groups rejects a bulk selection above 100 rows",
    tablet,
    async ({ page }) => {
      const reset = await page.request.post(
        "/api/fixture/reset?scenario=group-bulk",
      );
      expect(reset.status()).toBe(200);
      const workspace = await openGroups(page);
      const before = await readGroups(page);
      const search = "Synthetic bulk selection";
      const rows = before.filter((row) => row.name.startsWith(search));
      expect(rows).toHaveLength(selectionLimit + 1);
      await workspace.getByPlaceholder(t("tenant.group.search")).fill(search);
      const selectVisible = workspace.getByRole("checkbox", {
        name: t("tenant.group.selection.selectVisible"),
        exact: true,
      });
      const loadMore = button(workspace, t("tenant.group.loadOlder"));
      await loadMore.click();
      await selectVisible.check();
      await expect(
        actions(workspace).getByText(
          t("tenant.group.bulk.selected", { count: number(selectionLimit) }),
          { exact: true },
        ),
      ).toBeVisible();
      const activate = button(
        actions(workspace),
        t("tenant.group.bulk.activateSelectedOpen"),
      );
      const pause = button(
        actions(workspace),
        t("tenant.group.bulk.pauseSelectedOpen"),
      );
      await expect(activate).toBeEnabled();
      await expect(pause).toBeEnabled();
      const atLimit = rows.slice(0, selectionLimit);
      await pause.click();
      const saved = page.waitForResponse((response) =>
        isBulkWrite(response.request()),
      );
      await button(
        page.getByRole("dialog"),
        t("tenant.group.bulk.pauseSelected"),
      ).click();
      const result = await saved;
      expect(result.status()).toBe(200);
      expect(result.request().postDataJSON()).toEqual(
        bulkPayload(atLimit, false),
      );
      expect(await result.json()).toEqual({
        requested: selectionLimit,
        succeeded: selectionLimit,
        failed: 0,
        results: atLimit.map(({ id }) => ({ id, ok: true })),
      });
      await expect(
        workspace
          .getByRole("status")
          .getByText(
            t("tenant.group.bulk.paused", { count: number(selectionLimit) }),
            { exact: true },
          ),
      ).toBeVisible();
      const persisted = await readGroups(page);
      const pausedIds = new Set(atLimit.map((row) => row.id));
      expect(persisted).toEqual(
        before.map((row) =>
          pausedIds.has(row.id)
            ? {
                ...row,
                enabled: 0,
                binding_state: "PAUSED",
                binding_revision: row.binding_revision + 1,
              }
            : row,
        ),
      );

      await loadMore.click();
      await selectVisible.check();
      await expect(
        actions(workspace).getByText(
          t("tenant.group.bulk.selected", {
            count: number(selectionLimit + 1),
          }),
          { exact: true },
        ),
      ).toBeVisible();
      await expect(actions(workspace).getByRole("status")).toHaveText(
        t("tenant.group.bulk.limit", { count: number(selectionLimit) }),
      );
      await expect(activate).toBeDisabled();
      await expect(pause).toBeDisabled();

      const response = await page.request.post(bulkPath, {
        headers: { "idempotency-key": "oversized-group-selection" },
        data: bulkPayload(
          persisted.filter((row) => row.name.startsWith(search)),
          true,
        ),
      });
      expect(response.status()).toBe(400);
      expect(await response.json()).toEqual({
        code: "VALIDATION_ERROR",
        error: "Select between 1 and 100 groups",
      });
      expect(await readGroups(page)).toEqual(persisted);
    },
  );
}
