import assert from "node:assert/strict";
import test from "node:test";
import {
  messageBodyLimit,
  parseInboxDrafts,
  type InboxArticle,
  type InboxReplyPreview,
} from "../lib/inbox-contract.ts";
import { keepsSavedPassword } from "../lib/mailbox-contract.ts";
import {
  dayLabel,
  firstUnanswered,
  isThreadEvent,
  joinArticles,
  replyNotice,
  replyStep,
  shortDuration,
  threadEntries,
} from "../app/conversation/thread-model.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { createTranslator } from "../lib/i18n/translate.ts";

const article = (
  id: string,
  sender: string,
  created_at: string,
  extra: Partial<InboxArticle> = {},
): InboxArticle => ({
  id,
  sender,
  created_at,
  body: `Synthetic message ${id}`,
  body_complete: true,
  body_sha256: "0".repeat(64),
  total_characters: 20,
  internal: false,
  author: `Synthetic ${sender}`,
  attachments: [],
  ...extra,
});
const preview = (
  extra: Partial<InboxReplyPreview> = {},
): InboxReplyPreview => ({
  draft_sha256: "0".repeat(64),
  ticket_updated_at: "2026-12-01T09:00:00Z",
  channel: "whatsapp",
  text: "Synthetic reply",
  recipient: "Synthetic customer",
  team: "Support",
  quoted: false,
  can_send: true,
  handover_required: false,
  routing_notice: "WHATSAPP",
  ...extra,
});
const detail = { team: "Support", channel: "whatsapp" } as const;

test("a reply leaves with one press only when the server says so and nothing changed", () => {
  assert.equal(replyNotice(preview(), detail), null);
  assert.equal(replyStep(preview(), detail, "a", null), "send");
});

test("no number of presses sends a reply the server refuses", () => {
  for (const extra of [
    {},
    { handover_required: true },
    { routing_notice: "HANDOVER_REQUIRED" as const },
    { team: "Accounts" },
  ])
    for (const confirmed of [null, "a", "b"])
      assert.equal(
        replyStep(
          preview({ ...extra, can_send: false }),
          detail,
          "a",
          confirmed,
        ),
        "stop",
      );
  // A missing or malformed answer is a refusal too.
  for (const can_send of [undefined, null, "true", 1])
    assert.equal(
      replyStep(preview({ can_send: can_send as never }), detail, "a", "a"),
      "stop",
    );
  assert.equal(replyNotice(preview({ can_send: false }), detail), "blocked");
});

test("a handover or another route needs a second press on the same reply", () => {
  for (const [extra, notice] of [
    [{ handover_required: true }, "handover"],
    [{ routing_notice: "HANDOVER_REQUIRED" as const }, "handover"],
    [{ team: "Accounts" }, "routing"],
    [{ channel: "email" as const }, "routing"],
    [{ routing_notice: "UNAVAILABLE" as const }, "routing"],
  ] as const) {
    assert.equal(replyNotice(preview(extra), detail), notice);
    assert.equal(replyStep(preview(extra), detail, "a", null), "confirm");
    assert.equal(replyStep(preview(extra), detail, "changed", "a"), "confirm");
    assert.equal(replyStep(preview(extra), detail, "a", "a"), "send");
  }
});

test("the thread groups one author, and splits at days, events and the New line", () => {
  const articles = [
    article("1", "Customer", "2026-12-01T09:00:00Z"),
    article("2", "Customer", "2026-12-01T09:01:00Z"),
    article("3", "System", "2026-12-01T09:02:00Z", { internal: true }),
    article("4", "Customer", "2026-12-01T09:03:00Z"),
    article("5", "Agent", "2026-12-01T09:04:00Z"),
    article("6", "Agent", "2026-12-01T09:05:00Z", { internal: true }),
    article("7", "Customer", "2026-12-03T09:00:00Z"),
    article("8", "Customer", "2026-12-03T09:01:00Z"),
  ];
  assert.deepEqual(
    threadEntries(articles, "8", "en").map((entry) =>
      entry.type === "message"
        ? `${entry.key}${entry.starts ? " starts" : ""}`
        : entry.type,
    ),
    [
      "day",
      "1 starts",
      "2",
      "event",
      "4 starts",
      "5 starts",
      "6 starts",
      "day",
      "7 starts",
      "new",
      "8 starts",
    ],
  );
});

test("a system line is an event only while nothing of it would be lost", () => {
  const event = article("1", "System", "2026-12-01T09:00:00Z", {
    internal: true,
  });
  assert.equal(isThreadEvent(event), true);
  assert.equal(isThreadEvent({ ...event, internal: false }), false);
  assert.equal(isThreadEvent({ ...event, body_complete: false }), false);
  assert.equal(isThreadEvent({ ...event, body: "x".repeat(161) }), false);
  assert.equal(
    isThreadEvent({
      ...event,
      attachments: [{ id: "1", filename: "a", size: 1 }],
    }),
    false,
  );
  assert.equal(isThreadEvent({ ...event, sender: "Agent" }), false);
});

test("the New line stands before the first unanswered customer message", () => {
  const articles = [
    article("1", "Customer", "2026-12-01T09:00:00Z"),
    article("2", "Agent", "2026-12-01T09:01:00Z"),
    article("3", "Customer", "2026-12-01T09:02:00Z"),
  ];
  assert.equal(firstUnanswered(articles, "2026-12-01T09:02:00Z"), "3");
  assert.equal(firstUnanswered(articles, null), null);
  assert.equal(
    firstUnanswered(articles.slice(2), "2026-12-01T09:02:00Z"),
    null,
  );
});

test("a refresh keeps loaded earlier messages only when no gap can hide", () => {
  const at = "2026-12-01T09:00:00Z";
  const list = (...ids: string[]) =>
    ids.map((id) => article(id, "Customer", at));
  const ids = (result: { items: InboxArticle[] }) =>
    result.items.map((item) => item.id);
  const joined = joinArticles(list("4", "3", "2", "1"), list("5", "4", "3"));
  assert.deepEqual(
    [ids(joined), joined.kept],
    [["5", "4", "3", "2", "1"], true],
  );
  const apart = joinArticles(list("2", "1"), list("9", "8"));
  assert.deepEqual([ids(apart), apart.kept], [["9", "8"], false]);
});

test("day names and short durations read naturally in both languages", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  for (const [locale, today, yesterday] of [
    ["en", "Today", "Yesterday"],
    ["ar", "اليوم", "أمس"],
  ] as const) {
    const t = createTranslator(getMessages(locale));
    assert.equal(dayLabel("2026-12-10T11:00:00Z", now, locale, t), today);
    assert.equal(dayLabel("2026-12-09T11:00:00Z", now, locale, t), yesterday);
    assert.doesNotMatch(
      dayLabel("2026-12-07T11:00:00Z", now, locale, t),
      /2026/u,
    );
  }
  assert.equal(shortDuration(20_000, "en"), "1 min");
  assert.equal(shortDuration(119 * 60_000, "en"), "1 hr");
  assert.equal(shortDuration(49 * 3_600_000, "en"), "2 days");
});

test("only WhatsApp replies keep the WhatsApp text limit", () => {
  assert.equal(messageBodyLimit("whatsapp", false), 4_096);
  assert.equal(messageBodyLimit("other", false), 4_096);
  assert.equal(messageBodyLimit("email", false), 20_000);
  for (const channel of ["whatsapp", "email", "other"] as const)
    assert.equal(messageBodyLimit(channel, true), 20_000);
  // A long draft is restored after a reload, together with the others.
  const drafts = { "1:note": "a".repeat(20_000), "2:reply": "Synthetic" };
  assert.deepEqual(parseInboxDrafts(JSON.stringify(drafts)), drafts);
  assert.throws(() =>
    parseInboxDrafts(JSON.stringify({ "1:note": "a".repeat(20_001) })),
  );
});

test("a saved mailbox password stays with the same user on the same server", () => {
  const saved = { host: "mail.example.invalid", user: "Support" };
  assert.ok(keepsSavedPassword(saved, saved));
  assert.ok(
    keepsSavedPassword(saved, {
      host: " MAIL.example.invalid ",
      user: "Support ",
    }),
  );
  assert.ok(!keepsSavedPassword(saved, { ...saved, host: "other.invalid" }));
  assert.ok(!keepsSavedPassword(saved, { ...saved, user: "support" }));
  assert.ok(!keepsSavedPassword(undefined, saved));
});
