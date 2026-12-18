import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { BotFlowDefinition } from "../../packages/core/src/bot-flow";
import { emailMatcherTitle, journeyCapturePath } from "./journey-captures.mjs";
import { captureViewport } from "./viewport-capture";
import { formatNumber } from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import {
  arabicTicketEventStepJourney,
  ticketEventWorkflowJourney,
} from "./ticket-event-workflows.fixture";

const now = new Date("2026-11-29T00:00:00.000Z");
const routing = "/api/client-routing";
const bot = "/api/bot-flows";
const assignmentPath = bot + "/assignments";
const cases = "/api/cases";
const caseId = "41000000-0000-4000-8000-000000000001";

async function readRoutingCatalog(request: APIRequestContext) {
  const response = await request.get(routing + "/catalog?limit=25");
  expect(response.ok()).toBe(true);
  return (await response.json()).items as Array<{
    id: string;
    version: number;
    state: string;
    revision: number;
    snapshot_sha256: string;
  }>;
}

export function registerSliceOneAdminAndAccessJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));

  if (role === "agent" || role === "auditor") {
    test(
      role === "agent"
        ? "direct Cases and case actions deny the agent"
        : "auditor reads Cases without action controls and direct actions return 403",
      async ({ page, request }) => {
        await page.clock.setFixedTime(now);
        const path = cases + "/" + caseId;
        if (role === "agent") {
          await page.goto("/app?view=cases");
          await expect(
            page.locator('[data-application-ready="true"]'),
          ).toBeVisible();
          await expect(page).toHaveURL(/\/app$/u);
          await expect(
            page.getByRole("heading", {
              level: 1,
              name: t("tenant.title.overview"),
            }),
          ).toBeVisible();
        } else {
          await open(page, "cases");
          const table = page.getByRole("table");
          await expect(
            table.getByText("#10382", { exact: true }),
          ).toBeVisible();
          await expect(table.getByRole("button")).toHaveCount(0);
          await expect(
            table
              .getByText(t("cases.action.readOnly"), { exact: true })
              .first(),
          ).toBeVisible();
        }
        expectFailure(page, path + "/open", 403);
        const opened = await page.goto(path + "/open");
        expect(opened?.status()).toBe(403);
        expect(await opened?.json()).toMatchObject({
          error:
            "Role " +
            role +
            " lacks " +
            (role === "agent" ? "case:read" : "ticket:read"),
        });
        await expect(page).toHaveURL(new RegExp(path + "/open$"));

        const detached = await request.post(path + "/detach", {
          headers: { "idempotency-key": "synthetic-denied-detach" },
          data: { expectedVersion: 3, confirmation: "START_NEW_CASE" },
        });
        expect(detached.status()).toBe(403);
        expect(await detached.json()).toMatchObject({
          error: "Role " + role + " lacks case:detach",
        });
        if (role === "auditor") {
          const readback = await request.get(cases + "?ticket=10382");
          expect(readback.ok()).toBe(true);
          expect(await readback.json()).toEqual([
            expect.objectContaining({ id: caseId, state: "OPEN", version: 3 }),
          ]);
        }
      },
    );
    return;
  }

  if (role !== "tenant_admin") return;

  const newDraft = async (page: Page) => {
    await page
      .getByRole("button", { name: t("routing.versions.new"), exact: true })
      .click();
    const editor = page.locator("form").filter({
      has: page.getByRole("heading", { name: t("routing.editor.title") }),
    });
    await expect(editor).toBeVisible();
    return editor;
  };

  for (const theme of ["light", "dark"] as const)
    test(`${emailMatcherTitle} in ${theme}`, async ({
      page,
      request,
    }, testInfo) => {
      await page.clock.setFixedTime(now);
      const versionIds = async () => {
        const response = await request.get(routing);
        expect(response.ok()).toBe(true);
        return ((await response.json()) as Array<{ id: string }>).map(
          ({ id }) => id,
        );
      };
      const ids = await versionIds();
      const before = await readRoutingCatalog(request);
      const writes: string[] = [];
      page.on("request", (attempt) => {
        if (
          attempt.method() === "POST" &&
          new URL(attempt.url()).pathname === routing
        )
          writes.push(attempt.url());
      });
      await open(page, "routing");
      if (theme === "light")
        await page
          .getByRole("button", {
            name: t("tenant.theme.switchLight"),
            exact: true,
          })
          .click();
      await expect(page.locator('[data-application-ready="true"]')).toHaveCSS(
        "color-scheme",
        theme,
      );
      const editor = await newDraft(page);
      const draftName = `Synthetic mailbox email route (${theme})`;
      await editor.getByLabel(t("routing.editor.versionName")).fill(draftName);
      await editor
        .getByText(t("routing.editor.advancedClient"), { exact: true })
        .first()
        .click();
      const rejectedRow = "synthetic-rejected-client";
      await editor
        .getByLabel(t("routing.editor.clientId"), { exact: true })
        .first()
        .fill(rejectedRow);
      const group = editor
        .getByRole("group", { name: t("routing.editor.matchValues") })
        .first();
      await group
        .getByRole("button", { name: t("routing.editor.addMatch") })
        .click();
      const matcher = group.locator(".routing-matcher-row").last();
      await matcher
        .getByRole("combobox", { name: t("routing.editor.type"), exact: true })
        .selectOption("EMAIL");
      const value = matcher.getByLabel(t("routing.editor.value"), {
        exact: true,
      });
      await value.fill("invalid-email");
      await editor
        .getByRole("button", { name: t("routing.editor.create"), exact: true })
        .click();
      const error = editor.getByRole("alert");
      await expect(error).toBeVisible();
      expect(writes).toEqual([]);
      expect(await readRoutingCatalog(request)).toEqual(before);
      await expect(error).toContainText(rejectedRow);
      await expect(error).toContainText(
        t("routing.errors.rejectedClient", {
          client: `\u2068${rejectedRow}\u2069`,
        }),
      );
      await expect(value).toHaveValue("invalid-email");
      await expect(value).toHaveAttribute("dir", "ltr");
      expect(await versionIds()).toEqual(ids);
      for (const [name, subject] of [
        ["client-routing-email-rejected", error],
        ["client-routing-email-field", value],
      ] as const)
        await captureViewport(page, subject, [], {
          path: journeyCapturePath(name, testInfo.project.name, theme, locale),
        });
      const email = "delivery@example.invalid";
      await value.fill(email);
      const [created] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === routing &&
            response.request().method() === "POST",
        ),
        editor
          .getByRole("button", {
            name: t("routing.editor.create"),
            exact: true,
          })
          .click(),
      ]);
      expect(created.status()).toBe(201);
      await expect(
        page.getByText(t("routing.notice.created"), { exact: true }),
      ).toBeVisible();
      expect(writes).toHaveLength(1);
      const { id } = await created.json();
      expect(id).toEqual(expect.any(String));
      const saved = await request.get(`${routing}/${id}`);
      expect(saved.ok()).toBe(true);
      expect(await saved.json()).toMatchObject({
        id,
        state: "DRAFT",
        definition: {
          name: draftName,
          clients: expect.arrayContaining([
            expect.objectContaining({
              id: rejectedRow,
              matchers: expect.arrayContaining([
                expect.objectContaining({ kind: "EMAIL", value: email }),
              ]),
            }),
          ]),
        },
      });
    });

  test("names the rejected client row when raw routing JSON is applied", async ({
    page,
    request,
  }) => {
    await page.clock.setFixedTime(now);
    const before = await readRoutingCatalog(request);
    const writes: string[] = [];
    page.on("request", (attempt) => {
      if (
        attempt.method() === "POST" &&
        new URL(attempt.url()).pathname === routing
      )
        writes.push(attempt.url());
    });
    await open(page, "routing");
    const editor = await newDraft(page);
    await editor
      .getByText(t("routing.editor.rawTitle"), { exact: true })
      .click();
    const raw = editor.getByLabel(t("routing.editor.rawLabel"));
    const draft = JSON.parse(await raw.inputValue()) as {
      clients: Array<{
        id: string;
        matchers: Array<{ kind: string; sourceId: string; value: string }>;
      }>;
    };
    const rejectedRow = "synthetic-rejected-client";
    const client = draft.clients[0]!;
    client.id = rejectedRow;
    client.matchers.push({
      kind: "EMAIL",
      sourceId: client.matchers[0]!.sourceId,
      value: "invalid-email",
    });
    await raw.fill(JSON.stringify(draft, null, 2));
    await editor
      .getByRole("button", { name: t("routing.editor.applyJson"), exact: true })
      .click();
    const error = editor.getByRole("alert");
    await expect(error).toBeVisible();
    await expect(error).toContainText(rejectedRow);
    expect(await error.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(writes).toEqual([]);
    expect(await readRoutingCatalog(request)).toEqual(before);
  });

  test("names the client row whose match value another client already owns", async ({
    page,
    request,
  }) => {
    await page.clock.setFixedTime(now);
    const before = await readRoutingCatalog(request);
    const writes: string[] = [];
    page.on("request", (attempt) => {
      if (
        attempt.method() === "POST" &&
        new URL(attempt.url()).pathname === routing
      )
        writes.push(attempt.url());
    });
    await open(page, "routing");
    const editor = await newDraft(page);
    const addClient = editor.getByRole("button", {
      name: t("routing.editor.addClient"),
      exact: true,
    });
    await addClient.click();
    await addClient.click();
    const groups = editor.getByRole("group", {
      name: t("routing.editor.matchValues"),
    });
    const count = await groups.count();
    for (const index of [count - 2, count - 1])
      await groups
        .nth(index)
        .locator(".routing-matcher-row")
        .last()
        .getByLabel(t("routing.editor.value"))
        .fill("synthetic-duplicate.example");
    const rejectedRow = "synthetic-duplicate-client";
    await editor
      .getByText(t("routing.editor.advancedClient"), { exact: true })
      .last()
      .click();
    await editor
      .getByLabel(t("routing.editor.clientId"), { exact: true })
      .last()
      .fill(rejectedRow);
    await editor
      .getByRole("button", { name: t("routing.editor.create"), exact: true })
      .click();
    const error = editor.getByRole("alert");
    await expect(error).toBeVisible();
    await expect(error).toContainText(rejectedRow);
    expect(await error.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(writes).toEqual([]);
    expect(await readRoutingCatalog(request)).toEqual(before);
  });

  test("discards an unsaved routing draft and keeps the active version unchanged", async ({
    page,
    request,
  }) => {
    await page.clock.setFixedTime(now);
    const before = await readRoutingCatalog(request);
    const active = before.find((row) => row.state === "ACTIVE");
    if (!active) throw new Error("The routing fixture needs an active version");
    await open(page, "routing");
    const editor = await newDraft(page);
    const name = editor.getByLabel(t("routing.editor.versionName"));
    const original = await name.inputValue();
    await name.fill("Synthetic draft to discard");
    await editor
      .getByRole("button", { name: t("automation.common.cancel"), exact: true })
      .click();
    const confirm = page.getByRole("dialog", {
      name: t("routing.editor.discardTitle"),
    });
    await confirm
      .getByRole("button", { name: t("routing.editor.discard"), exact: true })
      .click();
    await expect(editor).toHaveCount(0);
    await page.reload();
    const activeVersion = page
      .locator(".bot-version-list")
      .getByRole("button")
      .filter({
        has: page.getByText(
          t("routing.versions.version", {
            version: formatNumber(active.version, locale),
          }),
          { exact: true },
        ),
      });
    await expect(activeVersion).toContainText(t("automation.status.active"));
    expect(await readRoutingCatalog(request)).toEqual(before);
    await expect(
      (await newDraft(page)).getByLabel(t("routing.editor.versionName")),
    ).toHaveValue(original);
  });

  test("publishes a fixed handoff agent and binds the exact active flow", async ({
    page,
    request,
  }, testInfo) => {
    await page.clock.setFixedTime(now);
    const team = {
      id: "5",
      name: "Synthetic handoff team",
      active: true,
      serviceIdentityCanCreate: true,
    };
    const handoff = {
      id: "7",
      name: "Synthetic handoff agent",
      active: true,
      groupIds: [team.id],
    };
    await page.route("**/api/zammad/routing-catalogs", (route) =>
      route.fulfill({ json: { groups: [team], owners: [handoff] } }),
    );
    const name = [
      "Synthetic fixed handoff",
      locale,
      testInfo.project.name,
    ].join(" ");
    const connectionId = "12000000-0000-4000-8000-000000000001";
    let bound = false;
    await page.route("**" + assignmentPath, async (route) => {
      if (route.request().method() !== "GET") {
        bound = true;
        return route.fallback();
      }
      if (bound) return route.fallback();
      const response = await route.fetch();
      const rows = (await response.json()) as Array<{ connection_id: string }>;
      return route.fulfill({
        response,
        json: rows.filter((row) => row.connection_id !== connectionId),
      });
    });
    await open(page, "automation");
    const panel = page.locator("#bot-panel-flows");
    await panel
      .getByRole("button", { name: t("bot.flows.new"), exact: true })
      .click();
    const editor = page.locator("form.bot-flow-editor");
    await editor.getByLabel(t("bot.editor.name"), { exact: true }).fill(name);
    await editor.locator("#bot-node-handoff-target").selectOption("FIXED");
    await editor.locator("#bot-node-handoff-group").selectOption(team.id);
    await editor.locator("#bot-node-handoff-owner").selectOption(handoff.id);
    const draft = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === bot &&
        response.request().method() === "POST",
    );
    await editor
      .getByRole("button", { name: t("bot.editor.save"), exact: true })
      .click();
    const created = await draft;
    expect(created.status()).toBe(201);
    const saved = (await created.json()) as { id: string; familyId: string };
    await expect(editor).toHaveCount(0);
    await panel
      .getByRole("button", { name: t("bot.flow.review"), exact: true })
      .click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: t("bot.activation.confirm"), exact: true })
      .click();
    await expect(
      page.getByText(t("bot.notice.activated"), { exact: true }),
    ).toBeVisible();

    const detail = await request.get(bot + "/" + saved.id);
    expect(detail.ok()).toBe(true);
    const active = (await detail.json()) as {
      state: string;
      definition: BotFlowDefinition;
    };
    expect(active.state).toBe("ACTIVE");
    expect(
      active.definition.nodes.find((node) => node.type === "handoff"),
    ).toMatchObject({
      target: "FIXED",
      zammadGroupId: team.id,
      zammadOwnerId: handoff.id,
    });
    await page
      .getByRole("tab", { name: t("bot.tabs.assignments"), exact: true })
      .click();
    const assignments = page.locator("#bot-panel-assignments");
    await assignments
      .locator("#bot-assignment-connection")
      .selectOption(connectionId);
    await assignments
      .locator("#bot-assignment-flow")
      .selectOption(saved.familyId);
    await assignments.locator("#bot-assignment-zammad").selectOption(team.id);
    await assignments
      .getByRole("button", { name: t("bot.assignments.confirm"), exact: true })
      .click();
    await expect(
      assignments.getByRole("article").filter({ hasText: name }),
    ).toContainText(team.name);
    const result = await request.get(assignmentPath);
    expect(result.ok()).toBe(true);
    expect(await result.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          connection_id: connectionId,
          flow_version_id: saved.id,
          zammad_group_id: team.id,
        }),
      ]),
    );
  });

  test("publishes and binds tenant administrator ticket-event versions", async ({
    page,
  }, testInfo) => {
    await page.clock.setFixedTime(now);
    await ticketEventWorkflowJourney(page, testInfo, locale);
  });

  if (locale === "ar") {
    test("localizes a two-digit ticket workflow destination and saves its step ID", async ({ page }) => {
      await arabicTicketEventStepJourney(page);
    });
  }
}
