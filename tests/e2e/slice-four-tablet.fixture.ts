import { botRow } from "./bot-navigation.fixture";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MetaCustomerPolicyView } from "../../lib/control-plane-data";
import { formatNumber } from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { tenantWorkspace } from "./tenant-view-ready";

const tablet = { tag: ["@tablet", "@tablet-only"] };
const ready = '[data-application-ready="true"]';
const flowPath = "/api/bot-flows";
const flowCatalog = `${flowPath}/catalog?limit=25`;
const routingPath = "/api/client-routing";
const ruleSets = "/api/rule-sets?limit=200";
const retiredRuleSet = "62000000-0000-4000-8000-000000000001";
const deliveryId = "16000000-0000-4000-8000-000000000003";
const deliveryPath = `/api/deliveries/${deliveryId}`;
const reviewPath = "/api/reviews/11111111-1111-4111-8111-111111111111";
const metaConnection = "12000000-0000-4000-8000-000000000081";
const metaPath = `/api/connections/${metaConnection}`;
const policyPath = `${metaPath}/meta/billing-policy`;

type Workflow = { flow_version_id: string; name: string; state: string };
type RouteVersion = {
  id: string;
  version: number;
  state: string;
  revision: number;
};
type RuleSet = RouteVersion & {
  rules: unknown[];
  rollback_source_rule_set_id: string | null;
};

function button(scope: Page | Locator, name: string) {
  return scope.getByRole("button", { name, exact: true });
}

async function read<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  expect(response.ok(), `read ${path} (HTTP ${response.status()})`).toBe(true);
  return response.json();
}

async function expectAudit(page: Page, action: string, target: string) {
  const events = await read<{ action: string; target: string }[]>(
    page,
    "/api/audit",
  );
  expect(
    events.filter(
      (event) => event.action === action && event.target === target,
    ),
  ).toHaveLength(1);
}

export function registerSliceFourTabletJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role === "tenant_owner") return;

  const t = createTranslator(getMessages(locale));
  const expectTablet = async (page: Page) => {
    expect(page.viewportSize()?.width).toBe(820);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      locale === "ar" ? "rtl" : "ltr",
    );
  };

  if (role === "tenant_admin") {
    test(
      "tablet workflow recovers a local edit and saves one audited draft",
      tablet,
      async ({ page }) => {
        const name =
          locale === "ar"
            ? "مسودة الدعم على الجهاز اللوحي"
            : "Tablet support draft";
        const start = button(page, t("bot.flows.new"));
        const editor = page.locator("form.bot-flow-editor");
        const heading = editor.getByRole("heading", {
          name: t("bot.editor.title"),
          exact: true,
        });
        const field = editor.getByLabel(t("bot.editor.name"), { exact: true });
        const save = button(editor, t("bot.editor.save"));
        const close = button(editor, t("bot.editor.close"));
        const savedDrafts = async () =>
          (await read<{ items: Workflow[] }>(page, flowCatalog)).items.filter(
            (row) => row.name === name,
          );
        const writes: string[] = [];

        await page.route(`**${flowPath}`, (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          writes.push(route.request().headers()["idempotency-key"]);
          if (writes.length === 1)
            return route.fulfill({ status: 503, json: {} });
          return route.fallback();
        });

        await open(page, "automation");
        await expectTablet(page);
        await start.click();
        await expect(heading).toBeFocused();
        await field.fill(name);
        await expect(
          editor.locator(".workflow-draft-state").getByRole("status"),
        ).toHaveText(t("bot.editor.draftSaved"));
        await open(page, "automation");
        await start.click();
        await expect(heading).toBeFocused();
        await expect(field).toHaveValue(name);
        await expect(
          page.getByText(t("bot.notice.recovered"), { exact: true }),
        ).toBeVisible();

        await close.click();
        const discard = page.getByRole("dialog", {
          name: t("bot.editor.discardTitle"),
          exact: true,
        });
        const keep = button(discard, t("bot.editor.keepEditing"));
        await expect(keep).toBeFocused();
        await keep.click();
        await expect(discard).toHaveCount(0);
        await expect(field).toHaveValue(name);
        expect(writes).toEqual([]);

        expectFailure(page, flowPath, 503);
        await save.click();
        await expect(page.locator("#bot-feedback")).toContainText(
          t("common.errors.unavailable"),
        );
        await expect(field).toHaveValue(name);
        expect(await savedDrafts()).toEqual([]);
        await save.click();
        await expect(editor).toHaveCount(0);

        const drafts = await savedDrafts();
        expect(drafts).toHaveLength(1);
        const draft = drafts[0];
        expect(writes).toEqual([
          expect.stringMatching(/^[0-9a-f-]{36}$/u),
          writes[0],
        ]);
        expect(
          await read(page, `${flowPath}/${draft.flow_version_id}`),
        ).toMatchObject({
          state: "DRAFT",
          version: 1,
          definition: { name },
        });
        await expectAudit(page, "bot_flow.created", draft.flow_version_id);
        await open(page, "automation");
        const card = botRow(page, name);
        await expect(card).toContainText(t("botList.state.off"));
        await expect(card).toContainText(t("botList.state.draft"));
      },
    );

    test(
      "tablet routing saves and activates an immutable client routing version",
      tablet,
      async ({ page }) => {
        const name =
          locale === "ar"
            ? "توجيه الدعم على الجهاز اللوحي"
            : "Tablet support routing";
        const versions = () =>
          read<{ items: RouteVersion[] }>(
            page,
            `${routingPath}/catalog?limit=25`,
          );
        const before = (await versions()).items;
        const initial = before.find((row) => row.state === "ACTIVE");
        if (!initial)
          throw new Error("The fixture has no active routing version");
        const posts: string[] = [];
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (request.method() === "POST" && path.startsWith(routingPath))
            posts.push(path);
        });

        await open(page, "routing");
        await expectTablet(page);
        await button(page, t("routing.versions.new")).click();
        await expect(
          page.getByRole("heading", {
            name: t("routing.editor.title"),
            exact: true,
          }),
        ).toBeFocused();
        await page
          .getByLabel(t("routing.editor.versionName"), { exact: true })
          .fill(name);
        await button(page, t("routing.editor.create")).click();
        const routingStatus = page
          .locator(".routing-workspace")
          .getByRole("status");
        await expect(
          routingStatus.getByText(t("routing.notice.created"), { exact: true }),
        ).toBeVisible();

        const rows = (await versions()).items;
        const drafts = rows.filter(
          (row) => !before.some(({ id }) => id === row.id),
        );
        expect(drafts).toHaveLength(1);
        const draft = drafts[0];
        expect(draft).toMatchObject({ state: "DRAFT", revision: 1 });
        const path = `${routingPath}/${draft.id}`;
        const draftState = await read<{
          state: string;
          definition: { name: string };
        }>(page, path);
        expect(draftState).toMatchObject({
          state: "DRAFT",
          definition: { name },
        });

        const review = button(page, t("routing.detail.review"));
        const confirm = page.getByRole("dialog").filter({
          has: button(page, t("routing.activation.confirm")),
        });
        const cancel = button(confirm, t("automation.common.cancel"));
        await review.click();
        await expect(cancel).toBeFocused();
        await cancel.click();
        await expect(confirm).toHaveCount(0);
        expect(posts).toEqual([routingPath]);
        expect(await read(page, path)).toEqual(draftState);

        await review.click();
        await button(confirm, t("routing.activation.confirm")).click();
        await expect(
          routingStatus.getByText(t("routing.notice.activated"), {
            exact: true,
          }),
        ).toBeVisible();
        expect(posts).toEqual([routingPath, `${path}/activate`]);
        expect(await read(page, path)).toMatchObject({
          state: "ACTIVE",
          revision: 2,
          definition: draftState.definition,
        });
        expect(await read(page, `${routingPath}/${initial.id}`)).toMatchObject({
          state: "RETIRED",
        });
        await open(page, "routing");
        await expect(
          page.locator(".routing-detail").getByRole("heading", {
            name: t("routing.detail.title", {
              name,
              version: formatNumber(draft.version, locale),
            }),
            exact: true,
          }),
        ).toBeVisible();
      },
    );

    test(
      "tablet rule rollback copies the retired version and records its audit event",
      tablet,
      async ({ page }) => {
        const readRules = () => read<RuleSet[]>(page, ruleSets);
        const before = await readRules();
        const source = before.find((row) => row.id === retiredRuleSet)!;
        const previous = before.find((row) => row.state === "ACTIVE")!;
        expect(source.state).toBe("RETIRED");
        const path = `/api/rule-sets/${source.id}/rollback`;
        const writes: unknown[] = [];
        await page.route(`**${path}`, (route) => {
          writes.push(route.request().postDataJSON());
          return route.fallback();
        });

        await open(page, "rules");
        await expectTablet(page);
        const compare = button(page, t("tenant.rules.compareVersions"));
        const history = page.getByRole("dialog", {
          name: t("tenant.rules.governance.title"),
          exact: true,
        });
        const versionLabel = (version: number) =>
          t("tenant.rules.versionShort") + formatNumber(version, locale);
        const rowFor = (version: number) =>
          history.locator(".rule-version-list > article").filter({
            has: page.getByText(versionLabel(version), { exact: true }),
          });
        await compare.click();
        await rowFor(source.version)
          .getByRole("button", {
            name: t("tenant.rules.actions.rollbackEllipsis"),
            exact: true,
          })
          .click();
        const confirmation = history.getByRole("alertdialog");
        const proceed = button(
          confirmation,
          t("tenant.rules.actions.createRollback"),
        );
        const cancel = button(confirmation, t("tenant.rules.actions.cancel"));
        await expect(
          confirmation.getByText(t("tenant.rules.readiness.passed"), {
            exact: true,
          }),
        ).toBeVisible();
        await expect(proceed).toBeDisabled();
        await cancel.click();
        await expect(confirmation).toHaveCount(0);
        expect(writes).toEqual([]);
        expect(await readRules()).toEqual(before);

        await rowFor(source.version)
          .getByRole("button", {
            name: t("tenant.rules.actions.rollbackEllipsis"),
            exact: true,
          })
          .click();
        await confirmation.getByRole("textbox").fill("ROLLBACK");
        await proceed.click();
        await expect(history.getByRole("status")).toContainText(
          t("tenant.rules.notice.restored", {
            version: formatNumber(source.version, locale),
          }),
        );
        expect(writes).toEqual([
          expect.objectContaining({
            expectedSourceRevision: source.revision,
            expectedActiveRuleSetId: previous.id,
            expectedActiveRevision: previous.revision,
          }),
        ]);
        const after = await readRules();
        const restored = after.find(
          (row) => row.rollback_source_rule_set_id === source.id,
        )!;
        expect(restored).toMatchObject({
          state: "ACTIVE",
          rules: source.rules,
        });
        expect(after.find((row) => row.id === source.id)).toEqual(source);
        expect(after.find((row) => row.id === previous.id)).toMatchObject({
          state: "RETIRED",
        });
        await expectAudit(page, "rule_set.rolled_back", restored.id);
        await open(page, "rules");
        await compare.click();
        await expect(rowFor(restored.version)).toContainText(
          t("common.status.active"),
        );
      },
    );
  }

  if (role === "supervisor") {
    test(
      "tablet delivery retry and review discard persist after recovery and cancellation",
      tablet,
      async ({ page }) => {
        const original = await read<{ state: string; attempts: number }>(
          page,
          deliveryPath,
        );
        expect(original.state).toBe("FAILED_RETRYABLE");
        const retryPath = `${deliveryPath}/retry`;
        const keys: string[] = [];
        await page.route(`**${retryPath}`, (route) => {
          keys.push(route.request().headers()["idempotency-key"]);
          if (keys.length === 1)
            return route.fulfill({ status: 503, json: {} });
          return route.fallback();
        });

        await open(page, "deliveries");
        await expectTablet(page);
        const delivery = page
          .getByRole("row")
          .filter({ hasText: "Returns approvals" });
        expectFailure(page, retryPath, 503);
        await button(delivery, t("tenant.deliveries.actions.retry")).click();
        const retrySameRequest = button(
          page.getByRole("alert"),
          t("tenant.actions.retrySameRequest"),
        );
        await expect(retrySameRequest).toBeEnabled();
        expect(await read(page, deliveryPath)).toEqual(original);
        await retrySameRequest.click();
        await expect(page.locator(".toast[role=status]")).toContainText(
          t("tenant.deliveries.retryScheduled"),
        );
        expect(keys).toEqual([
          expect.stringMatching(/^[0-9a-f-]{36}$/u),
          keys[0],
        ]);
        expect(await read(page, deliveryPath)).toMatchObject({
          state: "QUEUED",
          attempts: original.attempts + 1,
        });
        await expectAudit(page, "delivery.retry_requested", deliveryId);
        await open(page, "deliveries");
        await expect(delivery).toContainText(t("activity.status.waiting"));

        const review = await read<{ state: string; version: number }>(
          page,
          reviewPath,
        );
        expect(review.state).toBe("OPEN");
        const reviewButton = page.getByRole("button", {
          name: t("tenant.deliveries.operatorReview"),
        });
        await reviewButton.click();
        const reason = t(
          "tenant.deliveries.review.reason.identifier_limit_exceeded",
        );
        const row = page.getByRole("row").filter({ hasText: reason });
        await row
          .getByRole("button", {
            name: t("tenant.deliveries.review.review"),
            exact: true,
          })
          .click();
        const detail = page.getByRole("dialog", { name: reason, exact: true });
        await expect(
          detail.getByRole("heading", {
            name: t("tenant.deliveries.review.safeEvidence"),
            exact: true,
          }),
        ).toBeVisible();
        const discard = button(
          detail,
          t("tenant.deliveries.review.discardEllipsis"),
        );
        const confirmation = detail.getByRole("alertdialog", {
          name: t("tenant.deliveries.review.confirmDiscardLabel"),
          exact: true,
        });
        const discardWrites: unknown[] = [];
        await page.route(`**${reviewPath}/discard`, (route) => {
          discardWrites.push(route.request().postDataJSON());
          return route.fallback();
        });
        await discard.click();
        await button(
          confirmation,
          t("tenant.deliveries.actions.cancel"),
        ).click();
        await expect(confirmation).toHaveCount(0);
        expect(discardWrites).toEqual([]);
        expect(await read(page, reviewPath)).toEqual(review);

        await discard.click();
        await button(
          confirmation,
          t("tenant.deliveries.review.confirmDiscard"),
        ).click();
        await expect(detail).toHaveCount(0);
        expect(discardWrites).toEqual([{ expectedVersion: review.version }]);
        expect(await read(page, reviewPath)).toMatchObject({
          state: "DISCARDED",
          version: review.version + 1,
        });
        await open(page, "deliveries");
        await reviewButton.click();
        await expect(
          row.getByText(t("tenant.status.discarded"), { exact: true }),
        ).toBeVisible();
      },
    );
  }

  if (role === "agent" || role === "auditor") {
    test(
      "tablet read-only workflow, routing, rules and delivery views make zero writes",
      tablet,
      async ({ page }) => {
        const catalog = `${routingPath}/catalog?limit=25`;
        const paths = [flowCatalog, catalog, ruleSets, deliveryPath];
        if (role === "auditor") paths.push(reviewPath, "/api/audit");
        const snapshots = await Promise.all(
          paths.map((path) => read(page, path)),
        );
        const browserWrites: string[] = [];
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (
            request.method() === "POST" &&
            /^\/api\/(?:bot-flows|client-routing|rule-sets|deliveries|reviews)(?:\/|$)/u.test(
              path,
            )
          ) {
            browserWrites.push(path);
          }
        });
        await page.route(`**${flowCatalog}`, (route) =>
          route.fulfill({ json: { items: [], next_cursor: null } }),
        );

        await open(page, "automation");
        await expectTablet(page);
        const flows = tenantWorkspace(page).locator("#bot-panel-flows");
        await expect(
          flows.getByText(t("bot.flows.emptyTitle"), { exact: true }),
        ).toBeVisible();
        await expect(button(flows, t("bot.flows.new"))).toHaveCount(0);
        await expect(
          flows.getByLabel(t("bot.flows.starter"), { exact: true }),
        ).toHaveCount(0);

        await open(page, "routing");
        await expect(
          page.locator(".routing-detail").getByRole("heading").first(),
        ).toBeVisible();
        await expect(button(page, t("routing.versions.new"))).toHaveCount(0);
        const search = page.getByLabel(t("routing.clients.searchLabel"), {
          exact: true,
        });
        await search.fill("no-such-tablet-client");
        await expect(
          page.getByText(t("routing.clients.noMatchTitle"), { exact: true }),
        ).toBeVisible();

        await open(page, "rules");
        await button(page, t("tenant.rules.compareVersions")).click();
        const history = page.getByRole("dialog", {
          name: t("tenant.rules.governance.title"),
          exact: true,
        });
        await expect(
          history.locator(".rule-version-list > article").first(),
        ).toBeVisible();
        for (const action of [
          "clone",
          "activateEllipsis",
          "rollbackEllipsis",
        ] as const) {
          await expect(
            button(history, t(`tenant.rules.actions.${action}`)),
          ).toHaveCount(0);
        }

        await open(page, "deliveries");
        const delivery = page
          .getByRole("row")
          .filter({ hasText: "Returns approvals" });
        await expect(delivery).toBeVisible();
        await expect(
          button(delivery, t("tenant.deliveries.actions.retry")),
        ).toHaveCount(0);
        const reviewButton = page.getByRole("button", {
          name: t("tenant.deliveries.operatorReview"),
        });
        if (role === "auditor") {
          await expect(
            button(delivery, t("tenant.deliveries.actions.revealEllipsis")),
          ).toHaveCount(0);
          await reviewButton.click();
          const reason = t(
            "tenant.deliveries.review.reason.identifier_limit_exceeded",
          );
          await page
            .getByRole("row")
            .filter({ hasText: reason })
            .getByRole("button", {
              name: t("tenant.deliveries.review.review"),
              exact: true,
            })
            .click();
          const detail = page.getByRole("dialog", {
            name: reason,
            exact: true,
          });
          await expect(
            button(detail, t("tenant.deliveries.review.discardEllipsis")),
          ).toBeDisabled();
        } else {
          await expect(reviewButton).toHaveCount(0);
        }
        expect(browserWrites).toEqual([]);

        for (const [path, permission, data] of [
          [
            flowPath,
            "bot:write",
            {
              schemaVersion: 1,
              name: "Denied draft",
              start: "end",
              maxSteps: 5,
              nodes: [{ id: "end", type: "end" }],
            },
          ],
          [
            routingPath,
            "bot:write",
            {
              schemaVersion: 1,
              name: "Denied routing",
              fallback: { zammadGroupId: "2" },
              sources: [],
              clients: [],
            },
          ],
          [
            `/api/rule-sets/${retiredRuleSet}/rollback`,
            "rule:write",
            { expectedSourceRevision: 2, confirmation: "ROLLBACK" },
          ],
          [`${deliveryPath}/retry`, "delivery:retry", {}],
          [`${reviewPath}/discard`, "review:write", { expectedVersion: 1 }],
        ] as const) {
          const response = await page.request.post(path, {
            data,
            headers: { "idempotency-key": "tablet-role-denial" },
          });
          expect(response.status(), path).toBe(403);
          expect(await response.json()).toEqual({
            error: `Role ${role} lacks ${permission}`,
          });
        }
        expect(
          await Promise.all(paths.map((path) => read(page, path))),
        ).toEqual(snapshots);
      },
    );
  }

  if (role !== "supervisor") {
    test(
      "tablet managed Meta terms require current consent and retain held intent",
      tablet,
      async ({ page }) => {
        const choice = {
          choiceId: "23000000-0000-4000-8000-000000000081",
          kind: "OWN_SOLUTION_PARTNER_LINE",
          evidenceMode: "SIMULATED",
          expiresAt: "2099-01-01T00:00:00Z",
          documentSha256: "a".repeat(64),
          documentText:
            "Synthetic payment terms for a managed WhatsApp account.",
        } as const;
        let view: MetaCustomerPolicyView = {
          enrolled: true,
          mode: "CUSTOMER",
          revision: 1,
          state: "SUCCEEDED",
          sendReady: false,
          paymentMethod: "NONE",
          checkedAt: null,
          actualPayer: "UNVERIFIED",
          customerOwnership: "UNVERIFIED",
          managedAvailable: true,
          managedChoices: [choice],
        };
        const requests: { key: string; body: unknown }[] = [];
        const reads: MetaCustomerPolicyView[] = [];
        await page.route(`**${metaPath}`, (route) =>
          route.fulfill({
            json: {
              id: metaConnection,
              name: "Managed policy",
              provider: "META",
              state: "PAUSED",
              provider_session_state: "PAUSED",
              provider_state: "STOPPED",
              webhook_state: "PAUSED",
              group_count: 0,
            },
          }),
        );
        await page.route(`**${metaPath}/meta/capabilities`, (route) =>
          route.fulfill({
            json: {
              eligible: false,
              state: "CONSENT_REQUIRED",
              evidence: "local_policy",
              checkedAt: "2026-11-29T00:00:00Z",
            },
          }),
        );
        // Managed Meta acceptance needs the control plane. The fixture simulates its stored policy and receipt.
        await page.route(`**${policyPath}**`, (route) => {
          if (route.request().method() === "GET") {
            reads.push(view);
            return route.fulfill({ json: view });
          }
          expect(route.request().method()).toBe("POST");
          requests.push({
            key: route.request().headers()["idempotency-key"],
            body: route.request().postDataJSON(),
          });
          if (requests.length === 1) {
            view = { ...view, revision: 2 };
            return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
          }
          view = { ...view, mode: "MANAGED", revision: 3 };
          return route.fulfill({
            status: 202,
            json: {
              requestedMode: "MANAGED",
              state: "HELD",
              sendReady: false,
              replay: false,
            },
          });
        });

        const openPolicy = async () => {
          await page.goto(`/app?view=connections&connection=${metaConnection}`);
          await expect(page.locator(ready)).toBeVisible();
          await expectTablet(page);
        };
        await openPolicy();
        // Payment is folded until someone opens it; the open section survives the reload below.
        // It stands behind the account tab, which the page remembers too.
        await tenantWorkspace(page).locator("#number-tab-account").click();
        await page.locator('[data-number-section="payment"] > summary').click();
        const section = page.locator(
          `section[aria-labelledby="payment-policy-${metaConnection}"]`,
        );
        const status = section.getByRole("status").first();
        await expect(status).toHaveText(
          t("tenant.connection.paymentPolicy.held"),
        );
        const choose = section.getByRole("combobox", {
          name: t("tenant.connection.paymentPolicy.managedChoice"),
          exact: true,
        });
        const select = button(
          section,
          t("tenant.connection.paymentPolicy.select"),
        );
        const accept = section.getByRole("checkbox", {
          name: t("tenant.connection.paymentPolicy.acceptTerms"),
          exact: true,
        });

        if (role !== "tenant_admin") {
          await expect(choose).toHaveCount(0);
          await expect(select).toHaveCount(0);
          const denied = await page.request.post(policyPath, {
            headers: { "idempotency-key": "tablet-meta-role-denial" },
            data: {
              mode: "MANAGED",
              expectedRevision: 1,
              choiceId: choice.choiceId,
              documentSha256: choice.documentSha256,
              acceptedTerms: true,
            },
          });
          expect(denied.status()).toBe(403);
          expect(await denied.json()).toEqual({
            error: `Role ${role} lacks connection:write`,
          });
          expect(requests).toEqual([]);
          await expect(status).toHaveText(
            t("tenant.connection.paymentPolicy.held"),
          );
          return;
        }

        await choose.selectOption(choice.choiceId);
        await section
          .getByText(t("tenant.connection.paymentPolicy.reviewTerms"), {
            exact: true,
          })
          .click();
        await expect(
          section.getByText(choice.documentText, { exact: true }),
        ).toBeVisible();
        await expect(select).toBeDisabled();
        await choose.selectOption("");
        await expect(accept).toHaveCount(0);
        expect(requests).toEqual([]);

        await choose.selectOption(choice.choiceId);
        await accept.check();
        expectFailure(page, policyPath, 409);
        await select.click();
        await expect(section.getByRole("alert")).toContainText(
          t("common.errors.conflict"),
        );
        await button(section, t("common.actions.retry")).click();
        await expect(section.getByRole("alert")).toHaveCount(0);
        await expect(accept).toBeEnabled();
        await expect(accept).not.toBeChecked();
        await expect(select).toBeDisabled();
        await accept.check();
        await select.click();
        await expect(choose).toHaveValue("");
        expect(requests.map(({ body }) => body)).toEqual(
          [1, 2].map((expectedRevision) => ({
            mode: "MANAGED",
            expectedRevision,
            choiceId: choice.choiceId,
            documentSha256: choice.documentSha256,
            acceptedTerms: true,
          })),
        );
        expect(requests[1].key).toMatch(/^[0-9a-f-]{36}$/u);
        expect(requests[1].key).not.toBe(requests[0].key);

        const readsBeforeReload = reads.length;
        await openPolicy();
        await expect(status).toHaveText(
          t("tenant.connection.paymentPolicy.held"),
        );
        expect(reads.slice(readsBeforeReload)).toContainEqual(
          expect.objectContaining({
            mode: "MANAGED",
            revision: 3,
            sendReady: false,
          }),
        );
        await expect(
          section.getByText(t("tenant.connection.paymentPolicy.ready"), {
            exact: true,
          }),
        ).toHaveCount(0);
      },
    );
  }
}
