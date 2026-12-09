import { expect, test, type Page } from "@playwright/test";
import type { InboxTicket } from "../../lib/inbox-contract";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { readStableLayout } from "../helpers/browser-readiness.mjs";

// Issue 1490: agents and supervisors pick "Assigned to me" or "Unassigned". The server narrows the list,
// the view stays in the URL (#1489), and the filter bar keeps its Arabic labels and right-to-left layout.

const inbox = "/api/inbox";
const updatedAt = "2026-12-01T09:00:00.000Z";
const base: InboxTicket = {
  id: "14900",
  number: "14900",
  title: "Synthetic unassigned request",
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
const unassigned = base;
const mine: InboxTicket = {
  ...base,
  id: "14901",
  number: "14901",
  title: "Synthetic request I own",
  owner: "Synthetic operator",
  owner_id: "12",
};
const theirs: InboxTicket = {
  ...base,
  id: "14902",
  number: "14902",
  title: "Synthetic request a colleague owns",
  owner: "Synthetic colleague",
  owner_id: "13",
};
const closedMine: InboxTicket = {
  ...mine,
  id: "14903",
  number: "14903",
  title: "Synthetic closed request I owned",
  state: "closed",
  closed: true,
};
const tickets = [unassigned, mine, theirs, closedMine];

type ListInput = {
  limit?: number;
  state?: string;
  assignee?: string;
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
    // The simulated help desk owns the narrowing, as the add-on does for the signed-in operator (native user 12).
    const items = tickets.filter(
      (row) =>
        (!input.ticket_number || row.number === input.ticket_number) &&
        (!input.state || (input.state === "closed") === row.closed) &&
        (!input.assignee ||
          row.owner_id === (input.assignee === "me" ? "12" : "1")),
    );
    return route.fulfill({ json: { items, next_cursor: null } });
  });
  return lists;
}

export function registerInboxAssignmentViewJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "agent" && role !== "supervisor") return;
  const t = createTranslator(getMessages(locale));
  const filter = (page: Page) =>
    page.getByRole("combobox", { name: t("inbox.filter"), exact: true });
  const row = (page: Page, ticket: InboxTicket) =>
    page.getByRole("button").filter({ hasText: ticket.title });
  const view = (page: Page) => new URL(page.url()).searchParams.get("filter");
  const expectRows = async (page: Page, shown: InboxTicket[]) => {
    for (const ticket of tickets) {
      if (shown.includes(ticket)) await expect(row(page, ticket)).toBeVisible();
      else await expect(row(page, ticket)).toHaveCount(0);
    }
  };

  test(`${role} works the Assigned to me and Unassigned Inbox views from the server`, async ({
    page,
  }) => {
    const lists = await installInbox(page);
    await open(page, "inbox");
    await expectRows(page, [unassigned, mine, theirs]);
    await expect(filter(page).locator("option")).toHaveText([
      t("inbox.open"),
      t("inbox.assignedToMe"),
      t("inbox.unassigned"),
      t("inbox.closed"),
      t("inbox.all"),
    ]);

    await filter(page).selectOption({ label: t("inbox.assignedToMe") });
    await expect.poll(() => view(page)).toBe("mine");
    await expect
      .poll(() => lists.at(-1))
      .toEqual({ limit: 50, state: "open", assignee: "me" });
    await expectRows(page, [mine]);

    await page.reload();
    await expect(filter(page)).toHaveValue("mine");
    await expect
      .poll(() => lists.at(-1))
      .toEqual({ limit: 50, state: "open", assignee: "me" });
    await expectRows(page, [mine]);

    await filter(page).selectOption({ label: t("inbox.unassigned") });
    await expect.poll(() => view(page)).toBe("unassigned");
    await expect
      .poll(() => lists.at(-1))
      .toEqual({ limit: 50, state: "open", assignee: "none" });
    await expectRows(page, [unassigned]);
    await expect(row(page, unassigned)).toContainText(t("inbox.unassigned"));

    // Right-to-left check: the filter bar follows the page direction and stays inside the list pane.
    const direction = locale === "ar" ? "rtl" : "ltr";
    await expect(page.locator("html")).toHaveAttribute("dir", direction);
    expect(
      await filter(page).evaluate(
        (element) => getComputedStyle(element).direction,
      ),
    ).toBe(direction);
    const fits = await readStableLayout(page, () =>
      filter(page).evaluate((element) => {
        const pane = element.closest("aside")?.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        return (
          Boolean(pane) &&
          box.left >= pane!.left - 0.5 &&
          box.right <= pane!.right + 0.5
        );
      }),
    );
    expect(fits, "the view filter overflows the conversation list").toBe(true);

    await page.goBack();
    await expect.poll(() => view(page)).toBe("mine");
    await expect(filter(page)).toHaveValue("mine");
    await expectRows(page, [mine]);

    await filter(page).selectOption({ label: t("inbox.open") });
    await expect.poll(() => view(page)).toBeNull();
    await expect.poll(() => lists.at(-1)).toEqual({ limit: 50, state: "open" });
    await expectRows(page, [unassigned, mine, theirs]);
  });
}
