import { expect, test, type Page } from "@playwright/test";
import type { InboxTicket } from "../../lib/inbox-contract";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";

// Issue 1489: the Inbox status filter and search live in the URL. Typing replaces the history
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

type ListInput = {
  state?: string;
  query?: string;
  before?: string;
  ticket_number?: string;
};

async function installInbox(page: Page) {
  const lists: ListInput[] = [];
  await page.route("**" + inbox, (route) => {
    const { operation, input } = route.request().postDataJSON() as {
      operation: string;
      input: ListInput;
    };
    if (operation === "CHECK")
      return route.fulfill({ json: { allowed: true } });
    if (operation !== "LIST") return route.fallback();
    if (!input.ticket_number) lists.push(input);
    const items = tickets.filter(
      (row) =>
        (!input.ticket_number || row.number === input.ticket_number) &&
        (!input.state || (input.state === "closed") === row.closed) &&
        (!input.query || row.title.includes(input.query)),
    );
    return route.fulfill({ json: { items, next_cursor: null } });
  });
  return lists;
}

export function registerInboxUrlStateJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "supervisor") return;
  const t = createTranslator(getMessages(locale));
  const query = locale === "ar" ? "طلب استرداد" : "refund";
  const filter = (page: Page) =>
    page.getByRole("combobox", { name: t("inbox.filter"), exact: true });
  const search = (page: Page) =>
    page.getByRole("searchbox", { name: t("inbox.search"), exact: true });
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
    await expect(filter(page)).toHaveValue(state);
    await expect(search(page)).toHaveValue(query);
    const shown = state === "open" ? tickets[1]! : tickets[2]!;
    const hidden = state === "open" ? tickets[2]! : tickets[1]!;
    await expect(row(page, shown.title)).toBeVisible();
    await expect(row(page, hidden.title)).toHaveCount(0);
    await expect(
      row(page, state === "open" ? tickets[0]!.title : tickets[3]!.title),
    ).toHaveCount(0);
    await expect.poll(() => lists.at(-1)).toMatchObject({ state, query });
  };

  test("Inbox filter and search persist in the URL across reload, history and a copied link", async ({
    page,
  }) => {
    const lists = await installInbox(page);
    await open(page, "inbox");
    await expect(filter(page)).toHaveValue("open");
    await expect(row(page, tickets[0]!.title)).toBeVisible();
    expect(params(page)).toEqual({ filter: null, q: null });

    // Typing replaces the current history entry.
    const typedFrom = await historyLength(page);
    await search(page).fill(query);
    await expect.poll(() => params(page)).toEqual({ filter: null, q: query });
    expect(await historyLength(page)).toBe(typedFrom);
    await expectRestored(page, lists, "open");

    // A filter change pushes one entry so Back returns to the previous filter.
    await filter(page).selectOption("closed");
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

      // All is kept by name, and an unknown filter falls back to Open and leaves the URL.
      await filter(shared).selectOption("all");
      await expect.poll(() => params(shared).filter).toBe("all");
      await expect(row(shared, tickets[1]!.title)).toBeVisible();
      await expect(row(shared, tickets[2]!.title)).toBeVisible();
      await expect.poll(() => sharedLists.at(-1)).toEqual({ limit: 50, query });
      await shared.goto(copied.replace("filter=closed", "filter=nonsense"));
      await expect(filter(shared)).toHaveValue("open");
      await expect
        .poll(() => params(shared))
        .toEqual({ filter: null, q: query });
    } finally {
      await shared.close();
    }
  });
}
