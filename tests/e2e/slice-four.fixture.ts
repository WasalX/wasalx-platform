import { expect, test, type Page } from "@playwright/test";
import { BOT_CONVERSATION_PAGE_SIZE } from "../../lib/bot-conversations";
import { languageTag, type Locale } from "../../lib/i18n/locales";
import { getMessages, type MessageKey } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { emptyConversationExtras } from "./conversation-page";

const observedAt = "2026-11-28T23:30:00.000Z";
const clockTime = new Date("2026-11-29T00:00:00.000Z");
const deliveryId = "16000000-0000-4000-8000-000000000003";
const deliveryPath = `/api/deliveries/${deliveryId}`;
const reviewId = "33333333-3333-4333-8333-333333333333";
const reviewPath = `/api/reviews/${reviewId}`;
const action = {
  id: "83000000-0000-4000-8000-000000000098",
  action_key: "logistics.lookup",
  name: "Shipment lookup",
  kind: "HTTP_JSON",
  endpoint_url: "https://example.com/shipments",
  http_method: "GET",
  auth_scheme: "BEARER",
  secret_reference: null as string | null,
  headers: {},
  response_mapping: {},
  timeout_ms: 5_000,
  max_response_bytes: 262_144,
  state: "ACTIVE",
  revision: 1,
  active_action_revision: 1,
  qualification_supported: true,
  capabilities: { retry_semantics: "REPLAY_SAFE" },
};

export function registerSliceFourJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));
  const detailTitle = t("tenant.deliveries.detail.title");
  const retry = t("tenant.deliveries.actions.retry");
  const cancel = t("tenant.deliveries.actions.cancel");
  const conflict = t("common.errors.conflict");
  const selectDelivery = async (page: Page) => {
    await page.goto(`/app?view=deliveries&delivery=${deliveryId}`);
    const dialog = page.getByRole("dialog", { name: detailTitle });
    await expect(dialog).toBeVisible();
    return dialog;
  };

  if (role === "auditor") {
    const catalogs = [
      {
        view: "automation",
        path: "/api/bot-flows/catalog",
        limit: 25,
        empty: "bot.flows.emptyTitle",
        more: "bot.flows.loadMore",
        prefix: "Workflow",
        row: (number: number) => ({
          flow_version_id: `82000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
          name: `Workflow ${number}`,
          state: "DRAFT",
          version: number,
          assignment_count: 0,
        }),
      },
      {
        view: "plugins",
        path: "/api/bot-flows/actions/catalog",
        limit: 50,
        empty: "bot.actions.emptyTitle",
        more: "plugins.catalog.loadMore",
        prefix: "Plugin",
        row: (number: number) => ({
          ...action,
          id: `plugin-${number}`,
          action_key: `logistics.lookup-${number}`,
          name: `Plugin ${number}`,
        }),
      },
    ] as const;

    for (const { view, path, limit, empty, more, prefix, row } of catalogs) {
      test(
        `slice 4 ${prefix.toLowerCase()} catalog shows empty state and appends the next page`,
        async ({ page }) => {
          let populated = false;
          const cursor = "older+/page";
          const cursors: string[] = [];
          await page.route(`**${path}?*`, async (route) => {
            const params = new URL(route.request().url()).searchParams;
            expect(params.get("limit")).toBe(String(limit));
            const token = params.get("cursor");
            if (token !== null) {
              cursors.push(token);
              expect(token).toBe(cursor);
              return route.fulfill({
                json: { items: [row(limit + 1)], next_cursor: null },
              });
            }
            return route.fulfill({
              json: {
                items: populated
                  ? Array.from({ length: limit }, (_, index) => row(index + 1))
                  : [],
                next_cursor: populated ? cursor : null,
              },
            });
          });
          if (view === "automation") {
            await page.route(
              /\/api\/bot-flows\/82000000-0000-4000-8000-\d{12}$/u,
              (route) => {
                const number = Number(
                  new URL(route.request().url()).pathname.slice(-12),
                );
                const workflow = row(number);
                return route.fulfill({
                  json: {
                    ...workflow,
                    definition: {
                      schemaVersion: 1,
                      name: workflow.name,
                      start: "done",
                      maxSteps: 5,
                      nodes: [{ id: "done", type: "end" }],
                    },
                  },
                });
              },
            );
          }
          const catalog =
            view === "automation"
              ? page.locator(".bot-version-list")
              : page.locator(".plugin-list");
          const loadMore = page.getByRole("button", {
            name: t(more),
            exact: true,
          });
          await open(page, view);
          await expect(page.getByText(t(empty), { exact: true })).toBeVisible();
          await expect(loadMore).toHaveCount(0);

          populated = true;
          await open(page, view);
          await expect(
            catalog.getByText(`${prefix} ${limit}`, { exact: true }),
          ).toBeVisible();
          await expect(
            catalog.getByText(`${prefix} ${limit + 1}`, { exact: true }),
          ).toHaveCount(0);
          await loadMore.click();
          await expect(
            catalog.getByText(`${prefix} ${limit + 1}`, { exact: true }),
          ).toBeVisible();
          await expect(
            catalog.getByText(`${prefix} 1`, { exact: true }),
          ).toBeVisible();
          await expect(loadMore).toHaveCount(0);
          expect(cursors).toEqual([cursor]);
        },
      );
    }

    test(
      "slice 4 execution history shows empty state and appends older events",
      async ({ page }) => {
        let populated = false;
        const cursor = "older+/events";
        const cursors: string[] = [];
        const events = Array.from(
          { length: BOT_CONVERSATION_PAGE_SIZE },
          (_, index) => ({
            id: `event-${index + 1}`,
            kind: "MESSAGE",
            from: null,
            to: null,
            at: observedAt,
          }),
        );
        await page.route(
          "**/api/bot-flows/conversations/*/events?*",
          async (route) => {
            const params = new URL(route.request().url()).searchParams;
            expect(params.get("limit")).toBe(
              String(BOT_CONVERSATION_PAGE_SIZE),
            );
            const token = params.get("cursor");
            if (token !== null) {
              cursors.push(token);
              expect(token).toBe(cursor);
              return route.fulfill({
                json: {
                  items: [{ ...events[0], id: "first-event", kind: "STARTED" }],
                  next_cursor: null,
                  overlay_events: [],
                },
              });
            }
            return route.fulfill({
              json: {
                items: populated ? events : [],
                next_cursor: populated ? cursor : null,
                overlay_events: [],
              },
            });
          },
        );
        await open(page, "automation");
        await page
          .getByRole("tab", { name: t("bot.tabs.conversations"), exact: true })
          .click();
        const inspect = page
          .locator("article")
          .filter({ hasText: "#10421" })
          .getByRole("button", {
            name: t("bot.conversations.viewExecution"),
            exact: true,
          });
        const dialog = page.getByRole("dialog");
        const more = dialog.getByRole("button", {
          name: t("bot.conversations.loadOlderEvents"),
          exact: true,
        });
        await inspect.click();
        await expect(
          dialog.getByText(t("bot.conversations.noTimeline"), { exact: true }),
        ).toBeVisible();
        await expect(more).toHaveCount(0);
        await dialog
          .getByRole("button", {
            name: t("bot.conversations.closeExecution"),
            exact: true,
          })
          .click();
        await expect(dialog).toHaveCount(0);

        populated = true;
        await inspect.click();
        const current = dialog.getByText(t("bot.events.message"), {
          exact: true,
        });
        const first = dialog.getByText(t("bot.events.started"), {
          exact: true,
        });
        await expect(current).toHaveCount(BOT_CONVERSATION_PAGE_SIZE);
        await expect(first).toHaveCount(0);
        await more.click();
        await expect(first).toBeVisible();
        await expect(current).toHaveCount(BOT_CONVERSATION_PAGE_SIZE);
        await expect(more).toHaveCount(0);
        expect(cursors).toEqual([cursor]);
      },
    );

    test("slice 4 read-only auditor cannot reveal content, stop retries or act on a review", async ({
      page,
      request,
    }) => {
      const inboundReview = "/api/reviews/11111111-1111-4111-8111-111111111111";
      const key = "10070000-0000-4000-8000-000000000001";
      await open(page, "deliveries");
      await expect(
        page.getByRole("button", {
          name: t("tenant.deliveries.actions.revealEllipsis"),
          exact: true,
        }),
      ).toHaveCount(0);
      const scenarios = [
        [
          `${deliveryPath}/content`,
          "delivery:content:read",
          { purpose: "OPERATIONAL_REVIEW", confirmation: "REVEAL" },
        ],
        [
          `${deliveryPath}/stop-retrying`,
          "delivery:retry",
          { expectedRevision: observedAt, confirmation: "STOP" },
        ],
        [`${inboundReview}/discard`, "review:write", { expectedVersion: 1 }],
        [
          `${inboundReview}/reprocess`,
          "review:write",
          {
            expectedVersion: 1,
            ruleId: "ba000000-0000-4000-8000-000000000001",
            normalizedReference: "CASE-813",
          },
        ],
      ] as const;
      for (const [path, permission, data] of scenarios) {
        const response = await request.post(path, {
          headers: { "idempotency-key": key },
          data,
        });
        expect(response.status()).toBe(403);
        const body = await response.json();
        expect(
          Object.keys(body).length === 1 &&
            body.error === `Role auditor lacks ${permission}`,
        ).toBe(true);
      }
      const delivery = await request.get(deliveryPath);
      expect(delivery.ok()).toBe(true);
      const savedDelivery = await delivery.json();
      expect(
        savedDelivery.id === deliveryId &&
          savedDelivery.state === "FAILED_RETRYABLE" &&
          savedDelivery.retry_stopped !== true &&
          !Object.hasOwn(savedDelivery, "message_body"),
      ).toBe(true);
      const review = await request.get(inboundReview);
      expect(review.ok()).toBe(true);
      const savedReview = await review.json();
      expect(savedReview.state === "OPEN" && savedReview.version === 1).toBe(
        true,
      );
    });
  }

  if (role === "tenant_admin") {
    test("slice 4 plugin credential recovery and qualification use the saved revision", async ({
      page,
    }) => {
      await page.clock.install({ time: clockTime });
      let saved = { ...action };
      const credential = "synthetic-plugin-verification-value";
      const keys: (string | undefined)[] = [];
      const writes: unknown[] = [];
      const actionPath = `/api/bot-flows/actions/${action.action_key}`;
      const credentialPath = "/api/bot-flows/actions/credential";
      const qualificationPath = `${actionPath}/qualifications`;
      const qualification = {
        qualificationId: "plugin-check",
        state: "QUEUED",
        outcome: null,
      };
      await page.route("**/api/bot-flows/actions/catalog?limit=50", (route) =>
        route.fulfill({ json: { items: [saved], next_cursor: null } }),
      );
      await page.route(`**${actionPath}`, (route) =>
        route.fulfill({ json: saved }),
      );
      await page.route(`**${actionPath}/revisions`, (route) =>
        route.fulfill({ json: [{ ...saved, active: true }] }),
      );
      await page.route(`**${credentialPath}`, (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({
          actionKey: action.action_key,
          credential,
        });
        keys.push(route.request().headers()["idempotency-key"]);
        return keys.length === 1
          ? route.fulfill({
              status: 403,
              json: { code: "REAUTHENTICATION_REQUIRED" },
            })
          : route.fulfill({
              json: { secretReference: "secret://test/plugin/staged" },
            });
      });
      await page.route("**/auth/login?**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><title>Verified</title>",
        }),
      );
      await page.route("**/api/bot-flows/actions", (route) => {
        writes.push(route.request().postDataJSON());
        saved = {
          ...saved,
          name: "Updated shipment lookup",
          secret_reference: "secret://test/plugin/staged",
          revision: 2,
          active_action_revision: 2,
        };
        return route.fulfill({ json: saved });
      });
      await page.route(`**${qualificationPath}`, (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({
          expectedRevision: 2,
          input: {},
        });
        return route.fulfill({ status: 202, json: qualification });
      });
      await page.route(
        `**${qualificationPath}/${qualification.qualificationId}`,
        (route) =>
          route.fulfill({
            json: { ...qualification, state: "SUCCEEDED", outcome: "SUCCESS" },
          }),
      );

      await open(page, "plugins");
      const configure = page.getByRole("button", {
        name: t("plugins.actions.configure"),
        exact: true,
      });
      await configure.click();
      const form = page.locator(".bot-action-form");
      const name = form.getByLabel(t("bot.actionForm.name"), { exact: true });
      const secret = form.locator("#bot-action-credential");
      const save = form.getByRole("button", {
        name: t("bot.actionForm.save"),
        exact: true,
      });
      await name.fill("Updated shipment lookup");
      await secret.fill(credential);
      expectFailure(page, credentialPath, 403);
      await save.click();
      const verify = form.getByRole("link", {
        name: new RegExp(t("plugins.form.reauthenticate"), "u"),
      });
      await expect(verify).toHaveAttribute(
        "href",
        "/auth/login?step_up=privileged&return_to=%2Fapp%3Fview%3Dplugins",
      );
      const [popup] = await Promise.all([
        page.waitForEvent("popup"),
        verify.click(),
      ]);
      await popup.close();
      await expect(name).toHaveValue("Updated shipment lookup");
      await expect(secret).toHaveValue(credential);
      expect(writes).toHaveLength(0);
      await save.click();
      await expect(
        page.getByText(t("bot.actions.notice"), { exact: true }),
      ).toBeVisible();
      expect(keys).toEqual([
        expect.stringMatching(/^[0-9a-f-]{36}$/u),
        keys[0],
      ]);
      expect(writes).toEqual([
        expect.objectContaining({
          name: saved.name,
          secretReference: saved.secret_reference,
        }),
      ]);
      expect(JSON.stringify(writes)).not.toContain(credential);

      await configure.click();
      await expect(secret).toHaveValue("");
      const run = form.getByRole("button", {
        name: t("plugins.qualification.run"),
        exact: true,
      });
      await run.click();
      await expect(
        form.getByText(t("plugins.qualification.inProgress"), { exact: true }),
      ).toBeVisible();
      await page.clock.runFor(1_000);
      await expect(
        form.getByText(t("plugins.qualification.success"), { exact: true }),
      ).toBeVisible();
    });
  }

  if (role === "agent") {
    test(
      "slice 4 deliveries show the empty workspace after refresh",
      async ({ page }) => {
        await page.route("**/api/dashboard", async (route) => {
          const response = await route.fetch();
          const dashboard = await response.json();
          await route.fulfill({
            response,
            json: { data: { ...dashboard.data, deliveries: [] } },
          });
        });
        await open(page, "deliveries");
        await page.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        );
        await expect(
          page.getByText(t("tenant.deliveries.empty.title"), { exact: true }),
        ).toBeVisible();
        await expect(page.getByRole("table")).toHaveCount(0);
      },
    );

    test(
      "slice 4 delivery open can return to the list and recover the exact case after a 409",
      async ({ page }) => {
        const ticket = {
          id: "382",
          number: "10382",
          title: "Synthetic delivery support case",
          updated_at: observedAt,
          state: "open",
          closed: false,
          team: "Support",
          team_id: "2",
          owner: null,
          owner_id: "1",
          customer: "Synthetic customer",
          channel: "whatsapp",
        };
        const opened: unknown[] = [];
        await page.route("**/api/inbox", (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          const { operation, input } = route.request().postDataJSON();
          const extras = emptyConversationExtras(operation);
          if (extras) return route.fulfill({ json: extras });
          if (operation === "LIST" && input.ticket_number === ticket.number) {
            expect(input).toEqual({ ticket_number: ticket.number, limit: 1 });
            return route.fulfill({
              json: { items: [ticket], next_cursor: null },
            });
          }
          if (operation !== "SHOW" && operation !== "ARTICLES")
            return route.fallback();
          expect(input.ticket_id).toBe(ticket.id);
          if (operation === "ARTICLES")
            return route.fulfill({ json: { items: [], next_cursor: null } });
          opened.push(input.ticket_id);
          if (opened.length === 1)
            return route.fulfill({ status: 409, json: {} });
          return route.fulfill({
            json: {
              ...ticket,
              teams: [{ id: ticket.team_id, name: ticket.team }],
              owner_team_id: ticket.team_id,
              can_update: false,
              can_reply: false,
              owners: [],
              states: [],
            },
          });
        });
        await open(page, "deliveries");
        const openCase = page.getByRole("button", {
          name: t("tenant.deliveries.table.openCase", {
            reference: `#${ticket.number}`,
          }),
          exact: true,
        });
        expect(opened).toEqual([]);
        expectFailure(page, "/api/inbox", 409);
        await openCase.click();
        await expect(page).toHaveURL(/[?&]view=inbox(?:&|$).*ticket=10382/u);
        await expect(page.getByRole("alert")).toContainText(t("inbox.failed"));
        await expect(
          page.getByRole("heading", { name: ticket.customer, exact: true }),
        ).toHaveCount(0);
        await page.goBack();
        await expect(openCase).toBeVisible();
        expect(opened).toEqual([ticket.id]);
        await openCase.click();
        await expect(
          page.getByRole("heading", {
            level: 2,
            name: ticket.customer,
            exact: true,
          }),
        ).toBeVisible();
        expect(opened).toEqual([ticket.id, ticket.id]);
      },
    );

    test.describe("New York delivery timeline", () => {
      test.use({ timezoneId: "America/New_York" });
      test(
        "slice 4 timeline renders the same UTC instant in the operator time zone",
        async ({ page }) => {
          await page.clock.setFixedTime(clockTime);
          await page.route(`**${deliveryPath}`, (route) =>
            route.fulfill({
              json: {
                id: deliveryId,
                group_name: "Synthetic direct delivery",
                state: "DELIVERED",
                attempts: 1,
                receipts: [
                  {
                    id: "receipt",
                    receipt_status: "DELIVERED",
                    applied_state: "DELIVERED",
                    provider_timestamp: observedAt,
                  },
                ],
                delivery_attempts: [
                  {
                    id: "attempt",
                    attempt_number: 1,
                    state: "SENT",
                    started_at: observedAt,
                  },
                ],
              },
            }),
          );
          const dialog = await selectDelivery(page);
          const times = dialog.locator(`time[datetime="${observedAt}"]`);
          const expected = new Intl.DateTimeFormat(languageTag(locale), {
            dateStyle: "medium",
            timeStyle: "short",
            timeZone: "America/New_York",
          }).format(new Date(observedAt));
          await expect(times).toHaveCount(2);
          for (const time of await times.all()) {
            await expect(time).toHaveAttribute("title", expected);
            if (locale === "en") {
              await expect(time).toHaveText("30 minutes ago");
            } else {
              await expect(time).toHaveText(
                new Intl.RelativeTimeFormat(languageTag(locale), {
                  numeric: "auto",
                }).format(-30, "minute"),
              );
            }
          }
        },
      );
    });

    test(
      "slice 4 deliveries expose records past the first 200",
      async ({ page }) => {
        const rows = Array.from({ length: 201 }, (_, index) => ({
          id: `16000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          group_name: `Paged delivery ${index + 1}`,
          state: "DELIVERED",
          updated_at: observedAt,
        }));
        const cursors: (string | null)[] = [];
        await page.route("**/api/dashboard", async (route) => {
          const response = await route.fetch();
          const dashboard = await response.json();
          await route.fulfill({
            response,
            json: { data: { ...dashboard.data, deliveries: rows.slice(0, 200) } },
          });
        });
        await page.route("**/api/deliveries?*", (route) => {
          cursors.push(new URL(route.request().url()).searchParams.get("before"));
          return route.fulfill({ json: rows.slice(200) });
        });
        const last = rows[200];
        await page.route(`**/api/deliveries/${last.id}`, (route) =>
          route.fulfill({ json: { ...last, attempts: 1 } }),
        );
        const loadOlder = page.getByRole("button", {
          name: t("tenant.deliveries.loadOlder"),
          exact: true,
        });
        await open(page, "deliveries");
        await page.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        );
        await expect(
          page.getByText("Paged delivery 200", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Paged delivery 201", { exact: true }),
        ).toHaveCount(0);
        await loadOlder.click({ timeout: 3_000 });
        await expect(
          page.getByText("Paged delivery 201", { exact: true }),
        ).toBeVisible();
        await expect(loadOlder).toHaveCount(0);
        expect(cursors).toEqual([rows[199].id]);
        await expect(
          page.getByText("Paged delivery 200", { exact: true }),
        ).toBeVisible();
        await page
          .getByRole("row")
          .filter({ hasText: last.group_name })
          .getByRole("button", {
            name: t("tenant.deliveries.actions.inspect"),
            exact: true,
          })
          .click();
        await expect(
          page
            .getByRole("dialog", { name: detailTitle })
            .getByText(last.group_name, { exact: true }),
        ).toBeVisible();
      },
    );
  }

  if (role === "supervisor") {
    test("slice 4 delivery detail and retry recover without changing the request identity", async ({
      page,
    }) => {
      await open(page, "deliveries");
      const detail = page.getByRole("dialog", { name: detailTitle });
      const row = page
        .getByRole("row")
        .filter({ has: page.getByRole("button", { name: retry, exact: true }) })
        .first();
      const keys: (string | undefined)[] = [];
      expectFailure(page, deliveryPath, 503);
      await page.route(
        `**${deliveryPath}`,
        (route) => route.fulfill({ status: 503, json: {} }),
        { times: 1 },
      );
      await row
        .getByRole("button", {
          name: t("tenant.deliveries.actions.inspect"),
          exact: true,
        })
        .click();
      await expect(detail.getByRole("alert")).toContainText(
        t("tenant.deliveries.detail.unavailable"),
      );
      await detail.getByRole("button", { name: retry, exact: true }).click();
      await expect(
        detail.getByRole("heading", {
          name: t("tenant.deliveries.detail.currentState"),
          exact: true,
        }),
      ).toBeVisible();
      await detail
        .getByRole("button", {
          name: t("tenant.deliveries.detail.close"),
          exact: true,
        })
        .click();
      await expect(detail).toHaveCount(0);

      const path = `${deliveryPath}/retry`;
      expectFailure(page, path, 503);
      await page.route(`**${path}`, (route) => {
        keys.push(route.request().headers()["idempotency-key"]);
        return route.fulfill({
          status: keys.length === 1 ? 503 : 200,
          json: {},
        });
      });
      await row.getByRole("button", { name: retry, exact: true }).click();
      await page
        .getByRole("button", {
          name: t("tenant.actions.retrySameRequest"),
          exact: true,
        })
        .click();
      await expect(page.getByRole("status")).toContainText(
        t("tenant.deliveries.retryScheduled"),
      );
      expect(keys).toEqual([
        expect.stringMatching(/^[0-9a-f-]{36}$/u),
        keys[0],
      ]);
    });

    test(
      "slice 4 content cancel sends nothing and a conflict leaves the message redacted",
      async ({ page }) => {
        await page.clock.install({ time: clockTime });
        const content = "Synthetic reviewed delivery content";
        const path = `${deliveryPath}/content`;
        const requests: unknown[] = [];
        await page.route(`**${path}`, (route) => {
          expect(route.request().method()).toBe("POST");
          requests.push(route.request().postDataJSON());
          return requests.length === 1
            ? route.fulfill({ status: 409, json: {} })
            : route.fulfill({
                json: { body: content, expires_in_seconds: 30 },
              });
        });
        await open(page, "deliveries");
        const row = page
          .getByRole("row")
          .filter({
            has: page.getByRole("button", { name: retry, exact: true }),
          })
          .first();
        const reveal = row.getByRole("button", {
          name: t("tenant.deliveries.actions.revealEllipsis"),
          exact: true,
        });
        const dialog = page.getByRole("dialog", {
          name: t("tenant.deliveries.reveal.title"),
        });
        const confirm = dialog.getByRole("button", {
          name: t("tenant.deliveries.actions.revealAndAudit"),
          exact: true,
        });
        await reveal.click();
        await dialog.getByRole("button", { name: cancel, exact: true }).click();
        await expect(dialog).toHaveCount(0);
        expect(requests).toEqual([]);
        expect((await row.textContent())?.includes(content)).toBe(false);
        await reveal.click();
        expectFailure(page, path, 409);
        await confirm.click();
        await expect(dialog.getByRole("alert")).toContainText(conflict);
        await expect(row.getByText(content, { exact: true })).toHaveCount(0);
        await confirm.click();
        await expect(dialog).toHaveCount(0);
        await expect(row.getByText(content, { exact: true })).toBeVisible();
        expect(requests).toEqual(
          Array(2).fill({
            purpose: "OPERATIONAL_REVIEW",
            confirmation: "REVEAL",
          }),
        );
        await page.clock.fastForward(30_000);
        await expect(row.getByText(content, { exact: true })).toHaveCount(0);
        await expect(reveal).toBeVisible();
      },
    );

    test(
      "slice 4 stop-retrying cancels and recovers with the refreshed delivery revision",
      async ({ page }) => {
        let revision = observedAt;
        let stopped = false;
        const path = `${deliveryPath}/stop-retrying`;
        const stop = t("tenant.deliveries.stopRetry.title");
        const requests: Array<{ key: string | undefined; body: unknown }> = [];
        await page.route(`**${deliveryPath}`, (route) =>
          route.fulfill({
            json: {
              id: deliveryId,
              group_name: "Synthetic direct delivery",
              state: "FAILED_TERMINAL",
              revision,
              attempts: 2,
              manual_retry_allowed: !stopped,
              retry_stopped: stopped,
            },
          }),
        );
        await page.route(`**${path}`, (route) => {
          expect(route.request().method()).toBe("POST");
          requests.push({
            key: route.request().headers()["idempotency-key"],
            body: route.request().postDataJSON(),
          });
          if (requests.length === 1) {
            revision = clockTime.toISOString();
            return route.fulfill({ status: 409, json: {} });
          }
          stopped = true;
          return route.fulfill({ json: {} });
        });

        const detail = await selectDelivery(page);
        const confirmation = detail.getByRole("alertdialog", { name: stop });
        await detail.getByRole("button", { name: stop, exact: true }).click();
        await confirmation
          .getByRole("button", { name: cancel, exact: true })
          .click();
        await expect(confirmation).toHaveCount(0);
        expect(requests).toEqual([]);
        await detail.getByRole("button", { name: stop, exact: true }).click();
        expectFailure(page, path, 409);
        await confirmation
          .getByRole("button", { name: stop, exact: true })
          .click();
        await expect(detail.getByRole("alert")).toContainText(conflict);
        await confirmation
          .getByRole("button", { name: cancel, exact: true })
          .click();
        await expect(confirmation).toHaveCount(0);
        expect(requests).toHaveLength(1);
        await detail
          .getByRole("button", {
            name: t("tenant.deliveries.detail.close"),
            exact: true,
          })
          .click();
        await expect(detail).toHaveCount(0);
        await selectDelivery(page);
        await detail.getByRole("button", { name: stop, exact: true }).click();
        await confirmation
          .getByRole("button", { name: stop, exact: true })
          .click();
        await expect(
          detail.getByText(t("tenant.deliveries.stopRetry.stopped"), {
            exact: true,
          }),
        ).toBeVisible();
        expect(requests.map(({ body }) => body)).toEqual([
          { expectedRevision: observedAt, confirmation: "STOP" },
          { expectedRevision: clockTime.toISOString(), confirmation: "STOP" },
        ]);
        expect(requests.every(({ key }) => Boolean(key))).toBe(true);
        expect(requests[0].key).not.toBe(requests[1].key);
        await selectDelivery(page);
        await expect(
          detail.getByText(t("tenant.deliveries.stopRetry.stopped"), {
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          detail.getByRole("button", { name: stop, exact: true }),
        ).toHaveCount(0);
      },
    );

    const reviewActions = [
      ["resolve", "tenant.deliveries.review.resolve", "RESOLVED"],
      ["discard", "tenant.deliveries.review.discardEllipsis", "DISCARDED"],
      [
        "reprocess",
        "tenant.deliveries.review.validateReprocess",
        "REPROCESS_QUEUED",
      ],
    ] as const satisfies ReadonlyArray<readonly [string, MessageKey, string]>;
    for (const [action, label, completed] of reviewActions) {
      test(
        `slice 4 review ${action} cancels and recovers after a stale version`,
        async ({ page }) => {
          const reason = t(
            "tenant.deliveries.review.reason.identifier_limit_exceeded",
          );
          const rule = "ba000000-0000-4000-8000-000000000001";
          const group = "Synthetic review group";
          let version = 1;
          let state = "OPEN";
          const item = () => ({
            id: reviewId,
            group_name: group,
            reason_code: "IDENTIFIER_LIMIT_EXCEEDED",
            source_kind: "INBOUND",
            state,
            version,
            created_at: observedAt,
            rule_options: [{ id: rule, name: "Synthetic routing rule" }],
          });
          const path = `${reviewPath}/${action}`;
          const requests: Array<{
            key: string | undefined;
            body: Record<string, unknown>;
          }> = [];
          await page.route("**/api/reviews", (route) =>
            route.fulfill({ json: [item()] }),
          );
          await page.route(`**${reviewPath}`, (route) =>
            route.fulfill({ json: item() }),
          );
          await page.route(`**${path}`, (route) => {
            expect(route.request().method()).toBe("POST");
            requests.push({
              key: route.request().headers()["idempotency-key"],
              body: route.request().postDataJSON(),
            });
            version += 1;
            if (requests.length === 1)
              return route.fulfill({ status: 409, json: {} });
            state = completed;
            return route.fulfill({
              status: action === "reprocess" ? 202 : 200,
              json: item(),
            });
          });

          await open(page, "deliveries");
          await page
            .getByRole("button", {
              name: t("tenant.deliveries.operatorReview"),
            })
            .click();
          await expect(
            page.getByText(t("tenant.deliveries.review.title"), {
              exact: true,
            }),
          ).toBeVisible();
          const row = page.getByRole("row").filter({ hasText: group });
          const inspect = row.getByRole("button", {
            name: t("tenant.deliveries.review.review"),
            exact: true,
          });
          const dialog = page.getByRole("dialog", { name: reason });
          const trigger = dialog.getByRole("button", {
            name: t(label),
            exact: true,
          });
          const close = dialog.getByRole("button", {
            name: t("tenant.deliveries.review.closeItem"),
            exact: true,
          });
          const confirmation = dialog.getByRole("alertdialog", {
            name: t("tenant.deliveries.review.confirmDiscardLabel"),
          });
          const reference = dialog.getByLabel(
            t("tenant.deliveries.review.correctedReference"),
          );
          await inspect.click();
          await expect(
            dialog.getByRole("heading", {
              name: t("tenant.deliveries.review.safeEvidence"),
              exact: true,
            }),
          ).toBeVisible();
          if (action === "discard") {
            await trigger.click();
            await confirmation
              .getByRole("button", { name: cancel, exact: true })
              .click();
            await expect(confirmation).toHaveCount(0);
          } else {
            if (action === "reprocess")
              await reference.fill("CANCELLED-REFERENCE");
            await close.click();
            await expect(dialog).toHaveCount(0);
            await inspect.click();
            if (action === "reprocess") await expect(reference).toHaveValue("");
          }
          expect(requests).toEqual([]);

          const submit = async () => {
            if (action === "reprocess") await reference.fill("CASE-813");
            await trigger.click();
            if (action === "discard")
              await confirmation
                .getByRole("button", {
                  name: t("tenant.deliveries.review.confirmDiscard"),
                  exact: true,
                })
                .click();
          };
          expectFailure(page, path, 409);
          await submit();
          await expect(dialog.getByRole("alert")).toContainText(
            t("tenant.deliveries.review.actionUnconfirmed"),
          );
          await expect(dialog.getByRole("alert")).toContainText(conflict);
          if (action === "discard") {
            await confirmation
              .getByRole("button", { name: cancel, exact: true })
              .click();
            await expect(confirmation).toHaveCount(0);
          }
          expect(requests).toHaveLength(1);
          await close.click();
          await expect(dialog).toHaveCount(0);
          await inspect.click();
          await submit();
          await expect(dialog).toHaveCount(0);
          expect(requests.map(({ body }) => body.expectedVersion)).toEqual([
            1, 2,
          ]);
          if (action === "reprocess") {
            for (const { body } of requests)
              expect(body).toMatchObject({
                ruleId: rule,
                normalizedReference: "CASE-813",
              });
          }
          expect(requests.every(({ key }) => Boolean(key))).toBe(true);
          expect(requests[0].key).not.toBe(requests[1].key);
          if (action !== "resolve") {
            await expect(
              row.getByText(
                t(
                  action === "discard"
                    ? "tenant.status.discarded"
                    : "tenant.status.inProgress",
                ),
                { exact: true },
              ),
            ).toBeVisible();
          }
        },
      );
    }
  }
}
