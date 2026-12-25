import assert from "node:assert/strict";
import test from "node:test";
import {
  bubbleDelivery,
  firstUnread,
  groupMentionAppears,
  joinNotes,
  matchingCases,
  mentionAtCaret,
  mentionParts,
  mentionUsable,
  otherCaseNumber,
  recordingTime,
  threadItems,
} from "../app/conversation/group-logic.ts";
import type {
  GroupMessage,
  GroupNote,
  GroupParticipant,
  GroupTicket,
} from "../app/conversation/group-types.ts";

const message = (id: string, extra: Partial<GroupMessage> = {}) =>
  ({
    id,
    participant_name: "Maha",
    sender_phone: "12025550142",
    from_me: false,
    provider_timestamp: "2026-10-18T09:00:00.000Z",
    ...extra,
  }) as GroupMessage;
const person = (id: string, token: string): GroupParticipant => ({
  id,
  name: `Person ${id}`,
  phone: null,
  mention_token: token,
});
const ticket = (
  ticket_number: string,
  title: string,
  state_category: GroupTicket["state_category"] = "OPEN",
): GroupTicket => ({
  ticket_number,
  title,
  owner: null,
  team: "Support",
  state_category,
  links: [],
});
const day = (instant: string) => instant.slice(0, 10);

test("The thread names a sender once per run and starts again after a day, a new marker or another sender", () => {
  const items = threadItems(
    [
      message("6", { participant_name: "Sami", sender_phone: "2" }),
      message("5"),
      message("4"),
      message("3"),
      message("2", { provider_timestamp: "2026-10-17T09:00:00.000Z" }),
      message("1", { provider_timestamp: "2026-10-17T08:00:00.000Z" }),
    ],
    "5",
    day,
  );
  assert.deepEqual(
    items.map((item) => [
      item.message?.id,
      item.day,
      item.isNew,
      item.showAuthor,
    ]),
    [
      ["1", "2026-10-17", false, true],
      ["2", null, false, false],
      ["3", "2026-10-18", false, true],
      ["4", null, false, false],
      ["5", null, true, true],
      ["6", null, false, true],
    ],
  );
});

const note = (id: string, time: string, author = "Noura"): GroupNote => ({
  id,
  author,
  text: `Note ${id}`,
  created_at: `2026-10-18T${time}.000Z`,
});

test("Notes stand at their time without moving a message or the new marker", () => {
  const items = threadItems(
    [
      message("m3", { provider_timestamp: "2026-10-18T09:20:00.000Z" }),
      message("m2", { provider_timestamp: "2026-10-18T09:10:00.000Z" }),
      message("m1"),
    ],
    "m3",
    day,
    [
      note("n4", "09:30:00"),
      note("n3", "09:16:00", "Omar"),
      note("n2", "09:15:00"),
      note("n1", "09:10:00"),
      note("n0", "08:00:00"),
    ],
  );
  assert.deepEqual(
    items.map((item) => [item.message?.id ?? item.note?.id, item.showAuthor]),
    [
      ["n0", true],
      ["m1", true],
      ["m2", false],
      ["n1", true],
      ["n2", false],
      ["n3", true],
      ["m3", true],
      ["n4", true],
    ],
  );
  assert.deepEqual(
    items.filter((item) => item.isNew).map((item) => item.message?.id),
    ["m3"],
  );
  assert.equal(items.filter((item) => item.day).length, 1);
});

test("A note that two pages both hold is shown once, newest first", () => {
  assert.deepEqual(
    joinNotes(
      [note("3", "10:00:00"), note("2", "09:00:00")],
      [note("2", "09:00:00"), note("1", "08:00:00")],
    ).map((item) => item.id),
    ["3", "2", "1"],
  );
});

test("Two people with one name stay two runs, and a colleague is never merged with a customer", () => {
  const items = threadItems(
    [
      message("3", { from_me: true }),
      message("2", { sender_phone: "2" }),
      message("1"),
    ],
    null,
    day,
  );
  assert.deepEqual(
    items.map((item) => item.showAuthor),
    [true, true, true],
  );
});

test("The new marker counts customer messages only and stays away when the first one is not loaded", () => {
  const messages = [
    message("4"),
    message("3", { from_me: true }),
    message("2"),
    message("1"),
  ];
  assert.equal(firstUnread(messages, 0), null);
  assert.equal(firstUnread(messages, 2), "2");
  assert.equal(firstUnread(messages, 3), "1");
  assert.equal(firstUnread(messages, 4), null);
});

test("Only a terminal failure reads as failed; an unknown outcome never does", () => {
  assert.equal(bubbleDelivery(null), null);
  assert.equal(bubbleDelivery("READ"), "READ");
  assert.equal(bubbleDelivery("FAILED_TERMINAL"), "FAILED");
  assert.equal(bubbleDelivery("OUTCOME_UNKNOWN"), "UNKNOWN");
  for (const state of [
    "QUEUED",
    "CLAIMED",
    "SENDING",
    "FAILED_RETRYABLE",
    "BLOCKED",
  ] as const)
    assert.equal(bubbleDelivery(state), "QUEUED");
});

test("Mentions show known names and leave longer numbers and unknown people as written", () => {
  const maha = person("a", "12025550142");
  assert.deepEqual(
    mentionParts("Hi @12025550142, see @120255501420 and @999", [maha]),
    ["Hi ", maha, ", see @120255501420 and @999"],
  );
  assert.deepEqual(mentionParts("Plain", [maha]), ["Plain"]);
  assert.equal(groupMentionAppears("Hi @12025550142.", "12025550142"), true);
  assert.equal(groupMentionAppears("Hi @120255501420", "12025550142"), false);
  assert.equal(groupMentionAppears("Hi @x", ".*"), false);
});

test("Typing @ opens the picker only for a word that starts with it", () => {
  assert.deepEqual(mentionAtCaret("Hello @", 7), { start: 6, query: "" });
  assert.deepEqual(mentionAtCaret("Hello @مها", 10), {
    start: 6,
    query: "مها",
  });
  assert.deepEqual(mentionAtCaret("@ma rest", 3), { start: 0, query: "ma" });
  assert.equal(mentionAtCaret("mail@example", 12), null);
  assert.equal(mentionAtCaret("@maha hello", 11), null);
});

test("A person can be mentioned once, with a numeric token, inside the message limits", () => {
  const maha = person("a", "12025550142");
  assert.equal(mentionUsable(maha, [], 0), true);
  assert.equal(mentionUsable(person("b", "a1"), [], 0), false);
  assert.equal(mentionUsable({ ...maha, name: "Alias" }, [maha], 0), false);
  assert.equal(mentionUsable(maha, [], 4090), false);
  assert.equal(
    mentionUsable(
      maha,
      Array.from({ length: 20 }, (_, index) => person(`p${index}`, "1")),
      0,
    ),
    false,
  );
});

test("Cases are found by number or title in either digit set, open ones first", () => {
  const cases = [
    ticket("10361", "Late refund", "CLOSED"),
    ticket("10384", "Refund 98765"),
    ticket("10385", "Question"),
  ];
  const numbers = (query: string) =>
    matchingCases(cases, query).map((item) => item.ticket_number);
  assert.deepEqual(numbers(""), ["10384", "10385", "10361"]);
  assert.deepEqual(numbers("#1038"), ["10384", "10385"]);
  assert.deepEqual(numbers("REFUND"), ["10384", "10361"]);
  assert.deepEqual(numbers("٩٨٧٦٥"), ["10384"]);
  assert.equal(cases[0]!.ticket_number, "10361", "the source list is kept");
  assert.equal(otherCaseNumber(cases, "#٢٠٠٠١"), "20001");
  assert.equal(otherCaseNumber(cases, "10384"), null);
  for (const query of ["", "0123", "12a", "12345678901234567"])
    assert.equal(otherCaseNumber(cases, query), null);
});

test("The recording time counts minutes and seconds", () => {
  assert.equal(recordingTime(0, "en"), "0:00");
  assert.equal(recordingTime(9, "en"), "0:09");
  assert.equal(recordingTime(60, "en"), "1:00");
});
