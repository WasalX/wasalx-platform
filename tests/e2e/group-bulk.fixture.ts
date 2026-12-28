import { expect, test, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { localeMetadata, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { tenantWorkspace } from "./tenant-view-ready";

type StoredGroup = {
  id: string;
  name: string;
  enabled: number | boolean;
  binding_revision: number;
};

const bulkPath = "/api/groups/bulk-toggle";
const riyadh = { id: "grp_riyadh", name: "Riyadh · Field team" };
const jeddah = { id: "grp_jeddah", name: "Jeddah · Escalations" };
const dammam = { id: "grp_dammam", name: "Dammam · Visits" };
const vip = { id: "grp_vip", name: "VIP customers" };

async function storedGroups(page: Page) {
  const response = await page.request.get("/api/groups?limit=200");
  expect(response.ok()).toBe(true);
  const rows = (await response.json()) as StoredGroup[];
  return new Map(rows.map((row) => [row.id, row]));
}

export function registerGroupBulkJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: string) => void,
) {
  if (role !== "tenant_admin" && role !== "supervisor") return;
  const t = createTranslator(getMessages(locale));
  const num = (value: number) => formatNumber(value, locale);
  const direction = localeMetadata[locale].direction;

  const workspace = (page: Page) => tenantWorkspace(page);
  const bulkBar = (page: Page) =>
    workspace(page).getByRole("region", {
      name: t("tenant.group.bulk.actionsLabel"),
      exact: true,
    });
  const rowCheckbox = (page: Page, name: string) =>
    workspace(page).getByRole("checkbox", {
      name: t("tenant.group.selection.selectNamed", { name }),
      exact: true,
    });
  const selectVisibleCheckbox = (page: Page) =>
    workspace(page).getByRole("checkbox", {
      name: t("tenant.group.selection.selectVisible"),
      exact: true,
    });
  const rowSwitch = (page: Page, name: string) =>
    workspace(page).getByRole("button", {
      name: t("tenant.group.automationNamed", { name }),
      exact: true,
    });

  test.describe("Managed groups bulk activation and pause", () => {
    // Runs on tablet-820 so tenant_admin lands in tenant_admin,supervisor shard 3/3.
    if (role === "tenant_admin") {
      test(
        "cancels safely, retries an uncertain bulk pause in-dialog, and activates multiple groups",
        { tag: ["@tablet", "@tablet-only"] },
        async ({ page }) => {
          const initial = await storedGroups(page);
          expect(initial.get(riyadh.id)).toMatchObject({
            enabled: 1,
            binding_revision: 1,
          });
          expect(initial.get(jeddah.id)).toMatchObject({
            enabled: 1,
            binding_revision: 1,
          });
          expect(initial.get(dammam.id)).toMatchObject({
            enabled: 1,
            binding_revision: 1,
          });

          const sent: Array<{
            key: string;
            body: {
              ids: string[];
              enabled: boolean;
              expectedRevisions: Record<string, number>;
            };
          }> = [];
          let dropFirstPause = true;
          await page.route(`**${bulkPath}`, async (route) => {
            const request = route.request();
            const key = request.headers()["idempotency-key"] ?? "";
            const body = request.postDataJSON() as {
              ids: string[];
              enabled: boolean;
              expectedRevisions: Record<string, number>;
            };
            sent.push({ key, body });
            const response = await route.fetch();
            if (!body.enabled && dropFirstPause) {
              dropFirstPause = false;
              expect(response.status()).toBe(200);
              expectFailure(page, bulkPath, "ERR_FAILED");
              return route.abort("failed");
            }
            return route.fulfill({ response });
          });

          await open(page, "groups");
          await expect(page.locator("html")).toHaveAttribute("dir", direction);

          // Select two active groups and cancel via Cancel, Escape, and Clear.
          await rowCheckbox(page, riyadh.name).check();
          await rowCheckbox(page, jeddah.name).check();
          await expect(bulkBar(page)).toContainText(
            t("tenant.group.bulk.selected", { count: num(2) }),
          );
          await expect(bulkBar(page)).toContainText(
            t("tenant.group.bulk.selectionSummary", {
              active: num(2),
              paused: num(0),
            }),
          );

          await bulkBar(page)
            .getByRole("button", {
              name: t("tenant.group.bulk.pauseSelectedOpen"),
              exact: true,
            })
            .click();
          const pauseDialog = page.getByRole("dialog", {
            name: t("tenant.group.bulk.pauseTitle", { count: num(2) }),
            exact: true,
          });
          await expect(pauseDialog).toBeVisible();
          await pauseDialog
            .getByRole("button", {
              name: t("common.actions.cancel"),
              exact: true,
            })
            .click();
          await expect(pauseDialog).toHaveCount(0);
          expect(sent).toEqual([]);

          await bulkBar(page)
            .getByRole("button", {
              name: t("tenant.group.bulk.pauseSelectedOpen"),
              exact: true,
            })
            .click();
          await expect(pauseDialog).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(pauseDialog).toHaveCount(0);
          expect(sent).toEqual([]);

          await bulkBar(page)
            .getByRole("button", {
              name: t("tenant.group.bulk.clear"),
              exact: true,
            })
            .click();
          await expect(bulkBar(page)).toHaveCount(0);
          expect(await storedGroups(page)).toEqual(initial);

          // Re-select and pause; the first response is lost after server commit.
          await rowCheckbox(page, riyadh.name).check();
          await rowCheckbox(page, jeddah.name).check();
          await bulkBar(page)
            .getByRole("button", {
              name: t("tenant.group.bulk.pauseSelectedOpen"),
              exact: true,
            })
            .click();
          await expect(pauseDialog).toBeVisible();

          const lostResponse = page.waitForEvent(
            "requestfailed",
            (request) => new URL(request.url()).pathname === bulkPath,
          );
          await pauseDialog
            .getByRole("button", {
              name: t("tenant.group.bulk.pauseSelected"),
              exact: true,
            })
            .click();
          await lostResponse;

          // The confirmation dialog stays open and exposes the localized error and retry inside it.
          await expect(pauseDialog).toBeVisible();
          const dialogAlert = pauseDialog.getByRole("alert");
          await expect(dialogAlert).toBeVisible();
          await expect(dialogAlert).toContainText(t("common.errors.network"));
          const retryButton = pauseDialog.getByRole("button", {
            name: t("common.actions.retry"),
            exact: true,
          });
          await expect(retryButton).toBeVisible();
          await expect(retryButton).toBeEnabled();
          await expect(retryButton).toBeFocused();
          const describedBy =
            await retryButton.getAttribute("aria-describedby");
          expect(describedBy).toBeTruthy();
          await expect(pauseDialog.locator(`#${describedBy}`)).toContainText(
            t("common.errors.network"),
          );

          // Keyboard navigation reaches Cancel and returns to Retry, then replays with Enter.
          await page.keyboard.press("Shift+Tab");
          await expect(
            pauseDialog.getByRole("button", {
              name: t("common.actions.cancel"),
              exact: true,
            }),
          ).toBeFocused();
          await page.keyboard.press("Tab");
          await expect(retryButton).toBeFocused();

          const replayResponse = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === bulkPath &&
              response.request().method() === "POST",
          );
          await pressWhenReady(retryButton, "Enter", { alreadyFocused: true });
          const replayed = await replayResponse;
          expect(replayed.status()).toBe(200);
          expect(await replayed.json()).toMatchObject({
            requested: 2,
            succeeded: 2,
            failed: 0,
          });

          await expect(pauseDialog).toHaveCount(0);
          await expect(
            workspace(page)
              .getByRole("status")
              .filter({
                hasText: t("tenant.group.bulk.paused", { count: num(2) }),
              }),
          ).toBeVisible();
          expect(sent).toHaveLength(2);
          expect(sent[0]!.key).toBeTruthy();
          expect(sent[1]).toEqual(sent[0]);
          expect(sent[0]!.body).toEqual({
            ids: [riyadh.id, jeddah.id],
            enabled: false,
            expectedRevisions: { [riyadh.id]: 1, [jeddah.id]: 1 },
          });

          const afterPause = await storedGroups(page);
          expect(afterPause.get(riyadh.id)).toMatchObject({
            enabled: 0,
            binding_revision: 2,
          });
          expect(afterPause.get(jeddah.id)).toMatchObject({
            enabled: 0,
            binding_revision: 2,
          });
          expect(afterPause.get(dammam.id)).toMatchObject({
            enabled: 1,
            binding_revision: 1,
          });

          // Reload and verify persisted paused switches, then activate both rows together (undo).
          await open(page, "groups");
          await expect(rowSwitch(page, riyadh.name)).toHaveAttribute(
            "aria-pressed",
            "false",
          );
          await expect(rowSwitch(page, jeddah.name)).toHaveAttribute(
            "aria-pressed",
            "false",
          );

          await rowCheckbox(page, riyadh.name).check();
          await rowCheckbox(page, jeddah.name).check();
          await bulkBar(page)
            .getByRole("button", {
              name: t("tenant.group.bulk.activateSelectedOpen"),
              exact: true,
            })
            .click();
          const activateDialog = page.getByRole("dialog", {
            name: t("tenant.group.bulk.activateTitle", { count: num(2) }),
            exact: true,
          });
          await expect(activateDialog).toBeVisible();
          const activateAnswered = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === bulkPath &&
              response.request().method() === "POST",
          );
          await activateDialog
            .getByRole("button", {
              name: t("tenant.group.bulk.activateSelected"),
              exact: true,
            })
            .click();
          const activated = await activateAnswered;
          expect(activated.status()).toBe(200);
          expect(await activated.json()).toMatchObject({
            requested: 2,
            succeeded: 2,
            failed: 0,
          });

          await expect(activateDialog).toHaveCount(0);
          await expect(
            workspace(page)
              .getByRole("status")
              .filter({
                hasText: t("tenant.group.bulk.activated", { count: num(2) }),
              }),
          ).toBeVisible();
          await expect(rowSwitch(page, riyadh.name)).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          await expect(rowSwitch(page, jeddah.name)).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          expect(sent).toHaveLength(3);
          expect(sent[2]!.key).toBeTruthy();
          expect(sent[2]!.key).not.toBe(sent[0]!.key);
          expect(sent[2]!.body).toEqual({
            ids: [riyadh.id, jeddah.id],
            enabled: true,
            expectedRevisions: { [riyadh.id]: 2, [jeddah.id]: 2 },
          });

          const afterActivate = await storedGroups(page);
          expect(afterActivate.get(riyadh.id)).toMatchObject({
            enabled: 1,
            binding_revision: 3,
          });
          expect(afterActivate.get(jeddah.id)).toMatchObject({
            enabled: 1,
            binding_revision: 3,
          });

          await open(page, "groups");
          await expect(rowSwitch(page, riyadh.name)).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          await expect(rowSwitch(page, jeddah.name)).toHaveAttribute(
            "aria-pressed",
            "true",
          );
        },
      );

      test(
        "reports partial bulk activation, keeps failed rows selected, and recovers after refresh",
        { tag: ["@tablet", "@tablet-only"] },
        async ({ page }) => {
          // Seed both groups paused at revision 2 through the real bulk route.
          const setupPause = await page.request.post(bulkPath, {
            headers: { "idempotency-key": "setup-partial-pause" },
            data: {
              ids: [riyadh.id, jeddah.id],
              enabled: false,
              expectedRevisions: { [riyadh.id]: 1, [jeddah.id]: 1 },
            },
          });
          expect(setupPause.status()).toBe(200);

          await open(page, "groups");
          await expect(page.locator("html")).toHaveAttribute("dir", direction);

          // Selecting an unready group blocks bulk activation before any request is sent.
          await rowCheckbox(page, vip.name).check();
          await expect(bulkBar(page)).toContainText(
            t("tenant.group.bulk.notReady"),
          );
          await expect(
            bulkBar(page).getByRole("button", {
              name: t("tenant.group.bulk.activateSelectedOpen"),
              exact: true,
            }),
          ).toBeDisabled();
          await expect(
            bulkBar(page).getByRole("button", {
              name: t("tenant.group.bulk.pauseSelectedOpen"),
              exact: true,
            }),
          ).toBeEnabled();
          await rowCheckbox(page, vip.name).uncheck();

          // Select both paused groups, then let a colleague advance Jeddah's revision to 3.
          await rowCheckbox(page, riyadh.name).check();
          await rowCheckbox(page, jeddah.name).check();
          const colleague = await page.request.post(
            `/api/groups/${jeddah.id}/toggle`,
            {
              headers: { "idempotency-key": "colleague-stale-jeddah" },
              data: { enabled: false, expectedRevision: 2 },
            },
          );
          expect(colleague.status()).toBe(200);

          await bulkBar(page)
            .getByRole("button", {
              name: t("tenant.group.bulk.activateSelectedOpen"),
              exact: true,
            })
            .click();
          const activateDialog = page.getByRole("dialog", {
            name: t("tenant.group.bulk.activateTitle", { count: num(2) }),
            exact: true,
          });
          const partialResponse = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === bulkPath &&
              response.request().method() === "POST",
          );
          const refreshedDashboard = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/api/dashboard" &&
              response.request().method() === "GET",
          );
          await activateDialog
            .getByRole("button", {
              name: t("tenant.group.bulk.activateSelected"),
              exact: true,
            })
            .click();

          const partial = await partialResponse;
          expect(partial.status()).toBe(207);
          expect(await partial.json()).toMatchObject({
            requested: 2,
            succeeded: 1,
            failed: 1,
            results: [
              { id: riyadh.id, ok: true },
              { id: jeddah.id, ok: false },
            ],
          });
          const dashboardRes = await refreshedDashboard;
          expect(dashboardRes.ok()).toBe(true);
          await dashboardRes.finished();

          await expect(activateDialog).toHaveCount(0);
          await expect(
            workspace(page)
              .getByRole("alert")
              .filter({
                hasText: t("tenant.group.bulk.partial", {
                  succeeded: num(1),
                  failed: num(1),
                }),
              }),
          ).toBeVisible();
          await expect(rowCheckbox(page, riyadh.name)).not.toBeChecked();
          await expect(rowCheckbox(page, jeddah.name)).toBeChecked();
          await expect(rowSwitch(page, riyadh.name)).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          await expect(rowSwitch(page, jeddah.name)).toHaveAttribute(
            "aria-pressed",
            "false",
          );

          const afterPartial = await storedGroups(page);
          expect(afterPartial.get(riyadh.id)).toMatchObject({
            enabled: 1,
            binding_revision: 3,
          });
          expect(afterPartial.get(jeddah.id)).toMatchObject({
            enabled: 0,
            binding_revision: 3,
          });

          // Recover the remaining failed row using its refreshed revision 3.
          await bulkBar(page)
            .getByRole("button", {
              name: t("tenant.group.bulk.activateSelectedOpen"),
              exact: true,
            })
            .click();
          const recoverDialog = page.getByRole("dialog", {
            name: t("tenant.group.bulk.activateTitle.one", { count: num(1) }),
            exact: true,
          });
          const recoverResponse = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === bulkPath &&
              response.request().method() === "POST",
          );
          await recoverDialog
            .getByRole("button", {
              name: t("tenant.group.bulk.activateSelected"),
              exact: true,
            })
            .click();
          const recovered = await recoverResponse;
          expect(recovered.status()).toBe(200);
          expect(recovered.request().postDataJSON()).toEqual({
            ids: [jeddah.id],
            enabled: true,
            expectedRevisions: { [jeddah.id]: 3 },
          });
          await expect(
            workspace(page)
              .getByRole("status")
              .filter({
                hasText: t("tenant.group.bulk.activated.one", {
                  count: num(1),
                }),
              }),
          ).toBeVisible();

          const afterRecovery = await storedGroups(page);
          expect(afterRecovery.get(jeddah.id)).toMatchObject({
            enabled: 1,
            binding_revision: 4,
          });
          await open(page, "groups");
          await expect(rowSwitch(page, riyadh.name)).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          await expect(rowSwitch(page, jeddah.name)).toHaveAttribute(
            "aria-pressed",
            "true",
          );
        },
      );

      test(
        "saves 100 selected groups and rejects 101 in the browser and on the server",
        { tag: ["@tablet", "@tablet-only"] },
        async ({ page }) => {
          // 5 seeded groups + 96 extra synthetic bindings = 101 real stored groups.
          const seeded = await page.request.post("/api/fixture/reset", {
            data: { extraGroups: 96 },
          });
          expect(seeded.status()).toBe(200);
          const before = await storedGroups(page);
          expect(before.size).toBe(101);

          await open(page, "groups");
          await expect(page.locator("html")).toHaveAttribute("dir", direction);

          const loadMore = workspace(page).getByRole("button", {
            name: t("tenant.group.loadOlder"),
            exact: true,
          });
          // Header selection works even if the table renders only visible rows.
          await selectVisibleCheckbox(page).check();
          await expect(bulkBar(page)).toContainText(
            t("tenant.group.bulk.selected", { count: num(50) }),
          );
          await loadMore.click();
          await selectVisibleCheckbox(page).check();
          await expect(bulkBar(page)).toContainText(
            t("tenant.group.bulk.selected", { count: num(100) }),
          );
          const pauseOpen = bulkBar(page).getByRole("button", {
            name: t("tenant.group.bulk.pauseSelectedOpen"),
            exact: true,
          });
          const activateOpen = bulkBar(page).getByRole("button", {
            name: t("tenant.group.bulk.activateSelectedOpen"),
            exact: true,
          });
          await expect(pauseOpen).toBeEnabled();
          await expect(bulkBar(page)).not.toContainText(
            t("tenant.group.bulk.limit", { count: num(100) }),
          );

          // Loading the 101st row and selecting visible crosses the 100-row limit.
          await loadMore.click();
          await selectVisibleCheckbox(page).check();
          await expect(bulkBar(page)).toContainText(
            t("tenant.group.bulk.selected", { count: num(101) }),
          );
          await expect(bulkBar(page)).toContainText(
            t("tenant.group.bulk.limit", { count: num(100) }),
          );
          await expect(pauseOpen).toBeDisabled();
          await expect(activateOpen).toBeDisabled();

          // Unchecking the top row drops back to 100 and submits all 100 through the real route.
          await rowCheckbox(page, riyadh.name).uncheck();
          await expect(bulkBar(page)).toContainText(
            t("tenant.group.bulk.selected", { count: num(100) }),
          );
          await expect(pauseOpen).toBeEnabled();

          await pauseOpen.click();
          const confirm100 = page.getByRole("dialog", {
            name: t("tenant.group.bulk.pauseTitle", { count: num(100) }),
            exact: true,
          });
          const saved100 = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === bulkPath &&
              response.request().method() === "POST",
          );
          await confirm100
            .getByRole("button", {
              name: t("tenant.group.bulk.pauseSelected"),
              exact: true,
            })
            .click();
          const response100 = await saved100;
          expect(response100.status()).toBe(200);
          const body100 = (await response100.json()) as {
            requested: number;
            succeeded: number;
            failed: number;
            results: Array<{ id: string; ok: boolean }>;
          };
          expect(body100).toMatchObject({
            requested: 100,
            succeeded: 100,
            failed: 0,
          });
          expect(body100.results).toHaveLength(100);
          expect(body100.results.every((item) => item.ok)).toBe(true);
          await expect(
            workspace(page)
              .getByRole("status")
              .filter({
                hasText: t("tenant.group.bulk.paused", { count: num(100) }),
              }),
          ).toBeVisible();

          const after100 = await storedGroups(page);
          expect(after100.size).toBe(101);
          expect(after100.get(riyadh.id)).toMatchObject({
            enabled: 1,
            binding_revision: 1,
          });
          for (const [id, row] of after100) {
            if (id === riyadh.id) continue;
            expect(row).toMatchObject({ enabled: 0, binding_revision: 2 });
          }

          // Server boundary: 101 valid bindings with current revisions must return 400 VALIDATION_ERROR.
          const allIds = [...after100.keys()];
          const currentRevisions = Object.fromEntries(
            [...after100.entries()].map(([id, row]) => [
              id,
              row.binding_revision,
            ]),
          );
          const rejected101 = await page.request.post(bulkPath, {
            headers: { "idempotency-key": "boundary-101-rows" },
            data: {
              ids: allIds,
              enabled: false,
              expectedRevisions: currentRevisions,
            },
          });
          expect(rejected101.status()).toBe(400);
          expect(await rejected101.json()).toEqual({
            code: "VALIDATION_ERROR",
            error: "Select between 1 and 100 groups",
          });
          expect(await storedGroups(page)).toEqual(after100);
        },
      );
    }

    // Runs on desktop so supervisor lands in Playwright shard 1/3 = job tenant_admin,supervisor 3/3.
    if (role === "supervisor") {
      test("read-only roles see no bulk controls and are denied by the bulk toggle route @desktop-only", async ({
        page,
      }) => {
        const before = await storedGroups(page);
        await open(page, "groups");
        await expect(page.locator("html")).toHaveAttribute("dir", direction);

        await expect(
          workspace(page).locator('.select-column input[type="checkbox"]'),
        ).toHaveCount(0);
        await expect(bulkBar(page)).toHaveCount(0);
        await expect(rowSwitch(page, riyadh.name)).toBeDisabled();
        await expect(rowSwitch(page, jeddah.name)).toBeDisabled();

        for (const [index, enabled] of [false, true].entries()) {
          const denied = await page.request.post(bulkPath, {
            headers: { "idempotency-key": `supervisor-denied-${index}` },
            data: {
              ids: [riyadh.id, jeddah.id],
              enabled,
              expectedRevisions: { [riyadh.id]: 1, [jeddah.id]: 1 },
            },
          });
          expect(denied.status()).toBe(403);
        }

        expect(await storedGroups(page)).toEqual(before);
        await open(page, "groups");
        await expect(rowSwitch(page, riyadh.name)).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(rowSwitch(page, jeddah.name)).toHaveAttribute(
          "aria-pressed",
          "true",
        );
      });
    }
  });
}
