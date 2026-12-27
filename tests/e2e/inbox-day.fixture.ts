import { expect, test, type Page } from "@playwright/test";
import { shortDuration } from "../../app/conversation/thread-model";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import type {
  InboxArticle,
  InboxDetail,
  InboxTicket,
} from "../../lib/inbox-contract";
import type { StartConversationOptions } from "../../lib/start-conversation-contract";
import { conversationPage, emptyConversationExtras } from "./conversation-page";

const now = "2026-11-25T09:00:00.000Z";
const minutesAgo = (minutes: number) =>
  new Date(Date.parse(now) - minutes * 60_000).toISOString();
const connection = "17000000-0000-4000-8000-000000000001";

const texts = {
  en: {
    people: ["Dana Example", "Omar Example", "Lina Example"],
    title: "Synthetic question",
    question: "When are you open tomorrow?",
    greeting: "Welcome",
    reply: "Hello {customer}, we are open from 9 to 5. {agent}",
    sent: "Hello Lina Example, we are open from 9 to 5. Synthetic agent",
    tag: "Opening hours",
    agent: "Synthetic agent",
    colleague: "Synthetic colleague",
    note: "Synthetic note: call back on Sunday",
    template: "follow_up",
    body: "Hello {{1}}, your request {{2}} is ready.",
    values: ["Sami", "7"],
    preview: "Hello Sami, your request 7 is ready.",
    customer: "Sami Example",
  },
  ar: {
    people: ["دانة مثال", "عمر مثال", "لينا مثال"],
    title: "سؤال تجريبي",
    question: "متى تفتحون غدا؟",
    greeting: "ترحيب",
    reply: "مرحبا {customer}، نعمل من 9 إلى 5. {agent}",
    sent: "مرحبا لينا مثال، نعمل من 9 إلى 5. موظف تجريبي",
    tag: "ساعات العمل",
    agent: "موظف تجريبي",
    colleague: "زميل تجريبي",
    note: "ملاحظة تجريبية: اتصل يوم الأحد",
    template: "follow_up",
    body: "مرحبا {{1}}، طلبك {{2}} جاهز.",
    values: ["سامي", "7"],
    preview: "مرحبا سامي، طلبك 7 جاهز.",
    customer: "سامي مثال",
  },
} as const;

type Row = InboxTicket & { waiting_since: string | null; tags: string[] };

/** A help desk with three waiting customers. Every write changes it, so each step sees the last one. */
async function installDay(page: Page, locale: Locale) {
  const text = texts[locale];
  await page.clock.setFixedTime(new Date(now));
  // Newest first, as the server lists them; its waiting view starts with the longest wait.
  const rows: Row[] = [2, 20, 95].map((minutes, index) => ({
    id: String(51 + index),
    number: String(1051 + index),
    title: `${text.title} ${index + 1}`,
    updated_at: minutesAgo(minutes),
    waiting_since: minutesAgo(minutes),
    tags: [],
    state: "open",
    closed: false,
    team: "Synthetic support",
    team_id: "2",
    owner: null,
    owner_id: "1",
    customer: text.people[index]!,
    channel: "whatsapp",
  }));
  const articles = new Map<string, InboxArticle[]>();
  const say = (id: string, body: string, sender: string, internal = false) => {
    const items = articles.get(id) ?? [];
    articles.set(id, [
      {
        id: `${id}${items.length + 1}`,
        body,
        body_complete: true,
        body_sha256: "a".repeat(64),
        total_characters: body.length,
        internal,
        author: sender === "Customer" ? null : text.agent,
        sender,
        created_at: now,
        attachments: [],
      },
      ...items,
    ]);
  };
  for (const row of rows) say(row.id, text.question, "Customer");
  const owners = [
    { id: "12", name: text.agent },
    { id: "13", name: text.colleague },
  ];
  const writes: Array<{ operation: string; input: Record<string, unknown> }> =
    [];
  let version = 0;
  const touch = (row: Row) => {
    row.updated_at = new Date(
      Date.parse(now) + ++version * 1_000,
    ).toISOString();
  };

  await page.route("**/api/inbox", (route) => {
    const { operation, input = {} } = route.request().postDataJSON();
    const json = (value: unknown) => route.fulfill({ json: value });
    const applied = (extra = {}) =>
      json({ state: "APPLIED", operation_id: input.operation_id, ...extra });
    const write = () => {
      expect(input.operation_id).toMatch(/^[0-9a-f-]{36}$/u);
      writes.push({ operation, input });
    };
    const listed = (items: Row[]) => {
      const answer = conversationPage(items);
      return {
        ...answer,
        items: answer.items.map((item, index) => ({
          ...item,
          waiting_since: items[index]!.waiting_since,
          tags: items[index]!.tags,
        })),
        counts: {
          all: rows.filter((row) => !row.closed).length,
          waiting: rows.filter((row) => !row.closed && row.waiting_since)
            .length,
          mine: 0,
        },
      };
    };
    switch (operation) {
      case "CHECK":
        return json({ allowed: true });
      case "WAITING_SUMMARY":
      case "AVAILABILITY_SHOW":
        return route.fallback();
      case "CONVERSATION_LIST":
        return json(
          listed(
            input.view === "waiting"
              ? rows.filter((row) => !row.closed && row.waiting_since).reverse()
              : rows.filter((row) => row.closed === Boolean(input.closed)),
          ),
        );
      case "LIST":
        return json({
          items: rows.filter((row) => row.number === input.ticket_number),
          next_cursor: null,
        });
      case "SAVED_REPLY_LIST":
        expect(input.team_id).toBe("2");
        return json({
          items: [
            {
              id: "61",
              version: "1",
              name: text.greeting,
              shortcut: "",
              body: text.reply,
              language: locale,
              team_ids: [],
              active: true,
            },
          ],
          next_cursor: null,
          can_manage: false,
        });
      case "TAG_LIST":
        return json({
          items: [{ id: "71", name: text.tag, used: 0, version: "1" }],
          next_cursor: null,
          can_manage: false,
        });
      case "CONVERSATION_START_OPTIONS": {
        const options: StartConversationOptions = {
          connections: [
            {
              id: connection,
              name: "Synthetic number",
              phone: "+966550100140",
              templates: true,
            },
          ],
          connection_id: connection,
          templates_state: "READY",
          templates: [
            {
              id: "synthetic-template",
              name: text.template,
              language: locale,
              body: text.body,
              variables: 2,
            },
          ],
          teams: [{ id: "2", name: "Synthetic support" }],
        };
        return json(options);
      }
      case "CONVERSATION_START": {
        write();
        rows.unshift({
          ...rows[0]!,
          id: "60",
          number: "1060",
          title: `${text.title} 4`,
          customer: input.customer_name,
          waiting_since: null,
          tags: [],
          updated_at: now,
        });
        say("60", text.preview, "Agent");
        return json({
          state: "APPLIED",
          ticket_id: "60",
          ticket_number: "1060",
          delivery_state: "QUEUED",
        });
      }
    }
    const extras = emptyConversationExtras(operation);
    if (extras) return json(extras);
    const row = rows.find(({ id }) => id === input.ticket_id);
    if (!row) return route.fallback();
    if (["PREVIEW", "REPLY", "UPDATE"].includes(operation))
      expect(input.expected_updated_at).toBe(row.updated_at);
    switch (operation) {
      case "SHOW": {
        const detail: InboxDetail = {
          ...row,
          can_update: true,
          can_reply: !row.closed,
          viewer_id: "12",
          teams: [{ id: "2", name: row.team }],
          owners,
          owner_team_id: "2",
          states: [
            { id: "2", name: "open", closed: false },
            { id: "4", name: "closed", closed: true },
          ],
          upload_constraints: {
            accepted: null,
            maximum_file_bytes: 1_024,
            maximum_files: 1,
            maximum_total_bytes: 1_024,
          },
        };
        return json(detail);
      }
      case "ARTICLES":
        return json({ items: articles.get(row.id) ?? [], next_cursor: null });
      case "PREVIEW":
        return json({
          draft_sha256: "b".repeat(64),
          ticket_updated_at: row.updated_at,
          channel: "whatsapp",
          text: input.body,
          recipient: row.customer,
          team: row.team,
          quoted: false,
          can_send: true,
          handover_required: false,
          routing_notice: "WHATSAPP",
        });
      case "REPLY":
        write();
        say(row.id, input.body, "Agent", input.internal);
        if (!input.internal) row.waiting_since = null;
        touch(row);
        return applied({ ticket_id: row.id });
      case "UPDATE":
        write();
        if (input.owner_id) {
          row.owner_id = input.owner_id;
          row.owner = owners.find(({ id }) => id === input.owner_id)!.name;
        }
        if (input.state_id) {
          row.closed = input.state_id === "4";
          row.state = row.closed ? "closed" : "open";
        }
        touch(row);
        return applied({ ticket_id: row.id });
      case "CONVERSATION_TAGS_SAVE":
        write();
        row.tags = input.tags;
        touch(row);
        return applied({
          ticket_id: row.id,
          tags: row.tags,
          updated_at: row.updated_at,
        });
    }
    return route.fallback();
  });
  return writes;
}

/** An agent's ordinary day in the Inbox, from the longest wait to a new conversation. */
export function registerInboxDayJourney(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "agent") return;
  const t = createTranslator(getMessages(locale));
  const text = texts[locale];

  test("an agent answers the longest wait, files it, closes it and starts a new conversation", async ({
    page,
  }) => {
    const phone = page.viewportSize()!.width === 390;
    const writes = await installDay(page, locale);
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true }).filter({ visible: true });
    const heading = (name: string) =>
      page.getByRole("heading", { level: 2, name, exact: true });
    const message = page.locator("#inbox-message");
    const thread = page.locator("[data-article-id]");
    const details = page
      .getByRole("complementary", { name: t("details.title"), exact: true })
      .or(page.getByRole("dialog", { name: t("details.title"), exact: true }));
    const last = () => writes.at(-1);
    // A phone shows one thing at a time: the details cover the conversation.
    const openDetails = async () => {
      if (!(await details.isVisible()))
        await button(t("conversationPieces.header.details")).click();
      await expect(details).toBeVisible();
    };
    const leaveDetails = async () => {
      if (!phone) return;
      await button(t("details.back")).click();
      await expect(details).toHaveCount(0);
    };

    await test.step("open the oldest waiting conversation", async () => {
      await open(page, "inbox");
      const list = page.getByRole("complementary", {
        name: t("inboxList.list"),
        exact: true,
      });
      await list
        .getByRole("group", { name: t("inboxList.view"), exact: true })
        .getByRole("button", { name: t("inboxList.view.waiting") })
        .click();
      await expect(page).toHaveURL(/[?&]filter=waiting(?:&|$)/u);
      const rows = list.locator("[data-conversation]");
      await expect(rows).toHaveCount(3);
      const oldest = rows.first();
      await expect(oldest).toContainText(
        t("inboxList.waiting", {
          time: shortDuration(95 * 60_000, locale),
        }),
      );
      await expect(oldest).toContainText(text.people[2]);
      await oldest.click();
      await expect(heading(text.people[2])).toBeVisible();
      await expect(page).toHaveURL(/[?&]ticket=1053(?:&|$)/u);
      await expect(thread).toContainText([text.question]);
    });

    await test.step("reply with a saved reply", async () => {
      await button(t("quickReplies.saved.open")).click();
      await page.getByRole("option").filter({ hasText: text.greeting }).click();
      // The names are filled in before anything is sent, and picking alone sends nothing.
      await expect(message).toHaveValue(text.sent);
      expect(writes).toEqual([]);
      await button(t("conversationPieces.composer.send")).click();
      await expect(thread.last()).toContainText(text.sent);
      await expect(message).toHaveValue("");
      expect(writes).toHaveLength(1);
      expect(last()).toMatchObject({
        operation: "REPLY",
        input: { ticket_id: "53", body: text.sent, internal: false },
      });
    });

    await test.step("add a tag", async () => {
      await openDetails();
      await details
        .getByRole("button", { name: t("details.editTags"), exact: true })
        .click();
      const tag = details.getByRole("checkbox", {
        name: text.tag,
        exact: true,
      });
      await tag.click();
      await expect(tag).toBeChecked();
      await expect.poll(() => writes.length).toBe(2);
      expect(last()).toMatchObject({
        operation: "CONVERSATION_TAGS_SAVE",
        input: { ticket_id: "53", tags: [text.tag] },
      });
      await tag.press("Escape");
      await expect(tag).toHaveCount(0);
      await expect(details.getByText(text.tag, { exact: true })).toBeVisible();
    });

    await test.step("assign it to a person", async () => {
      const owner = details.getByRole("combobox", {
        name: t("details.owner"),
        exact: true,
      });
      await owner.selectOption({ label: text.colleague });
      await expect.poll(() => writes.length).toBe(3);
      expect(last()).toMatchObject({
        operation: "UPDATE",
        input: { ticket_id: "53", owner_id: "13" },
      });
      await expect(owner).toBeEnabled();
      await expect(owner).toHaveValue("13");
      await leaveDetails();
      await expect(
        page.getByText(t("conversation.with", { name: text.colleague })),
      ).toBeVisible();
    });

    await test.step("leave a note", async () => {
      // A colleague's conversation opens in Note, so nothing reaches the customer by accident.
      await expect(
        button(t("conversationPieces.composer.addNote")),
      ).toBeVisible();
      await expect(message).toHaveAttribute("aria-label", t("inbox.note"));
      await message.fill(text.note);
      await button(t("conversationPieces.composer.addNote")).click();
      await expect(thread.last()).toContainText(text.note);
      expect(writes).toHaveLength(4);
      expect(last()).toMatchObject({
        operation: "REPLY",
        input: { ticket_id: "53", body: text.note, internal: true },
      });
    });

    await test.step("close it", async () => {
      await openDetails();
      await details
        .getByRole("button", { name: t("details.closeCase"), exact: true })
        .click();
      await expect(
        details.getByRole("button", { name: t("details.reopen"), exact: true }),
      ).toBeEnabled();
      await leaveDetails();
      await expect(
        page.getByText(t("conversation.caseClosed"), { exact: true }),
      ).toBeVisible();
      expect(writes).toHaveLength(5);
      expect(last()).toMatchObject({
        operation: "UPDATE",
        input: { ticket_id: "53", state_id: "4" },
      });
    });

    await test.step("start a new conversation from a template", async () => {
      if (phone) await button(t("conversationPieces.header.back")).click();
      await button(t("inboxList.new")).click();
      const dialog = page.getByRole("dialog", {
        name: t("newConversation.title"),
        exact: true,
      });
      const send = dialog.getByRole("button", {
        name: t("newConversation.send"),
        exact: true,
      });
      await dialog.locator("#new-conversation-to").fill("+966 55 010 0142");
      await dialog.locator("#new-conversation-name").fill(text.customer);
      // Nothing leaves without an approved message.
      await send.click();
      await expect(
        dialog.getByText(t("newConversation.error.template"), { exact: true }),
      ).toBeVisible();
      expect(writes).toHaveLength(5);
      await dialog
        .locator("#new-conversation-template")
        .selectOption("synthetic-template");
      for (const [index, value] of text.values.entries())
        await dialog
          .locator(`#new-conversation-value-${index + 1}`)
          .fill(value);
      await expect(
        dialog.getByRole("group", {
          name: t("newConversation.preview"),
          exact: true,
        }),
      ).toHaveText(text.preview);
      await send.click();
      await expect(dialog).toHaveCount(0);
      expect(writes).toHaveLength(6);
      expect(last()).toEqual({
        operation: "CONVERSATION_START",
        input: {
          operation_id: expect.any(String),
          connection_id: connection,
          to: "+966550100142",
          customer_name: text.customer,
          template_id: "synthetic-template",
          variables: [...text.values],
          team_id: "2",
        },
      });
      await expect(page).toHaveURL(/[?&]ticket=1060(?:&|$)/u);
      await expect(heading(text.customer)).toBeVisible();
      await expect(thread).toContainText([text.preview]);
    });

    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    expect(new Set(writes.map(({ input }) => input.operation_id)).size).toBe(6);
  });
}
