import { expect, test, type Page } from "@playwright/test";
import type { InboxArticle, InboxTicket } from "../../lib/inbox-contract";
import { formatNumber } from "../../lib/i18n/format";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { expectAxeClean } from "../helpers/axe";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { conversationPage, emptyConversationExtras } from "./conversation-page";
import { viewPath } from "./shell";
import { waitForTenantView } from "./tenant-view-ready";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";

const role = process.env.WASALX_E2E_ROLE ?? "tenant_admin";
const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const t = createTranslator(getMessages(locale));

const SETTINGS_TABS = [
  "general",
  "security",
  "privacy",
  "developer",
  "mailboxes",
  "hours",
  "targets",
  "replies",
  "tags",
  "rating",
];
const VIEWS: Record<string, string[]> = {
  tenant_admin: [
    ...[
      "overview",
      "inbox",
      "deliveries",
      "cases",
      "reports",
      "connections",
      "groups",
      "library",
      "automation",
      "rules",
      "routing",
      "plugins",
      "team",
      "support",
      "audit",
      "releases",
    ].map((view) => viewPath(view, "tenant_admin")),
    "/app?view=team&tab=teams",
    ...SETTINGS_TABS.map((tab) => `/app?view=settings&tab=${tab}`),
  ],
  agent: ["overview", "inbox"].map((view) => viewPath(view, "agent")),
};
const ENTRY_PAGES = [
  "/",
  "/auth/error?reason=expired",
  "/invitations/accept",
  "/privacy/meta-deletion",
  "/no-such-page",
];

const useTheme = (page: Page, theme: string) =>
  page.addInitScript(
    (value) => localStorage.setItem("wasalx.theme", value),
    theme,
  );

/** 320 px is a 1280 px window at 400% zoom: nothing may need sideways scrolling (WCAG 1.4.10). */
async function expectReflow(page: Page) {
  await page.setViewportSize({ width: 320, height: 640 });
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    )
    .toBeLessThanOrEqual(0);
}

for (const theme of ["light", "dark"])
  for (const path of VIEWS[role] ?? [])
    test(`${path} has no accessibility violations in ${theme}`, async ({
      page,
    }) => {
      await useTheme(page, theme);
      await installWorkspaceReadFixture(page, role);
      await page.goto(path);
      await waitForTenantView(
        page,
        new URL(path, "http://localhost").searchParams.get("view") ??
          "overview",
      );
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await expectAxeClean(page);
      await expectReflow(page);
    });

if (role === "tenant_admin")
  for (const theme of ["light", "dark"] as const)
    for (const path of ENTRY_PAGES)
      test(`${path} has no accessibility violations in ${theme}`, async ({
        page,
      }) => {
        await useTheme(page, theme);
        await page.emulateMedia({ colorScheme: theme });
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
        await expectAxeClean(page);
        await expectReflow(page);
      });

if (role === "agent") {
  const now = "2026-11-25T09:01:00.000Z";
  const ticket: InboxTicket = {
    id: "42",
    number: "1042",
    title: "Synthetic request",
    updated_at: now,
    state: "open",
    closed: false,
    team: "Synthetic support",
    team_id: "2",
    owner: null,
    owner_id: "1",
    customer: "Synthetic customer",
    channel: "whatsapp",
  };
  const article = (id: string, body: string, sender: string): InboxArticle => ({
    id,
    body,
    body_complete: true,
    body_sha256: "0".repeat(64),
    total_characters: body.length,
    internal: false,
    author: sender,
    sender,
    created_at: now,
    attachments: [],
  });

  const openConversation = async (page: Page) => {
    const articles = [article("2", "Synthetic question", "Customer")];
    let current = { ...ticket };
    let olderLeft = true;
    await page.route("**/api/inbox", (route) => {
      const { operation, input } = route.request().postDataJSON();
      const extras = emptyConversationExtras(operation);
      if (extras) return route.fulfill({ json: extras });
      switch (operation) {
        case "CHECK":
          return route.fulfill({ json: { allowed: true } });
        case "WAITING_SUMMARY":
          return route.fulfill({ json: { teams: [] } });
        case "LIST":
          return route.fulfill({
            json: { items: [ticket], next_cursor: null },
          });
        case "CONVERSATION_LIST":
          return route.fulfill({ json: conversationPage([ticket]) });
        case "SHOW":
          return route.fulfill({
            json: {
              ...current,
              can_update: true,
              can_reply: true,
              viewer_id: "12",
              teams: [{ id: "2", name: ticket.team }],
              owners: [{ id: "12", name: "Synthetic agent" }],
              states: [
                { id: "2", name: "open", closed: false },
                { id: "4", name: "closed", closed: true },
              ],
              owner_team_id: "2",
              upload_constraints: {
                accepted: null,
                maximum_file_bytes: 1_024,
                maximum_files: 2,
                maximum_total_bytes: 2_048,
              },
            },
          });
        case "UPDATE":
          current = {
            ...current,
            ...(input.owner_id
              ? { owner_id: input.owner_id, owner: "Synthetic agent" }
              : { closed: true, state: "closed" }),
            updated_at: "2026-11-25T09:02:00.000Z",
          };
          return route.fulfill({
            json: {
              state: "APPLIED",
              ticket_id: ticket.id,
              operation_id: input.operation_id,
            },
          });
        case "ARTICLES":
          if (input.before) {
            olderLeft = false;
            return route.fulfill({
              json: {
                items: [article("1", "Synthetic earlier message", "Customer")],
                next_cursor: null,
              },
            });
          }
          return route.fulfill({
            json: {
              items: [...articles].reverse(),
              next_cursor: olderLeft ? "2" : null,
            },
          });
        default:
          return route.fallback();
      }
    });
    await page.goto("/app?view=inbox&ticket=1042");
    await expect(page.locator('[data-article-id="2"]')).toBeVisible();
    return articles;
  };

  test("a message that arrives in the open conversation is announced", async ({
    page,
  }) => {
    const articles = await openConversation(page);
    const news = page.getByRole("status").filter({
      hasText: t("conversation.newMessages", {
        count: formatNumber(1, locale),
      }),
    });
    await expect(news).toHaveCount(0);
    articles.push(article("3", "Synthetic follow-up", "Customer"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator('[data-article-id="3"]')).toBeVisible();
    await expect(news).toHaveCount(1);
    await expectAxeClean(page);
  });

  test("loading earlier messages by keyboard keeps focus in the history", async ({
    page,
  }) => {
    await openConversation(page);
    const older = page.getByRole("button", {
      name: t("inbox.older"),
      exact: true,
    });
    await pressWhenReady(older, "Enter");
    await expect(page.locator('[data-article-id="1"]')).toBeAttached();
    await expect(older).toHaveCount(0);
    await expect(
      page.getByRole("region", { name: t("inbox.history"), exact: true }),
    ).toBeFocused();
  });

  test("saving an owner or closing a case keeps the keyboard focus", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "Phones show details apart");
    await openConversation(page);
    const owner = page.getByLabel(t("details.owner"), { exact: true });
    await owner.focus();
    await owner.selectOption("12");
    await expect(owner).toHaveValue("12");
    await expect(owner).toBeEnabled();
    await expect(owner).toBeFocused();
    await pressWhenReady(
      page
        .getByRole("complementary", { name: t("details.title"), exact: true })
        .getByRole("button", { name: t("details.closeCase"), exact: true }),
      "Enter",
    );
    await expect(
      page.getByText(t("conversation.caseClosed"), { exact: true }),
    ).toBeVisible();
    await expect(page.locator(":focus")).toHaveCount(1);
  });

  test("the one-key search shortcut can be turned off", async ({ page }) => {
    await installWorkspaceReadFixture(page, role);
    await page.goto("/app?view=groups");
    await waitForTenantView(page, "groups");
    const search = page.locator(".toolbar .search input");
    await page.keyboard.press("/");
    await expect(search).toBeFocused();
    await page.evaluate(() =>
      localStorage.setItem("wasalx.slash-shortcut", "off"),
    );
    await page.reload();
    await waitForTenantView(page, "groups");
    await page.keyboard.press("/");
    await expect(search).not.toBeFocused();
  });
}
