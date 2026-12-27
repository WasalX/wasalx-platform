import {
  expect,
  test,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../../lib/i18n/messages/en/index.ts";
import { createTranslator } from "../../lib/i18n/translate";
import { botEditor } from "./bot-editor.fixture";

const createdAt = "2026-11-28T08:00:00.000Z";
const directory = {
  id: "directory",
  name: "Service directory",
  kind: "HTTP_JSON",
  syncMode: "SCHEDULED",
  scheduleMinutes: 15,
  endpointUrl: "https://directory.example.test/clients",
  secretReference: "secret://configured/directory",
  fieldMapping: {},
};
const runningDirectory = {
  ...directory,
  id: "running-directory",
  name: "Running directory",
  secretReference: "secret://configured/running-directory",
};
const failedDirectory = {
  ...directory,
  id: "failed-directory",
  name: "Failed directory",
  secretReference: "secret://configured/failed-directory",
};
const integration = {
  id: "87000000-0000-4000-8000-000000000061",
  provider: directory.kind,
  display_name: directory.name,
  auth_scheme: "BEARER",
  binding_reference: directory.secretReference,
  state: "CONNECTED",
  revision: 7,
};
const routing = {
  id: "86000000-0000-4000-8000-000000000061",
  version: 1,
  revision: 2,
  state: "ACTIVE",
  created_at: createdAt,
  definition: {
    schemaVersion: 1,
    name: "Directory routing",
    fallback: { zammadGroupId: "2" },
    sources: [directory, runningDirectory, failedDirectory],
    clients: [],
  },
};
const draft = {
  ...routing,
  id: "86000000-0000-4000-8000-000000000062",
  version: 2,
  revision: 4,
  state: "DRAFT",
  definition: { ...routing.definition, sources: [directory] },
};
const sourceStatus = {
  source_id: directory.id,
  state: "ACTIVE",
  snapshot_revision: 8,
  latest_job_state: "SUCCEEDED",
  latest_job_attempts: 1,
};
const failedStatus = {
  ...sourceStatus,
  source_id: failedDirectory.id,
  latest_job_state: "FAILED_TERMINAL",
};
const action = {
  id: "83000000-0000-4000-8000-000000000061",
  action_key: "directory.lookup",
  name: "Directory lookup",
  revision: 3,
  kind: "HTTP_JSON",
  http_method: "GET",
  endpoint_url: "https://directory.example.test/clients",
  state: "ACTIVE",
};
const previousAction = {
  ...action,
  id: `${action.id}:2`,
  name: "Previous directory lookup",
  revision: 2,
  active: false,
};
const assignment = {
  id: "84000000-0000-4000-8000-000000000061",
  connection_id: "12000000-0000-4000-8000-000000000001",
  connection_name: "Directory support line",
  connection_state: "WORKING",
  provider: "WAHA",
  flow_name: "Directory support workflow",
  version: 1,
  zammad_group_id: "2",
  state: "ACTIVE",
  revision: 9,
  agent_prefix: "Agent:",
  agent_identity_placement: "HEADER",
};
const syncPath = `/api/client-routing/sources/${directory.id}/sync`;
const draftPath = `/api/client-routing/${draft.id}`;
const qualifyPath = `${draftPath}/sources/${directory.id}/qualify`;
const qualificationsPath = `${draftPath}/qualifications`;
const actionPath = `/api/bot-flows/actions/${action.action_key}`;
const historyPath = `${actionPath}/revisions`;
const restorePath = `${historyPath}/${previousAction.revision}/restore`;
const assignmentsPath = "/api/bot-flows/assignments";
const attributionPath = `${assignmentsPath}/${assignment.id}/attribution`;
const pluginCatalog = "**/api/bot-flows/actions/catalog?limit=50";

export function registerRoutingBotActionJourneys(
  locale: "en" | "ar",
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectNetworkFailure: (
    page: Page,
    path: string,
    status: number | string,
  ) => void,
) {
  if (!["tenant_owner", "tenant_admin", "auditor"].includes(role)) return;
  const t = createTranslator(
    locale === "ar" ? arabicMessages : englishMessages,
  );
  const draftLabel = t("routing.versions.version", {
    version: formatNumber(draft.version, locale),
  });
  const sourceCard = (page: Page, name: string) =>
    page
      .locator(".routing-source-list")
      .getByRole("listitem")
      .filter({ has: page.getByText(name, { exact: true }) });

  test.describe("Routing and workflow actions", () => {
    if (role === "tenant_admin") {
      test.beforeEach(async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-11-29T00:00:00.000Z"));
      });
    }
    test.beforeEach(async ({ page }) => {
      await page.route("**/api/client-routing/catalog?limit=25", (route) =>
        route.fulfill({ json: { items: [routing, draft], next_cursor: null } }),
      );
      await page.route("**/api/client-routing/sources", (route) =>
        route.fulfill({ json: [sourceStatus, failedStatus] }),
      );
      await page.route("**/api/client-routing/integrations", (route) =>
        route.fulfill({ json: [integration] }),
      );
      await page.route(`**${qualificationsPath}`, (route) =>
        route.fulfill({ json: [] }),
      );
      await page.route(pluginCatalog, (route) =>
        route.fulfill({ json: { items: [action], next_cursor: null } }),
      );
      await page.route(`**${assignmentsPath}`, (route) =>
        route.fulfill({ json: [assignment] }),
      );
    });

    if (role === "auditor") {
      test("auditor cannot sync, qualify, restore or edit attribution", async ({
        page,
      }) => {
        await open(page, "routing");
        const card = sourceCard(page, directory.name);
        await card
          .getByText(t("customers.source.details"), { exact: true })
          .click();
        await expect(
          card.getByText(
            t("routing.sources.revision", {
              revision: formatNumber(sourceStatus.snapshot_revision, locale),
            }),
            { exact: true },
          ),
        ).toBeVisible();
        await expect(
          card.getByRole("button", { name: t("routing.sources.syncNow") }),
        ).toHaveCount(0);
        const failed = sourceCard(page, failedDirectory.name);
        await expect(failed).toContainText(
          t("automation.status.failedTerminal"),
        );
        await expect(
          failed.getByRole("button", { name: t("routing.sources.retry") }),
        ).toHaveCount(0);
        await page.getByRole("button", { name: draftLabel }).click();
        await expect(
          card.getByText(t("routing.sources.qualification"), { exact: true }),
        ).toBeVisible();
        await expect(
          card.getByRole("button", { name: t("routing.sources.qualify") }),
        ).toHaveCount(0);

        await open(page, "plugins");
        const plugin = page
          .getByRole("article")
          .filter({ hasText: action.name });
        await expect(plugin).toBeVisible();
        // Version history is inside the configure dialog.
        await expect(
          plugin.getByRole("button", { name: t("plugins.actions.configure") }),
        ).toHaveCount(0);

        await open(page, "automation");
        await page
          .getByRole("tab", { name: t("bot.tabs.assignments") })
          .click();
        const row = page.locator(".bot-number-list li").filter({
          hasText: assignment.connection_name,
        });
        await expect(row).toBeVisible();
        await expect(
          row.getByRole("button", {
            name: t("bot.assignments.attribution.configure"),
          }),
        ).toHaveCount(0);
      });
      return;
    }

    test("source sync retries once and refreshes after a conflict", async ({
      page,
    }) => {
      const requests: Request[] = [];
      const refreshedRevision = sourceStatus.snapshot_revision + 1;
      await page.route("**/api/client-routing/sources", (route) =>
        route.fulfill({
          json: [
            {
              ...sourceStatus,
              state: requests.length === 2 ? "CONFLICT" : "ACTIVE",
              snapshot_revision:
                requests.length >= 2
                  ? refreshedRevision
                  : sourceStatus.snapshot_revision,
              latest_job_state: requests.length === 3 ? "QUEUED" : "SUCCEEDED",
            },
            {
              ...sourceStatus,
              source_id: runningDirectory.id,
              latest_job_state: "RUNNING",
            },
            failedStatus,
          ],
        }),
      );
      await page.route(`**${syncPath}`, (route) => {
        requests.push(route.request());
        if (requests.length === 1) {
          return route.fulfill({ status: 503, json: {} });
        }
        if (requests.length === 2) {
          return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
        }
        return route.fulfill({
          status: 202,
          json: { sourceId: directory.id, snapshotRevision: refreshedRevision },
        });
      });
      await open(page, "routing");
      const card = sourceCard(page, directory.name);
      const syncNow = t("routing.sources.syncNow");
      const retry = t("routing.sources.retry");
      const sync = card.getByRole("button", { name: syncNow, exact: true });
      const notice = page
        .getByRole("status")
        .getByText(t("routing.notice.syncRequested"), { exact: true });
      await expect(
        sourceCard(page, runningDirectory.name).getByRole("button", {
          name: syncNow,
          exact: true,
        }),
      ).toBeDisabled();
      await expect(
        sourceCard(page, failedDirectory.name).getByRole("button", {
          name: retry,
          exact: true,
        }),
      ).toBeEnabled();
      expectNetworkFailure(page, syncPath, 503);
      await sync.click();
      await expect(
        page.getByRole("alert").getByText(t("common.errors.unavailable")),
      ).toBeVisible();
      await expect(notice).toHaveCount(0);
      expectNetworkFailure(page, syncPath, 409);
      await sync.click();
      const alert = page.getByRole("alert").filter({
        hasText: t("common.errors.conflict"),
      });
      await expect(alert).toBeVisible();
      await expect(notice).toHaveCount(0);
      await alert
        .getByRole("button", { name: t("automation.common.reload") })
        .click();
      await card.getByRole("button", { name: retry, exact: true }).click();
      await expect(notice).toBeVisible();
      await expect(card).toContainText(t("automation.status.queued"));
      await expect(sync).toBeDisabled();
      expect(requests).toHaveLength(3);
      const key = requests[0].headers()["idempotency-key"];
      expect(key).toBeTruthy();
      for (const request of requests.slice(0, 2)) {
        expect(request.method()).toBe("POST");
        expect(request.postDataJSON()).toEqual({
          expectedSnapshotRevision: sourceStatus.snapshot_revision,
        });
        expect(request.headers()["idempotency-key"]).toBe(key);
      }
      expect(requests[2].method()).toBe("POST");
      expect(requests[2].postDataJSON()).toEqual({
        expectedSnapshotRevision: refreshedRevision,
      });
      const newKey = requests[2].headers()["idempotency-key"];
      expect(newKey).toBeTruthy();
      expect(newKey).not.toBe(key);
    });

    test("safe check reports failure and reloads the qualification", async ({
      page,
    }) => {
      const requests: Request[] = [];
      await page.route(`**${qualificationsPath}`, (route) =>
        route.fulfill({
          json:
            requests.length < 2
              ? []
              : [
                  {
                    routing_version_id: draft.id,
                    source_id: directory.id,
                    state: "QUEUED",
                  },
                ],
        }),
      );
      await page.route(`**${qualifyPath}`, (route) => {
        requests.push(route.request());
        if (requests.length === 1) {
          return route.fulfill({ status: 503, json: {} });
        }
        return route.fulfill({
          status: 202,
          json: { routingVersionId: draft.id, sourceId: directory.id },
        });
      });
      await open(page, "routing");
      await page.getByRole("button", { name: draftLabel }).click();
      const card = sourceCard(page, directory.name);
      const run = card.getByRole("button", {
        name: t("routing.sources.qualify"),
      });
      const requested = t("routing.notice.qualificationRequested", {
        source: directory.name,
      });
      const notice = page.getByRole("status").getByText(requested, {
        exact: true,
      });
      const notRun = card.getByText(t("routing.sources.qualificationNotRun"), {
        exact: true,
      });
      await expect(notRun).toBeVisible();
      expectNetworkFailure(page, qualifyPath, 503);
      await run.click();
      await expect(
        page.getByRole("alert").getByText(t("common.errors.unavailable")),
      ).toBeVisible();
      await expect(notice).toHaveCount(0);
      await expect(notRun).toBeVisible();
      await run.click();
      await expect(notice).toBeVisible();
      await expect(
        card.getByText(
          t("routing.sources.qualificationState", {
            state: t("automation.status.queued"),
          }),
          { exact: true },
        ),
      ).toBeVisible();
      await expect(run).toBeDisabled();
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(request.method()).toBe("POST");
        expect(request.postDataJSON()).toEqual({
          integrationId: integration.id,
          expectedIntegrationRevision: integration.revision,
          expectedRoutingRevision: draft.revision,
        });
      }
    });

    test("plugin restore confirms and retries after response loss", async ({
      page,
    }) => {
      const writes: Request[] = [];
      page.on("request", (request) => {
        if (
          request.method() !== "GET" &&
          new URL(request.url()).pathname.startsWith("/api/bot-flows/actions")
        ) {
          writes.push(request);
        }
      });
      await page.route(`**${actionPath}`, (route) =>
        route.fulfill({ json: action }),
      );
      await page.route(`**${historyPath}`, (route) =>
        route.fulfill({
          json: [
            { ...action, id: `${action.id}:3`, active: true },
            previousAction,
          ],
        }),
      );
      const restored = {
        ...action,
        name: previousAction.name,
        revision: action.revision + 1,
      };
      let current = action;
      await page.route(pluginCatalog, (route) =>
        route.fulfill({ json: { items: [current], next_cursor: null } }),
      );
      await page.route(`**${restorePath}`, (route) => {
        if (current === action) {
          current = restored;
          return route.abort("failed");
        }
        return route.fulfill({
          json: {
            actionKey: action.action_key,
            revision: restored.revision,
            duplicate: true,
          },
        });
      });
      await open(page, "plugins");
      await page
        .getByRole("button", { name: t("plugins.actions.configure") })
        .click();
      const dialog = page.getByRole("dialog");
      await expect(
        dialog.getByRole("heading", { name: t("plugins.history.title") }),
      ).toBeVisible();
      const restore = dialog
        .getByRole("listitem")
        .filter({ hasText: previousAction.name })
        .getByRole("button", {
          name: t("plugins.history.restore"),
          exact: true,
        });
      const confirmation = page.getByRole("alertdialog", {
        name: t("plugins.history.confirmTitle", {
          revision: previousAction.revision,
        }),
      });
      const confirm = confirmation.getByRole("button", {
        name: t("plugins.history.confirm"),
      });
      await restore.click();
      await expect(confirmation).toBeVisible();
      expect(writes).toHaveLength(0);
      await confirmation
        .getByRole("button", {
          name: t("automation.common.cancel"),
          exact: true,
        })
        .click();
      await expect(confirmation).toHaveCount(0);
      expect(writes).toHaveLength(0);

      await restore.click();
      expectNetworkFailure(page, restorePath, "net::ERR_FAILED");
      await confirm.click();
      const notice = page.getByText(
        t("plugins.history.restored", { revision: previousAction.revision }),
        { exact: true },
      );
      await expect(
        dialog.getByText(t("common.errors.network"), { exact: true }),
      ).toBeVisible();
      await expect(notice).toHaveCount(0);
      await confirm.click();
      await expect(dialog).toBeHidden();
      await expect(notice).toBeVisible();
      await expect(
        page.getByRole("article").getByText(restored.name, { exact: true }),
      ).toBeVisible();
      expect(writes).toHaveLength(2);
      const key = writes[0].headers()["idempotency-key"];
      expect(key).toBeTruthy();
      for (const request of writes) {
        expect(new URL(request.url()).pathname).toBe(restorePath);
        expect(request.method()).toBe("POST");
        expect(request.postDataJSON()).toEqual({
          expectedRevision: action.revision,
        });
        expect(request.headers()["idempotency-key"]).toBe(key);
      }
    });

    if (role === "tenant_admin") {
      test.describe("Catalogue errors in draft editors", () => {
        async function blockWrites(page: Page) {
          const writes: string[] = [];
          await page.clock.setFixedTime(new Date(createdAt));
          await page.route(
            /\/api\/(?:client-routing|bot-flows(?:\/actions(?:\/credential)?)?)$/u,
            (route) => {
              if (route.request().method() === "GET") return route.fallback();
              writes.push(new URL(route.request().url()).pathname);
              return route.abort();
            },
          );
          return writes;
        }

        async function submitInvalid(form: Locator, saveLabel: string) {
          const save = form.getByRole("button", {
            name: saveLabel,
            exact: true,
          });
          await expect(form).toHaveJSProperty("noValidate", true);
          await expect(form.locator(".field-error")).toHaveCount(0);
          await expect(save).toBeEnabled();
          await save.click();
          return save;
        }

        async function expectRejected(
          field: Locator,
          label: string,
          message: string,
        ) {
          const wrapper = field.locator("xpath=parent::label");
          const error = wrapper.locator(".field-error");
          await expect(wrapper.locator("span[aria-hidden=true]")).toHaveText(
            t("common.forms.required"),
          );
          await expect(field).toHaveAccessibleName(label);
          await expect(field).toHaveAttribute("aria-invalid", "true");
          await expect(error).toBeVisible();
          await expect(error).toHaveText(message);
          await expect(error).toHaveCSS(
            "direction",
            locale === "ar" ? "rtl" : "ltr",
          );
          const description = await field.getAttribute("aria-describedby");
          expect(description?.split(" ")[0]).toBe(
            await error.getAttribute("id"),
          );
          expect(
            await field.evaluate((element) => {
              const id = element
                .getAttribute("aria-describedby")
                ?.split(" ")[0];
              return (
                id && document.getElementById(id) === element.nextElementSibling
              );
            }),
          ).toBe(true);
        }

        test("plugin action links key errors before help and validates the endpoint and credential", async ({
          page,
        }) => {
          const writes = await blockWrites(page);
          await open(page, "plugins");
          await page
            .getByRole("button", {
              name: t("plugins.actions.new"),
              exact: true,
            })
            .click();
          const form = page.locator("form.plugin-action-form");
          const name = form.locator("#bot-action-name");
          const plugin = form.locator("#bot-plugin-key");
          const actionKey = form.locator("#bot-action-key");
          await plugin.clear();
          const save = await submitInvalid(form, t("bot.actionForm.save"));
          await expect(name).toBeFocused();
          await expectRejected(
            name,
            t("bot.actionForm.name"),
            t("automation.fields.enter"),
          );
          await expectRejected(
            plugin,
            t("plugins.form.pluginKey"),
            t("automation.fields.enter"),
          );
          await expect(plugin).toHaveAccessibleDescription(
            `${t("automation.fields.enter")} ${t("plugins.form.pluginKeyHelp")}`,
          );
          await expectRejected(
            actionKey,
            t("plugins.form.actionKey"),
            t("automation.fields.enter"),
          );
          await expectRejected(
            form.locator("#bot-action-endpoint"),
            t("bot.actionForm.endpoint"),
            t("automation.fields.https"),
          );
          await name.fill(action.name);
          await plugin.fill("directory");
          await expect(plugin).toHaveAccessibleDescription(
            t("plugins.form.pluginKeyHelp"),
          );
          await expect(plugin).not.toHaveAttribute("aria-invalid", "true");
          await actionKey.fill("Bad key");
          await save.click();
          await expect(actionKey).toBeFocused();
          await expectRejected(
            actionKey,
            t("plugins.form.actionKey"),
            t("automation.fields.actionKey"),
          );
          await actionKey.fill("lookup");
          await form.locator("#bot-action-endpoint").fill(action.endpoint_url);
          await form.locator("#bot-action-auth").selectOption("BEARER");
          const credential = form.locator("#bot-action-credential");
          await credential.fill("short");
          await save.click();
          await expect(credential).toBeFocused();
          await expectRejected(
            credential,
            t("plugins.form.credential"),
            t("automation.fields.credential"),
          );
          expect(writes).toEqual([]);
        });

        test("routing draft identifies the version, source and collapsed source ID", async ({
          page,
        }) => {
          const writes = await blockWrites(page);
          await open(page, "routing");
          await page
            .getByRole("button", {
              name: t("routing.versions.new"),
              exact: true,
            })
            .click();
          const form = page.locator("form.routing-editor");
          const name = form.getByLabel(t("routing.editor.versionName"), {
            exact: true,
          });
          await form
            .getByRole("button", {
              name: new RegExp(`^${t("customers.step.sources")}`, "u"),
            })
            .click();
          const source = form
            .getByLabel(t("routing.editor.displayName"), { exact: true })
            .first();
          await source.clear();
          const advanced = form
            .getByText(t("routing.editor.advancedSource"), { exact: true })
            .first();
          await advanced.click();
          const sourceId = form
            .getByLabel(t("routing.editor.sourceId"), { exact: true })
            .first();
          await sourceId.fill("Bad ID");
          await advanced.evaluate((summary) => {
            summary.closest("details")!.open = false;
          });
          await form
            .getByRole("button", {
              name: new RegExp(`^${t("routing.clients.title")}`, "u"),
            })
            .click();
          await name.fill("   ");
          const save = await submitInvalid(form, t("routing.editor.create"));
          await expect(name).toBeFocused();
          await expectRejected(
            name,
            t("routing.editor.versionName"),
            t("automation.fields.enter"),
          );
          await name.fill("Directory draft");
          await save.click();
          await expect(source).toBeFocused();
          await expectRejected(
            source,
            t("routing.editor.displayName"),
            t("automation.fields.enter"),
          );
          await source.fill(directory.name);
          await save.click();
          await expect(sourceId).toBeFocused();
          await expectRejected(
            sourceId,
            t("routing.editor.sourceId"),
            t("automation.fields.identifier"),
          );
          expect(writes).toEqual([]);
        });

        test("flow draft keeps numeric and nested choice checks after correcting its name", async ({
          page,
        }) => {
          const writes = await blockWrites(page);
          await open(page, "automation");
          await page
            .getByRole("button", { name: t("bot.flows.new"), exact: true })
            .click();
          const editor = botEditor(page);
          const form = editor.form;
          await editor.openSettings();
          const advanced = form.getByText(t("bots.step.advanced"), {
            exact: true,
          });
          await advanced.click();
          const steps = form.locator("#bot-flow-max-steps");
          await steps.fill("1.5");
          await advanced.evaluate((summary) => {
            summary.closest("details")!.open = false;
          });
          await editor.openStep("welcome");
          const prompt = form.locator("#bot-node-welcome-prompt");
          await prompt.clear();
          await editor.closePanel();
          const name = form.locator("#bot-flow-name");
          await name.clear();
          const save = await submitInvalid(form, t("bot.editor.save"));
          await expect(name).toBeFocused();
          await expectRejected(
            name,
            t("bot.editor.name"),
            t("automation.fields.enter"),
          );
          await name.fill("Directory flow");
          await save.click();
          await expect(prompt).toBeFocused();
          await expectRejected(
            prompt,
            t("bot.node.question"),
            t("automation.fields.enter"),
          );
          await prompt.fill(t("bot.starter.support.prompt"));
          await editor.closePanel();
          await save.click();
          await expect(steps).toBeFocused();
          await expectRejected(
            steps,
            t("bot.editor.maxSteps"),
            t("automation.fields.integer", {
              min: formatNumber(1, locale),
              max: formatNumber(100, locale),
            }),
          );
          await expect(steps).toHaveAttribute(
            "aria-describedby",
            "bot-flow-max-steps-error bot-flow-max-steps-help",
          );
          await steps.fill("30");
          await expect(steps).toHaveAccessibleDescription(
            t("bot.editor.maxStepsHelp"),
          );
          await expect(form.locator(".field-error")).toHaveCount(0);
          expect(writes).toEqual([]);
        });
      });
      return;
    }

    test("attribution previews placement and keeps edits on conflict", async ({
      page,
    }) => {
      const requests: Request[] = [];
      await page.route(`**${attributionPath}`, (route) => {
        requests.push(route.request());
        return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
      });
      await open(page, "automation");
      await page.getByRole("tab", { name: t("bot.tabs.assignments") }).click();
      await page
        .getByRole("button", {
          name: t("bot.assignments.attribution.configure"),
        })
        .click();
      const dialog = page.getByRole("dialog", {
        name: t("bot.assignments.attribution.title", {
          name: assignment.connection_name,
        }),
      });
      const prefix = dialog.getByRole("textbox", {
        name: t("bot.assignments.attribution.prefix"),
      });
      const placement = dialog.getByRole("combobox", {
        name: t("bot.assignments.attribution.placement"),
      });
      const save = dialog.getByRole("button", {
        name: t("bot.assignments.attribution.save"),
      });
      const preview = dialog.locator(".bot-attribution-preview bdi");
      const example = t("bot.assignments.attribution.messageExample");
      const label = locale === "ar" ? "الدعم:" : "Support:";
      const agent = `${label} ${t("bot.assignments.attribution.agentExample")}`;
      // #1510: Save stays enabled; a blank label shows its catalogue error, linked before the help, and takes focus.
      const prefixError = dialog.locator("#bot-assignment-agent-prefix-error");
      await expect(
        dialog.locator("#bot-assignment-agent-prefix-label"),
      ).toHaveText(
        `${t("bot.assignments.attribution.prefix")} ${t("common.forms.required")}`,
      );
      await prefix.fill("   ");
      await expect(prefixError).toHaveCount(0);
      await expect(save).toBeEnabled();
      await save.click();
      await expect(prefixError).toHaveText(
        t("bot.assignments.attribution.prefixRequired"),
      );
      await expect(prefixError).toBeVisible();
      expect(
        await prefixError.evaluate((node) => getComputedStyle(node).direction),
      ).toBe(locale === "ar" ? "rtl" : "ltr");
      await expect(prefix).toHaveAttribute("aria-invalid", "true");
      await expect(prefix).toHaveAttribute(
        "aria-describedby",
        "bot-assignment-agent-prefix-error bot-assignment-agent-prefix-help",
      );
      await expect(prefix).toHaveAccessibleDescription(
        new RegExp(`^${t("bot.assignments.attribution.prefixRequired")}`, "u"),
      );
      await expect(prefix).toBeFocused();
      expect(requests).toHaveLength(0);
      // The server's label rule also rejects a pasted control character; the form names it first.
      await prefix.fill("Agent\u0001");
      await expect(prefixError).toHaveText(t("common.forms.controlCharacters"));
      await save.click();
      await expect(prefix).toBeFocused();
      expect(requests).toHaveLength(0);
      await prefix.fill(` ${label} `);
      await expect(prefixError).toHaveCount(0);
      await expect(prefix).not.toHaveAttribute("aria-invalid", "true");
      await expect(preview).toHaveText(`${agent}\n${example}`);
      if (locale === "ar") await expect(preview).toHaveCSS("direction", "rtl");
      await placement.selectOption("FOOTER");
      await expect(preview).toHaveText(`${example}\n${agent}`);
      await placement.selectOption("OFF");
      await expect(preview).toHaveText(
        t("bot.assignments.attribution.previewOff"),
      );
      await placement.selectOption("FOOTER");
      expectNetworkFailure(page, attributionPath, 409);
      await save.click();
      await expect(dialog.getByRole("alert")).toHaveText(
        t("common.errors.conflict"),
      );
      await expect(prefix).toHaveValue(` ${label} `);
      await expect(placement).toHaveValue("FOOTER");
      await expect(
        page.getByText(t("bot.assignments.attribution.notice"), {
          exact: true,
        }),
      ).toHaveCount(0);
      expect(requests).toHaveLength(1);
      expect(requests[0].method()).toBe("POST");
      expect(requests[0].postDataJSON()).toEqual({
        agentPrefix: label,
        agentIdentityPlacement: "FOOTER",
        expectedRevision: assignment.revision,
      });
    });
  });
}
