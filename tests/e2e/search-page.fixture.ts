import { expect, test, type Page } from "@playwright/test";
import { conversationPage, emptyConversationExtras } from "./conversation-page";
import { axeOnReady } from "../helpers/browser-readiness.mjs";
import type { SearchInput, SearchResults } from "../../lib/search-contract";
import type { InboxDetail, InboxTicket } from "../../lib/inbox-contract";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";

// The search button of the Inbox opens a page that finds messages, cases and files. What was searched lives in the
// address, so a reload, Back and a copied link show the same results.

const at = "2026-12-01T09:00:00.000Z";
const group = "30000000-0000-4000-8000-000000000001";
const message = "40000000-0000-4000-8000-000000000001";
const ticket: InboxTicket = {
  id: "15010",
  number: "15010",
  title: "Synthetic refund",
  updated_at: at,
  state: "open",
  closed: false,
  team: "Synthetic support",
  team_id: "2",
  owner: null,
  owner_id: "1",
  customer: "Synthetic customer",
  channel: "whatsapp",
};
const detail: InboxDetail = {
  ...ticket,
  can_update: false,
  can_reply: false,
  teams: [{ id: ticket.team_id, name: ticket.team }],
  owners: [],
  states: [{ id: "2", name: "open", closed: false }],
  owner_team_id: ticket.team_id,
  upload_constraints: {
    accepted: null,
    maximum_file_bytes: 1048576,
    maximum_files: 1,
    maximum_total_bytes: 1048576,
  },
};
const found: SearchResults = {
  conversations: [
    {
      kind: "private",
      id: ticket.id,
      ticket_number: ticket.number,
      message_id: null,
      name: "Synthetic customer",
      text: "Where is my REFUND now?",
      at,
    },
    {
      kind: "group",
      id: group,
      ticket_number: null,
      message_id: message,
      name: "Synthetic branch",
      text: "One refund is missing",
      at,
    },
  ],
  cases: [
    {
      ticket_number: ticket.number,
      title: ticket.title,
      team: ticket.team,
      state: "open",
      closed: false,
    },
  ],
  files: [
    {
      kind: "case",
      id: ticket.id,
      ticket_number: ticket.number,
      message_id: null,
      filename: "refund-form.pdf",
      name: "Synthetic customer",
      at,
    },
  ],
  more: { conversations: true, cases: false, files: false },
};
const nothing: SearchResults = {
  conversations: [],
  cases: [],
  files: [],
  more: { conversations: false, cases: false, files: false },
};

async function installSearch(page: Page) {
  const searches: SearchInput[] = [];
  await page.route("**/api/inbox", (route) => {
    const { operation, input } = route.request().postDataJSON() as {
      operation: string;
      input: SearchInput;
    };
    if (operation === "CHECK")
      return route.fulfill({ json: { allowed: true } });
    if (operation === "WAITING_SUMMARY")
      return route.fulfill({ json: { teams: [], longest: [] } });
    if (operation === "CONVERSATION_START_OPTIONS")
      return route.fulfill({ json: { connections: [] } });
    if (operation === "SEARCH") {
      searches.push(input);
      if (input.query !== "refund") return route.fulfill({ json: nothing });
      return route.fulfill({
        json: input.type
          ? {
              ...nothing,
              [input.type]: found[input.type],
            }
          : found,
      });
    }
    if (operation === "LIST")
      return route.fulfill({ json: { items: [ticket], next_cursor: null } });
    if (operation === "SHOW") return route.fulfill({ json: detail });
    if (operation === "ARTICLES")
      return route.fulfill({ json: { items: [], next_cursor: null } });
    const extras = emptyConversationExtras(operation);
    if (extras) return route.fulfill({ json: extras });
    if (operation !== "CONVERSATION_LIST") return route.fallback();
    return route.fulfill({ json: conversationPage([ticket]) });
  });
  return searches;
}

export function registerSearchPageJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "supervisor") return;
  const t = createTranslator(getMessages(locale));

  test("the Search page finds messages, cases and files and keeps them in the address", async ({
    page,
  }, testInfo) => {
    const searches = await installSearch(page);
    await open(page, "inbox");
    const opener = page
      .getByRole("complementary")
      .getByRole("button", { name: t("inboxList.search"), exact: true });
    await opener.click();
    const field = page.getByRole("searchbox", {
      name: t("search.title"),
      exact: true,
    });
    await expect(field).toBeFocused();
    await expect(page).toHaveURL(/[?&]workspace=search(?:&|$)/u);
    const section = (
      name: "search.conversations" | "search.cases" | "search.files",
    ) => page.getByRole("region", { name: t(name), exact: true });

    // One letter is not a search yet.
    await field.fill("r");
    await field.fill("refund");
    await expect(section("search.conversations")).toBeVisible();
    expect(searches.every((search) => search.query.length > 1)).toBe(true);
    expect(searches.at(-1)).toMatchObject({ query: "refund", days: 30 });
    await expect(section("search.conversations").locator("mark")).toHaveText([
      "REFUND",
      "refund",
    ]);
    await expect(section("search.cases")).toContainText(`#${ticket.number}`);
    await expect(section("search.files")).toContainText("refund-form.pdf");
    const audit = await axeOnReady(page, "#main-content");
    expect(
      (await audit.withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
        .violations,
    ).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
    ).toBeLessThanOrEqual(1);

    // One kind and another period ask again, and the address keeps both.
    await section("search.conversations")
      .getByRole("button", { name: t("search.showAll"), exact: true })
      .click();
    await expect(section("search.cases")).toHaveCount(0);
    await page
      .getByRole("combobox", { name: t("search.date"), exact: true })
      .selectOption({ label: t("search.anyTime") });
    await expect
      .poll(() => searches.at(-1))
      .toMatchObject({ query: "refund", type: "conversations" });
    await expect.poll(() => searches.at(-1)?.days).toBeUndefined();
    await page.reload();
    await expect(field).toHaveValue("refund");
    await expect(section("search.conversations")).toBeVisible();
    await expect(section("search.files")).toHaveCount(0);

    // A result opens its chat, and Back returns to the same results.
    await section("search.conversations")
      .getByRole("button", { name: "Synthetic customer", exact: true })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`[?&]ticket=${ticket.number}(?:&|$)`, "u"),
    );
    await expect(field).toHaveCount(0);
    await page.goBack();
    await expect(field).toHaveValue("refund");
    await expect(section("search.conversations")).toBeVisible();

    await field.fill("unknown");
    await expect(
      page.getByRole("status").filter({ hasText: t("search.nothing") }),
    ).toBeVisible();
    if (testInfo.project.name === "mobile-390") {
      await page
        .getByRole("button", { name: t("search.back"), exact: true })
        .click();
      await expect(opener).toBeVisible();
      await expect(page).not.toHaveURL(/[?&](?:workspace|find)=/u);
    }
  });
}
