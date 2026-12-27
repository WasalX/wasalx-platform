import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import type { InboxDetail, InboxTicket } from "../../lib/inbox-contract";
import { readStableLayout } from "../helpers/browser-readiness.mjs";
import { conversationPage, emptyConversationExtras } from "./conversation-page";

const now = "2026-11-25T09:00:00.000Z";
const customer = "Synthetic customer";
const ticket: InboxTicket = {
  id: "52",
  number: "1052",
  title: "Synthetic read-only conversation",
  updated_at: now,
  state: "open",
  closed: false,
  team: "Synthetic support",
  team_id: "2",
  owner: null,
  owner_id: "1",
  customer,
  channel: "whatsapp",
};
// Long enough to scroll, so a note after the messages is far from the header.
const messages = Array.from({ length: 24 }, (_, index) => ({
  id: String(index + 1),
  body: `Synthetic message ${index + 1}`,
  body_complete: true,
  body_sha256: "a".repeat(64),
  total_characters: 20,
  internal: false,
  author: null,
  sender: "Customer",
  created_at: now,
  attachments: [],
})).reverse();

// The exact copy, so an edit that drops who can help fails here.
const copy: Record<Locale, string> = {
  en: "You can only read this conversation. An Owner or Administrator can give you “Reply and change” in Teams.",
  ar: "يمكنك قراءة هذه المحادثة فقط. يستطيع مالك أو مسؤول منحك صلاحية «الرد والتعديل» من «الفرق».",
};

async function installInbox(page: Page, access: { canUpdate: boolean }) {
  await page.clock.setFixedTime(new Date(now));
  await page.route("**/api/inbox", (route) => {
    const { operation, input = {} } = route.request().postDataJSON();
    const json = (value: unknown) => route.fulfill({ json: value });
    if (operation === "CHECK") return json({ allowed: true });
    if (operation === "CONVERSATION_LIST")
      return json(conversationPage([ticket]));
    if (operation === "LIST")
      return json({ items: [ticket], next_cursor: null });
    const extras = emptyConversationExtras(operation);
    if (extras) return json(extras);
    if (input.ticket_id !== ticket.id) return route.fallback();
    if (operation === "ARTICLES")
      return json({ items: messages, next_cursor: null });
    if (operation !== "SHOW") return route.fallback();
    const detail: InboxDetail = {
      ...ticket,
      can_update: access.canUpdate,
      can_reply: true,
      viewer_id: "12",
      teams: [{ id: ticket.team_id, name: ticket.team }],
      owners: [],
      owner_team_id: ticket.team_id,
      states: [{ id: "2", name: "open", closed: false }],
      upload_constraints: {
        accepted: null,
        maximum_file_bytes: 1_024,
        maximum_files: 1,
        maximum_total_bytes: 1_024,
      },
    };
    return json(detail);
  });
}

/** #1487: a conversation the person can only read says so, and who can help, right under its header. */
export function registerInboxReadOnlyNoteJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  // The note is the same for every role, and the agent job has the time the owner shards lack (#527).
  if (role !== "agent") return;
  const t = createTranslator(getMessages(locale));

  test("a read-only conversation says who can grant access under its header", async ({
    page,
  }) => {
    const access = { canUpdate: false };
    await installInbox(page, access);
    await open(page, "inbox");
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      locale === "ar" ? "rtl" : "ltr",
    );
    const openTicket = async () => {
      await page.locator("[data-conversation]").click();
      await expect(
        page.getByRole("heading", {
          level: 2,
          name: customer,
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.locator('[data-article-id="24"]')).toBeVisible();
    };
    await openTicket();

    const note = page.getByText(copy[locale], { exact: true });
    await expect(note).toHaveCount(1);
    await expect(note).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#inbox-message")).toHaveCount(0);

    const layout = await readStableLayout(page, () =>
      note.evaluate((element) => {
        const header = element.previousElementSibling!;
        const pane = element.parentElement!.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        return {
          after: header.tagName,
          gap: Math.round(box.top - header.getBoundingClientRect().bottom),
          fits:
            box.left >= pane.left &&
            box.right <= pane.right &&
            element.scrollWidth <= element.clientWidth,
          pageFits:
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        };
      }),
    );
    expect(layout).toEqual({
      after: "HEADER",
      gap: 0,
      fits: true,
      pageFits: true,
    });

    // With access the note is gone and the reply field is back.
    access.canUpdate = true;
    await page.reload();
    await expect(page.locator("#inbox-message")).toBeVisible();
    await expect(
      page.getByText(t("teamsAdmin.change"), { exact: false }),
    ).toHaveCount(0);
  });
}
