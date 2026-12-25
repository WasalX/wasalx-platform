import { expect, test, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format";
import { languageTag, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { expectNameStartsWithLabel } from "./label-in-name";
import { expectTouchTarget } from "./ui-regression.fixture";
import { emptyConversationExtras } from "./conversation-page";

const capturedAt = "2026-11-28T18:30:00.000-05:00";
const clockTime = new Date("2026-11-29T00:00:00.000Z");
const casesPath = "/api/cases";
const routingPath = "/api/client-routing";
const catalogPath = `${routingPath}/catalog`;

async function displayedTime(
  page: Page,
  locale: Locale,
  options: Intl.DateTimeFormatOptions,
) {
  return page.evaluate(
    ({ instant, options, tag }) =>
      new Intl.DateTimeFormat(tag, options).format(new Date(instant)),
    { instant: capturedAt, options, tag: languageTag(locale) },
  );
}

export function registerSliceOneJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));

  if (role === "supervisor") {
    // #1488: Home's attention buttons and the Cases ticket buttons keep a 44 x 44 px target on a touch phone.
    test("phone ticket buttons keep 44 px touch targets in both themes", async ({
      page,
    }, testInfo) => {
      test.skip(
        testInfo.project.name !== "mobile-390",
        "the 390 px coarse-pointer project owns this check",
      );
      await open(page, "overview");
      expect(
        await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches),
      ).toBe(true);
      for (const theme of ["dark", "light"] as const) {
        await page.evaluate(
          (value) => localStorage.setItem("wasalx.theme", value),
          theme,
        );
        for (const view of ["deliveries", "cases"] as const) {
          await open(page, view);
          await expect(page.locator("[data-application-ready]")).toHaveClass(
            `theme-${theme}`,
          );
          // Home lists what needs attention, and each entry carries its own button.
          const tickets = (
            view === "overview"
              ? page
                  .getByRole("region", { name: t("home.needs"), exact: true })
                  .getByRole("listitem")
                  .getByRole("button")
              : page.locator("button.ticket")
          ).filter({ visible: true });
          await expect(tickets.first()).toBeVisible();
          for (const ticket of await tickets.all()) {
            await ticket.scrollIntoViewIfNeeded();
            await expectTouchTarget(ticket);
          }
        }
      }
    });
  }

  if (role === "supervisor" || role === "tenant_admin") {
    test("Cases distinguishes load failure, an empty list, and the last older page", async ({
      page,
      request,
    }) => {
      try {
        await page.clock.setFixedTime(clockTime);
        const seed = await request.get(casesPath);
        expect(seed.ok()).toBe(true);
        const [example] = await seed.json();
        const makeCase = (index: number) => ({
          ...example,
          id: `41000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          normalized_reference: `QA-CASE-${index}`,
          zammad_ticket_number: String(20000 + index),
          updated_at: capturedAt,
        });
        const firstPage = Array.from({ length: 200 }, (_, i) => makeCase(i));
        const last = makeCase(200);
        const listPath = `${casesPath}?limit=200`;
        let showRows = false;
        await page.route(`**${listPath}`, (route) =>
          route.fulfill({ json: showRows ? firstPage : [] }),
        );
        await page.route(
          `**${listPath}`,
          (route) => {
            expectFailure(page, listPath, 503);
            return route.fulfill({ status: 503, json: {} });
          },
          { times: 1 },
        );
        await page.route(
          `**${listPath}&before=${firstPage.at(-1)!.id}`,
          (route) => route.fulfill({ json: [last] }),
        );

        await open(page, "cases");
        const alert = page
          .getByRole("alert")
          .filter({ hasText: t("cases.unavailable") });
        await expect(alert).toBeVisible();
        const older = page.getByRole("button", { name: t("cases.loadOlder") });
        const empty = page.getByText(t("cases.empty.title"), { exact: true });
        await expect(empty).toHaveCount(0);
        await alert.getByRole("button", { name: t("cases.tryAgain") }).click();
        await expect(empty).toBeVisible();
        await expect(older).toHaveCount(0);

        showRows = true;
        await open(page, "cases");
        const rows = page.getByRole("table").getByRole("row");
        await expect(rows).toHaveCount(201);
        await older.click();
        await expect(rows).toHaveCount(202);
        await expect(rows.last()).toContainText(last.normalized_reference);
        await expect(older).toHaveCount(0);
      } finally {
        await page.unrouteAll({ behavior: "wait" });
      }
    });

    test.describe("Case handoff in a non-Riyadh browser zone", () => {
      test.use({ timezoneId: "America/New_York" });

      test("opens the exact Inbox history and refreshes a stale detach before confirming again", async ({
        page,
        request,
      }) => {
        try {
          await page.clock.setFixedTime(clockTime);
          const response = await request.get(casesPath);
          expect(response.ok()).toBe(true);
          const cases = (await response.json()) as Array<{
            id: string;
            state: string;
            version: number;
            zammad_ticket_number: string;
          }>;
          const current = cases.find(
            (row) => row.state !== "DETACHED" && row.version > 1,
          );
          if (!current)
            throw new Error(
              "A current synthetic case with a prior revision is required",
            );
          const number = current.zammad_ticket_number;
          const ticket = {
            id: "42",
            number,
            title: "Synthetic linked conversation",
            updated_at: capturedAt,
            state: "open",
            closed: false,
            team: "Synthetic support",
            team_id: "2",
            owner: null,
            customer: "Synthetic customer",
            channel: "whatsapp",
          };
          const article = {
            id: "1",
            body: "Synthetic handoff message",
            body_complete: true,
            internal: false,
            author: ticket.customer,
            sender: "Customer",
            created_at: capturedAt,
            attachments: [],
          };
          await page.route("**/api/inbox", (route) => {
            const { operation, input } = route.request().postDataJSON();
            const extras = emptyConversationExtras(operation);
            if (extras) return route.fulfill({ json: extras });
            if (operation === "LIST" && input.ticket_number === number)
              return route.fulfill({
                json: { items: [ticket], next_cursor: null },
              });
            if (input.ticket_id === ticket.id) {
              if (operation === "SHOW")
                return route.fulfill({
                  json: {
                    ...ticket,
                    can_update: false,
                    can_reply: false,
                    teams: [],
                    owners: [],
                    states: [],
                  },
                });
              if (operation === "ARTICLES")
                return route.fulfill({
                  json: { items: [article], next_cursor: null },
                });
            }
            return route.fallback();
          });
          const openCase = page.getByRole("button", {
            name: t("cases.action.open", { ticket: `#${number}` }),
          });
          await open(page, "cases");
          await openCase.click();
          await expect(page).toHaveURL(
            new RegExp(`[?&]view=inbox(?:&|$).*ticket=${number}(?:&|$)`, "u"),
          );
          await expect(
            page.getByRole("heading", { name: ticket.customer, exact: true }),
          ).toBeVisible();
          const history = page.locator('[data-article-id="1"]');
          await expect(history).toContainText(article.body);
          await expect(history.locator("time")).toHaveText(
            await displayedTime(page, locale, { timeStyle: "short" }),
          );
          await expect(history.locator("time")).toHaveAttribute(
            "datetime",
            capturedAt,
          );

          let stale = true;
          await page.route(`**${casesPath}?limit=200`, async (route) => {
            const live = await route.fetch();
            const rows = (await live.json()) as typeof cases;
            await route.fulfill({
              response: live,
              json: rows.map((row) =>
                stale && row.id === current.id
                  ? { ...row, version: current.version - 1 }
                  : row,
              ),
            });
          });
          const detachPath = `${casesPath}/${current.id}/detach`;
          const writes: Array<{ version: number; key: string | undefined }> = [];
          await page.route(`**${detachPath}`, async (route) => {
            const { confirmation, expectedVersion } = route
              .request()
              .postDataJSON();
            expect(confirmation).toBe("START_NEW_CASE");
            writes.push({
              version: expectedVersion,
              key: route.request().headers()["idempotency-key"],
            });
            const result = await route.fetch();
            expect(result.status()).toBe(stale ? 409 : 200);
            if (stale) expectFailure(page, detachPath, 409);
            await route.fulfill({ response: result });
          });
          const row = page.getByRole("row").filter({ has: openCase });
          const detach = row
            .getByRole("button")
            .filter({ hasText: t("cases.action.start") });
          const dialog = page.getByRole("alertdialog", {
            name: t("cases.dialog.title"),
          });
          const confirm = dialog.getByRole("button", {
            name: t("cases.dialog.confirm"),
          });
          await open(page, "cases");
          await expectNameStartsWithLabel(detach, t("cases.action.start"));
          await detach.click();
          expect(writes).toEqual([]);
          await confirm.click();
          await expect(dialog.getByRole("alert")).toContainText(
            t("common.errors.conflict"),
          );
          await expect(
            row.getByText(
              t(
                current.state === "OPEN"
                  ? "cases.state.open"
                  : "cases.state.resolved",
              ),
              { exact: true },
            ),
          ).toBeVisible();
          await dialog
            .getByRole("button", { name: t("cases.dialog.cancel") })
            .click();
          stale = false;
          await open(page, "cases");
          await detach.click();
          await confirm.click();
          await expect(dialog).toHaveCount(0);
          await expect(
            row.getByText(t("cases.state.detached"), { exact: true }),
          ).toBeVisible();
          expect(writes.map(({ version }) => version)).toEqual([
            current.version - 1,
            current.version,
          ]);
          expect(writes.every(({ key }) => Boolean(key))).toBe(true);
          expect(writes[0].key).not.toBe(writes[1].key);
        } finally {
          await page.unrouteAll({ behavior: "wait" });
        }
      });
    });
  }

  if (role === "tenant_admin") {
    test.describe("Routing catalogue in a non-Riyadh browser zone", () => {
      test.use({ timezoneId: "America/New_York" });

      test("shows an empty catalogue, loads the last page, and localizes a source pull instant", async ({
        page,
      }) => {
        try {
          await page.clock.setFixedTime(clockTime);
          const firstPath = `${catalogPath}?limit=25`;
          let populated = false;
          await page.route(`**${firstPath}`, async (route) => {
            if (!populated)
              return route.fulfill({ json: { items: [], next_cursor: null } });
            const response = await route.fetch();
            const { items } = await response.json();
            const active = items.find(
              (row: { state: string }) => row.state === "ACTIVE",
            );
            expect(active).toBeDefined();
            await route.fulfill({
              response,
              json: { items: [active], next_cursor: "older" },
            });
          });
          const previous = {
            id: "86000000-0000-4000-8000-000000000099",
            version: 99,
            state: "RETIRED",
            created_at: capturedAt,
          };
          await page.route(`**${firstPath}&cursor=older`, (route) =>
            route.fulfill({ json: { items: [previous], next_cursor: null } }),
          );
          await page.route(`**${routingPath}/sources`, async (route) => {
            const response = await route.fetch();
            const sources = (await response.json()) as Array<
              Record<string, unknown>
            >;
            await route.fulfill({
              response,
              json: sources.map((source) => ({
                ...source,
                last_success_at: capturedAt,
              })),
            });
          });

          await open(page, "routing");
          const empty = page.getByText(t("routing.versions.emptyTitle"), {
            exact: true,
          });
          const older = page.getByRole("button", {
            name: t("routing.versions.loadMore"),
          });
          await expect(empty).toBeVisible();
          await expect(older).toHaveCount(0);
          populated = true;
          await open(page, "routing");
          await older.click();
          await expect(older).toHaveCount(0);
          await expect(
            page.getByText(
              t("routing.versions.version", {
                version: formatNumber(previous.version, locale),
              }),
              { exact: true },
            ),
          ).toBeVisible();
          await expect(empty).toHaveCount(0);
          const lastPull = page.getByText(t("routing.sources.lastPull"), {
            exact: true,
          });
          await expect(
            lastPull.locator("xpath=following-sibling::dd[1]"),
          ).toHaveText(await displayedTime(page, locale, {
            dateStyle: "medium",
            timeStyle: "short",
          }));
        } finally {
          await page.unrouteAll({ behavior: "wait" });
        }
      });
    });

    test("creates and simulates a draft, then activates only after refreshing a stale revision", { tag: "@tablet" }, async ({
      page,
    }, testInfo) => {
      try {
        await page.clock.setFixedTime(clockTime);
        const name = "Synthetic journey draft";
        const email = `routing-${locale}-${testInfo.project.name}@example.test`;
        let draftId: string | undefined;
        let stale = true;
        await page.route(`**${routingPath}`, async (route) => {
          const response = await route.fetch();
          expect(response.status()).toBe(201);
          ({ id: draftId } = await response.json());
          await route.fulfill({ response });
        });
        await page.route(`**${catalogPath}?limit=25`, async (route) => {
          const response = await route.fetch();
          const { items, next_cursor } = await response.json();
          await route.fulfill({
            response,
            json: {
              items: items.map((row: { id: string; revision: number }) =>
                draftId && stale && row.id === draftId
                  ? { ...row, revision: row.revision + 1 }
                  : row,
              ),
              next_cursor,
            },
          });
        });
        await page.route(
          (url) =>
            Boolean(draftId) && url.pathname === `${routingPath}/${draftId}`,
          async (route) => {
            const response = await route.fetch();
            const draft = await response.json();
            await route.fulfill({
              response,
              json: { ...draft, revision: draft.revision + Number(stale) },
            });
          },
        );

        await open(page, "routing");
        await page
          .getByRole("button", { name: t("routing.versions.new") })
          .click();
        await page.getByLabel(t("routing.editor.versionName")).fill(name);
        const matches = page
          .getByRole("group", { name: t("routing.editor.matchValues") })
          .first();
        await matches
          .getByRole("button", { name: t("routing.editor.addMatch") })
          .click();
        const match = matches.locator(".routing-matcher-row").last();
        await match.getByLabel(t("routing.editor.type")).selectOption("EMAIL");
        await match.getByLabel(t("routing.editor.value")).fill(email);
        await page
          .getByRole("button", {
            name: t("routing.editor.create"),
            exact: true,
          })
          .click();
        await expect(
          page.getByText(t("routing.notice.created"), { exact: true }),
        ).toBeVisible();
        if (!draftId) throw new Error("The fixture did not create a draft");
        await expect(page.locator(".routing-detail h2")).toContainText(name);

        const simulator = page.locator(".routing-simulator");
        await simulator.getByLabel(t("routing.simulator.email")).fill(email);
        await simulator
          .getByLabel(t("routing.simulator.entryGroup"))
          .selectOption("2");
        const simulation = page.waitForRequest(`**${routingPath}/simulate`);
        await simulator
          .getByRole("button", { name: t("routing.simulator.test") })
          .click();
        expect((await simulation).postDataJSON()).toMatchObject({
          versionId: draftId,
        });
        await expect(simulator.locator(".routing-result")).toContainText(
          t("routing.simulator.matched", { client: "Acme Logistics" }),
        );

        const activatePath = `${routingPath}/${draftId}/activate`;
        const writes: Array<{ revision: number; key: string | undefined }> = [];
        await page.route(`**${activatePath}`, async (route) => {
          const request = route.request();
          writes.push({
            revision: request.postDataJSON().expectedRevision,
            key: request.headers()["idempotency-key"],
          });
          const response = await route.fetch();
          expect(response.status()).toBe(stale ? 409 : 200);
          if (stale) expectFailure(page, activatePath, 409);
          await route.fulfill({ response });
        });
        const review = page.getByRole("button", {
          name: t("routing.detail.review"),
        });
        const dialog = page.getByRole("dialog");
        const confirm = dialog.getByRole("button", {
          name: t("routing.activation.confirm"),
        });
        const success = page.getByText(t("routing.notice.activated"), {
          exact: true,
        });
        await review.focus();
        await review.click();
        await confirm.click();
        await expect(dialog.getByRole("alert")).toHaveText(
          t("common.errors.conflict"),
        );
        await expect(success).toHaveCount(0);
        await dialog
          .getByRole("button", { name: t("automation.common.cancel") })
          .click();
        await expect(dialog).toHaveCount(0);
        await expect(review).toBeFocused();
        expect(writes).toHaveLength(1);
        stale = false;
        await page
          .locator(".routing-workspace > [role=alert]")
          .getByRole("button", { name: t("automation.common.reload") })
          .click();
        await expect(
          page.locator(".routing-workspace > [role=alert]"),
        ).toHaveCount(0);
        await review.click();
        await confirm.click();
        await expect(success).toBeVisible();
        await expect(
          page
            .locator(".bot-version-list")
            .getByRole("button", { pressed: true })
            .getByText(t("customers.state.live"), { exact: true }),
        ).toBeVisible();
        await expect(page.locator(".routing-detail h2")).toContainText(name);
        expect(writes.map(({ revision }) => revision)).toEqual([2, 1]);
        expect(writes.every(({ key }) => Boolean(key))).toBe(true);
        expect(writes[0].key).not.toBe(writes[1].key);
      } finally {
        // Finish live route callbacks before the context disposes their responses.
        await page.unrouteAll({ behavior: "wait" });
      }
    });
  }
}
