import { channelText } from "../../lib/channels-catalog";
import { expect, test, type Page } from "@playwright/test";
import { conversationPage, emptyConversationExtras } from "./conversation-page";
import type { ConversationListInput } from "../../lib/conversations-contract";
import type { InboxTicket } from "../../lib/inbox-contract";
import type { Locale } from "../../lib/i18n/locales";
import { formatNumber } from "../../lib/i18n/format";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";

// Issue 1489: the Inbox filters and search live in the URL. Typing replaces the history
// entry, a filter change pushes one, and a reload, Back and a copied link restore both.

const inbox = "/api/inbox";
const updatedAt = "2026-12-01T09:00:00.000Z";
const base: InboxTicket = {
  id: "14890",
  number: "14890",
  title: "Synthetic open delivery",
  updated_at: updatedAt,
  state: "open",
  closed: false,
  team: "Synthetic support",
  team_id: "2",
  owner: null,
  owner_id: "1",
  customer: "Synthetic customer",
  channel: "whatsapp",
};
const tickets: InboxTicket[] = [
  base,
  {
    ...base,
    id: "14891",
    number: "14891",
    title: "Synthetic open refund طلب استرداد",
  },
  {
    ...base,
    id: "14892",
    number: "14892",
    title: "Synthetic closed refund طلب استرداد",
    state: "closed",
    closed: true,
  },
  {
    ...base,
    id: "14893",
    number: "14893",
    title: "Synthetic closed delivery",
    state: "closed",
    closed: true,
  },
];

type ListInput = ConversationListInput & { ticket_number?: string };

async function installInbox(page: Page) {
  const lists: ListInput[] = [];
  await page.route("**" + inbox, (route) => {
    const { operation, input } = route.request().postDataJSON() as {
      operation: string;
      input: ListInput;
    };
    if (operation === "CHECK")
      return route.fulfill({ json: { allowed: true } });
    // Filter choices come from the loaded rows when these are empty.
    if (operation === "WAITING_SUMMARY")
      return route.fulfill({ json: { teams: [], longest: [] } });
    if (operation === "CONVERSATION_START_OPTIONS")
      return route.fulfill({ json: { connections: [] } });
    const extras = emptyConversationExtras(operation);
    if (extras) return route.fulfill({ json: extras });
    if (operation !== "CONVERSATION_LIST") return route.fallback();
    lists.push(input);
    const items = tickets.filter(
      (row) =>
        (input.closed === true) === row.closed &&
        (!input.query || row.title.includes(input.query)),
    );
    return route.fulfill({ json: conversationPage(items) });
  });
  return lists;
}

export function registerInboxUrlStateJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "supervisor") return;
  const t = createTranslator(getMessages(locale));
  const query = locale === "ar" ? "طلب استرداد" : "refund";
  const list = (page: Page) =>
    page.getByRole("complementary", { name: t("inboxList.list"), exact: true });
  const closedChip = (page: Page) =>
    list(page).getByRole("button", {
      name: t("inboxList.closed"),
      exact: true,
    });
  const showFilters = async (page: Page) => {
    if (!(await closedChip(page).isVisible()))
      await list(page).locator('[aria-controls~="inbox-filters"]').click();
  };
  const search = (page: Page) =>
    page.getByRole("searchbox", {
      name: t("inboxList.searchLabel"),
      exact: true,
    });
  const row = (page: Page, title: string) =>
    page.getByRole("button").filter({ hasText: title });
  const params = (page: Page) => {
    const url = new URL(page.url());
    return {
      filter: url.searchParams.get("filter"),
      q: url.searchParams.get("q"),
    };
  };
  const historyLength = (page: Page) =>
    page.evaluate(() => window.history.length);
  const expectRestored = async (
    page: Page,
    lists: ListInput[],
    state: "open" | "closed",
  ) => {
    // A search from the address opens the filters by itself.
    await expect(closedChip(page)).toHaveAttribute(
      "aria-pressed",
      String(state === "closed"),
    );
    await expect(search(page)).toHaveValue(query);
    const shown = state === "open" ? tickets[1]! : tickets[2]!;
    const hidden = state === "open" ? tickets[2]! : tickets[1]!;
    await expect(row(page, shown.title)).toBeVisible();
    await expect(row(page, hidden.title)).toHaveCount(0);
    await expect(
      row(page, state === "open" ? tickets[0]!.title : tickets[3]!.title),
    ).toHaveCount(0);
    await expect
      .poll(() => lists.at(-1))
      .toEqual({
        view: "all",
        limit: 50,
        query,
        ...(state === "closed" ? { closed: true } : {}),
      });
  };

  const all = { view: "all", limit: 50 } as const;
  const viewCounts = (page: Page) =>
    list(page)
      .getByRole("group", { name: t("inboxList.view"), exact: true })
      .locator("button span");

  test("Inbox requests channel pages, scoped counts and a fresh first page on clear", async ({
    page,
  }) => {
    await installInbox(page);
    const inputs: ListInput[] = [];
    await page.route("**" + inbox, (route) => {
      const { operation, input } = route.request().postDataJSON();
      if (operation !== "CONVERSATION_LIST") return route.fallback();
      inputs.push(input);
      if (!input.channel)
        return route.fulfill({ json: conversationPage([base], "all-cursor") });
      const second = Boolean(input.cursor);
      const result = conversationPage(
        [second ? tickets[1]! : base],
        second ? null : "email-cursor",
      );
      Object.assign(result.items[0]!, {
        kind: second ? "email" : "other",
        channel: "EMAIL",
      });
      result.counts = { all: 2, waiting: 1, mine: 0 };
      return route.fulfill({ json: result });
    });
    await open(page, "inbox");
    const panel = list(page);
    await expect(panel.locator('[data-channel="WHATSAPP"]')).toBeVisible();
    await showFilters(page);
    const select = panel.getByRole("combobox", {
      name: channelText[locale]("inboxList.channel"),
    });
    await select.selectOption("EMAIL");
    const email = panel.locator('[data-channel="EMAIL"]');
    await expect(email).toHaveCount(1);
    await expect(viewCounts(page)).toHaveText(
      [2, 1, 0].map((value) => formatNumber(value, locale)),
    );
    await panel.getByRole("button", { name: t("inboxList.more") }).click();
    await expect(email).toHaveCount(2);
    await expect(
      panel.getByRole("button", { name: t("inboxList.more") }),
    ).toHaveCount(0);
    await select.selectOption("");
    await expect(panel.locator('[data-channel="WHATSAPP"]')).toBeVisible();
    await expect(email).toHaveCount(0);
    await expect(viewCounts(page)).toHaveText(
      [1, 0, 0].map((value) => formatNumber(value, locale)),
    );
    expect(inputs).toEqual([
      all,
      { ...all, channel: "EMAIL" },
      { ...all, channel: "EMAIL", cursor: "email-cursor" },
      all,
    ]);
  });

  test("Inbox keeps later channel matches reachable and clears the filter", async ({
    page,
  }) => {
    await installInbox(page);
    const inputs: ListInput[] = [];
    let legacyFirstPage = false;
    const result = conversationPage([tickets[1]!]);
    Object.assign(result.items[0]!, { kind: "other", channel: "TELEGRAM" });
    await page.route("**" + inbox, (route) => {
      const { operation, input } = route.request().postDataJSON();
      if (operation !== "CONVERSATION_LIST") return route.fallback();
      inputs.push(input);
      if (input.channel) {
        legacyFirstPage = true;
        expectFailure(page, inbox, 400);
        return route.fulfill({
          status: 400,
          json: { error: "Unsupported filter" },
        });
      }
      if (legacyFirstPage) {
        legacyFirstPage = false;
        return route.fulfill({ json: conversationPage([base], "next") });
      }
      if (!input.cursor)
        return route.fulfill({
          json: conversationPage([base], null, result.items),
        });
      expect(input.cursor).toBe("next");
      return route.fulfill({ json: result });
    });
    await open(page, "inbox");
    const panel = list(page);
    const first = panel.locator('[data-channel="WHATSAPP"]');
    await expect(first).toHaveAttribute(
      "title",
      channelText[locale]("channels.type.WHATSAPP"),
    );
    await showFilters(page);
    const channel = panel.getByRole("combobox", {
      name: channelText[locale]("inboxList.channel"),
    });
    await channel.selectOption({
      label: channelText[locale]("channels.type.TELEGRAM"),
    });
    await expect(first).toHaveCount(0);
    await expect(panel.getByRole("status")).toHaveText(t("inboxList.more"));
    await expect(viewCounts(page)).toHaveCount(0);
    await expect(
      panel.getByText(t("inboxList.noMatch"), { exact: true }),
    ).toHaveCount(0);
    await expect(page).toHaveURL(/filter=channel-TELEGRAM/u);
    await panel.getByRole("button", { name: t("inboxList.more") }).click();
    const match = row(page, tickets[1]!.title);
    await expect(match).toHaveAccessibleName(
      new RegExp(channelText[locale]("channels.type.TELEGRAM"), "u"),
    );
    await expect(first).toHaveCount(0);
    await panel
      .getByRole("button", { name: t("inboxList.clearFilters") })
      .click();
    await expect(channel).toHaveValue("");
    await expect(first).toBeVisible();
    await expect(match).toBeVisible();
    await expect(page).not.toHaveURL(/filter=/u);
    expect(inputs).toEqual([
      all,
      { ...all, channel: "TELEGRAM" },
      all,
      { ...all, cursor: "next" },
      all,
    ]);
  });

  test("Inbox filter and search persist in the URL across reload, history and a copied link", async ({
    page,
  }) => {
    const lists = await installInbox(page);
    await open(page, "inbox");
    await expect(row(page, tickets[0]!.title)).toBeVisible();
    await expect(search(page)).toHaveCount(0);
    expect(params(page)).toEqual({ filter: null, q: null });

    // Typing replaces the current history entry.
    const typedFrom = await historyLength(page);
    await showFilters(page);
    await search(page).fill(query);
    await expect.poll(() => params(page)).toEqual({ filter: null, q: query });
    expect(await historyLength(page)).toBe(typedFrom);
    await expectRestored(page, lists, "open");

    // A filter change pushes one entry so Back returns to the previous filter.
    await closedChip(page).click();
    await expect
      .poll(() => params(page))
      .toEqual({ filter: "closed", q: query });
    expect(await historyLength(page)).toBe(typedFrom + 1);
    await expectRestored(page, lists, "closed");
    const copied = page.url();

    await page.reload();
    await expectRestored(page, lists, "closed");
    expect(params(page)).toEqual({ filter: "closed", q: query });

    await page.goBack();
    await expect.poll(() => params(page)).toEqual({ filter: null, q: query });
    await expectRestored(page, lists, "open");

    await page.goForward();
    await expect
      .poll(() => params(page))
      .toEqual({ filter: "closed", q: query });
    await expectRestored(page, lists, "closed");

    // A copied link opens the same filtered list in a new tab.
    const shared = await page.context().newPage();
    try {
      const sharedLists = await installInbox(shared);
      await shared.goto(copied);
      await expect(shared.locator("html")).toHaveAttribute("lang", locale);
      await expectRestored(shared, sharedLists, "closed");
      expect(params(shared)).toEqual({ filter: "closed", q: query });

      // Filters combine in one value, and an unknown filter falls back to All and leaves the URL.
      await list(shared)
        .getByRole("group", { name: t("inboxList.view"), exact: true })
        .getByRole("button", { name: t("inboxList.view.mine") })
        .click();
      await expect.poll(() => params(shared).filter).toBe("mine.closed");
      await expect
        .poll(() => sharedLists.at(-1))
        .toEqual({ view: "mine", limit: 50, closed: true, query });
      await shared.goto(copied.replace("filter=closed", "filter=nonsense"));
      await expect(row(shared, tickets[1]!.title)).toBeVisible();
      await expect(row(shared, tickets[2]!.title)).toHaveCount(0);
      await expect
        .poll(() => params(shared))
        .toEqual({ filter: null, q: query });
    } finally {
      await shared.close();
    }
  });
}
