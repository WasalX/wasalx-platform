import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  ComposerProps,
  MessageBubbleProps,
} from "../app/conversation/contracts.ts";
import {
  arrivedSince,
  composerKeyAction,
  DELIVERY_ICONS,
  deliveryLabelKey,
  EMOJI_GROUPS,
  nextGridIndex,
  nextMenuIndex,
  parseRecentEmoji,
  placePanel,
  splitLinks,
  splitNumbers,
  withRecentEmoji,
  type ComposerKey,
} from "../app/conversation/piece-logic.ts";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";

const enter: ComposerKey = {
  key: "Enter",
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 13,
};

test("Enter sends only with a mouse or trackpad and never while a word is being composed", () => {
  assert.equal(composerKeyAction(enter, true), "send");
  assert.equal(composerKeyAction(enter, false), "newline", "phones add a line");
  assert.equal(
    composerKeyAction({ ...enter, shiftKey: true }, true),
    "newline",
  );
  assert.equal(composerKeyAction({ ...enter, key: "a" }, true), "none");
  for (const finePointer of [true, false]) {
    for (const held of [{}, { ctrlKey: true }, { metaKey: true }]) {
      assert.equal(
        composerKeyAction(
          { ...enter, ...held, isComposing: true },
          finePointer,
        ),
        "none",
      );
      assert.equal(
        composerKeyAction({ ...enter, ...held, keyCode: 229 }, finePointer),
        "none",
        "Safari ends the composition first",
      );
    }
    assert.equal(
      composerKeyAction({ ...enter, ctrlKey: true }, finePointer),
      "shortcut",
    );
    assert.equal(
      composerKeyAction({ ...enter, metaKey: true }, finePointer),
      "shortcut",
    );
  }
});

test("every delivery state has an icon and its own name in both languages", () => {
  const states = Object.keys(DELIVERY_ICONS) as (keyof typeof DELIVERY_ICONS)[];
  assert.deepEqual([...states].sort(), [
    "DELIVERED",
    "FAILED",
    "QUEUED",
    "READ",
    "SENT",
    "UNKNOWN",
  ]);
  for (const messages of [englishMessages, arabicMessages] as Record<
    string,
    string
  >[]) {
    const names = states.map((state) => messages[deliveryLabelKey(state)]);
    assert.ok(names.every(Boolean));
    assert.equal(new Set(names).size, states.length);
  }
});

test("menu keys wrap around and other keys leave focus alone", () => {
  assert.equal(nextMenuIndex(0, "ArrowDown", 3), 1);
  assert.equal(nextMenuIndex(2, "ArrowDown", 3), 0);
  assert.equal(nextMenuIndex(0, "ArrowUp", 3), 2);
  assert.equal(nextMenuIndex(-1, "ArrowDown", 3), 0);
  assert.equal(nextMenuIndex(-1, "ArrowUp", 3), 2);
  assert.equal(nextMenuIndex(1, "Home", 3), 0);
  assert.equal(nextMenuIndex(1, "End", 3), 2);
  assert.equal(nextMenuIndex(1, "Enter", 3), null);
  assert.equal(nextMenuIndex(0, "ArrowDown", 0), null);
});

test("emoji keys keep the column across groups and follow the reading direction", () => {
  const groups = [3, 10, 8]; // rows of 8: 0-2 | 3-10, 11-12 | 13-20
  const move = (index: number, key: string, rtl = false) =>
    nextGridIndex(index, key, groups, 8, rtl);
  assert.equal(move(1, "ArrowDown"), 4);
  assert.equal(move(4, "ArrowUp"), 1);
  assert.equal(move(10, "ArrowDown"), 12, "a short row takes its last cell");
  assert.equal(move(12, "ArrowDown"), 14);
  assert.equal(move(0, "ArrowUp"), 0);
  assert.equal(move(20, "ArrowDown"), 20);
  assert.equal(move(2, "ArrowRight"), 3);
  assert.equal(move(2, "ArrowRight", true), 1);
  assert.equal(move(2, "ArrowLeft", true), 3);
  assert.equal(move(20, "ArrowRight"), 20);
  assert.equal(move(5, "End"), 20);
  assert.equal(move(5, "Tab"), null);
});

test("panels stay inside the window and follow the reading direction", () => {
  const panel = { width: 200, height: 100 };
  const view = { width: 1000, height: 600 };
  const anchor = { left: 500, right: 540, top: 100, bottom: 140 };
  assert.deepEqual(
    placePanel(anchor, panel, view, { alignEnd: false, rtl: false }),
    { left: 500, top: 146 },
  );
  assert.deepEqual(
    placePanel(anchor, panel, view, { alignEnd: true, rtl: false }),
    { left: 340, top: 146 },
  );
  assert.deepEqual(
    placePanel(anchor, panel, view, { alignEnd: false, rtl: true }),
    { left: 340, top: 146 },
  );
  assert.deepEqual(
    placePanel(anchor, panel, view, { alignEnd: true, rtl: true }),
    { left: 500, top: 146 },
  );
  assert.equal(
    placePanel({ ...anchor, top: 550, bottom: 590 }, panel, view, {
      alignEnd: false,
      rtl: false,
    }).top,
    444,
    "opens upwards at the bottom",
  );
  assert.equal(
    placePanel({ ...anchor, left: 980, right: 1000 }, panel, view, {
      alignEnd: false,
      rtl: false,
    }).left,
    792,
  );
});

test("only complete web addresses become links and sentence marks stay outside", () => {
  assert.deepEqual(splitLinks("See https://example.com/a?b=1, please."), [
    { text: "See " },
    { text: "https://example.com/a?b=1", href: "https://example.com/a?b=1" },
    { text: ", please." },
  ]);
  assert.deepEqual(
    splitLinks("(https://example.com)").map(({ href }) => href),
    [undefined, "https://example.com", undefined],
  );
  assert.equal(
    splitLinks("https://example.com/a_(b)")[0]!.href,
    "https://example.com/a_(b)",
  );
  for (const text of [
    "javascript:alert(1)",
    "data:text/html,x",
    "https://",
    "plain",
    "",
  ]) {
    assert.ok(
      splitLinks(text).every(({ href }) => href === undefined),
      text,
    );
    assert.equal(
      splitLinks(text)
        .map((part) => part.text)
        .join(""),
      text,
    );
  }
});

test("only a long number that stands alone is marked, and no text is lost", () => {
  assert.deepEqual(splitNumbers("Request 1234567890, please"), [
    "Request ",
    "1234567890",
    ", please",
  ]);
  for (const text of [
    "12345",
    "#10382",
    "+966500000001",
    "AB123456",
    "2026-12-25",
    "",
  ])
    assert.deepEqual(splitNumbers(text), [text]);
});

test("recent emoji come only from the known set, newest first", () => {
  assert.deepEqual(parseRecentEmoji(null), []);
  assert.deepEqual(parseRecentEmoji("not json"), []);
  assert.deepEqual(parseRecentEmoji('{"a":1}'), []);
  assert.deepEqual(parseRecentEmoji('["👍","<b>",7,"👍","🙏"]'), ["👍", "🙏"]);
  assert.deepEqual(withRecentEmoji(["👍", "🙏"], "🙏"), ["🙏", "👍"]);
  const all: string[] = EMOJI_GROUPS.flatMap(({ emoji }) => emoji);
  assert.equal(new Set(all).size, all.length, "no emoji stands twice");
  assert.equal(withRecentEmoji(all, "👍").length, 8);
});

let server: ViteDevServer;
let render: (piece: string, props: object, locale?: "en" | "ar") => string;

before(async () => {
  server = await createServer({
    appType: "custom",
    configFile: false,
    logLevel: "error",
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    oxc: { jsx: { runtime: "automatic" } },
  });
  const { I18nProvider } = await server.ssrLoadModule("/app/I18nProvider.tsx");
  const pieces: Record<string, React.ComponentType<object>> = {};
  for (const name of [
    "Composer",
    "ConversationHeader",
    "MessageBubble",
    "ThreadMarker",
  ])
    pieces[name] = (
      await server.ssrLoadModule(`/app/conversation/${name}.tsx`)
    )[name];
  render = (piece, props, locale = "en") =>
    renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        {
          locale,
          messages: locale === "ar" ? arabicMessages : englishMessages,
          renderedAt: 0,
        },
        React.createElement(pieces[piece]!, props),
      ),
    );
});
after(() => server?.close());

const bubble = (
  props: Partial<MessageBubbleProps> = {},
  locale?: "en" | "ar",
) =>
  render(
    "MessageBubble",
    { side: "team", time: "9:51 PM", children: "Hello", ...props },
    locale,
  );

test("a message names its sender, its delivery and its kind without relying on color", () => {
  assert.match(
    bubble({ author: "Amal", delivery: "READ" }),
    /<article aria-label="Amal, 9:51 PM"/u,
  );
  assert.match(
    bubble({ delivery: "UNKNOWN" }),
    /aria-label="Not confirmed"[^>]*role="img"/u,
  );
  assert.match(bubble({ delivery: "FAILED" }, "ar"), /aria-label="لم تُرسل"/u);
  assert.match(
    bubble({ side: "note", author: "Amal" }),
    /<bdi>Note · Amal<\/bdi>/u,
  );
  assert.match(bubble({ side: "bot" }), /<bdi>Bot<\/bdi>/u);
  assert.doesNotMatch(
    bubble({ author: "Amal", showAuthor: false }),
    /<bdi>Amal<\/bdi>/u,
  );
  assert.match(bubble(), /dir="auto">Hello/u);
});

test("message text is escaped and its links open apart from the workspace", () => {
  const html = bubble({ children: "<img src=x> https://example.com/a" });
  assert.match(html, /&lt;img src=x&gt;/u);
  assert.match(
    html,
    /<a dir="ltr" href="https:\/\/example\.com\/a" rel="noopener noreferrer nofollow" target="_blank">/u,
  );
});

test("the message menu button exists only with actions and starts closed", () => {
  const menu = [{ id: "copy", label: "Copy", onSelect: () => {} }];
  assert.doesNotMatch(bubble(), /aria-haspopup/u);
  assert.match(
    bubble({ menu }),
    /<button aria-expanded="false" aria-haspopup="menu" aria-label="Message actions"/u,
  );
  assert.doesNotMatch(bubble({ menu }), /role="menu"/u);
});

const composer = (props: Partial<ComposerProps> = {}, locale?: "en" | "ar") =>
  render(
    "Composer",
    {
      busy: false,
      canSend: true,
      disabled: false,
      id: "reply",
      label: "Reply to Huda",
      mode: "reply",
      onChange: () => {},
      onSubmit: () => {},
      placeholder: "Reply to Huda",
      value: "Hello",
      ...props,
    },
    locale,
  );
const sendButton = (html: string) =>
  html.match(
    /<button[^>]*aria-label="(?:Send|Sending|Add note)"[^>]*>/u,
  )?.[0] ?? "";

test("the composer says why sending is blocked and ties the reason to the field", () => {
  const html = composer({ blockedReason: "Choose a template", canSend: false });
  const reason = html.match(/id="([^"]+)" role="status"/u)?.[1];
  assert.ok(reason && html.includes("Choose a template"));
  assert.ok(
    html.match(/<textarea[^>]*>/u)![0].includes(`aria-describedby="${reason}"`),
  );
  assert.match(sendButton(html), /aria-disabled="true"/u);
  assert.doesNotMatch(sendButton(composer()), /aria-disabled/u);
});

test("a busy composer keeps the text and a disabled one takes no input", () => {
  const busy = composer({ busy: true });
  assert.match(busy, /<textarea[^>]*readOnly=""[^>]*>Hello/iu);
  assert.match(
    sendButton(busy),
    /aria-busy="true"[^>]*aria-disabled="true"[^>]*aria-label="Sending"/u,
  );
  assert.match(composer({ disabled: true }), /<textarea[^>]* disabled=""/u);
});

test("notes show who can read them, and reply stays closed when it is not allowed", () => {
  const html = composer({
    mode: "note",
    onModeChange: () => {},
    replyDisabled: true,
  });
  assert.match(html, /Only your team sees this/u);
  assert.match(
    html,
    /<button aria-pressed="false" disabled="" type="button">Reply/u,
  );
  assert.match(html, /<button aria-pressed="true" type="button">Note/u);
  assert.doesNotMatch(html, /Back to reply/u);
  assert.match(sendButton(html), /aria-label="Add note"/u);
  assert.doesNotMatch(
    composer(),
    /aria-pressed/u,
    "no choice where notes do not exist",
  );
});

test("recording replaces the field while the tools stay mounted", () => {
  const html = composer({
    replacement: React.createElement("p", null, "0:04"),
    voiceTool: React.createElement("i", { id: "recorder" }),
  });
  assert.match(html, /<p>0:04<\/p>/u);
  assert.match(html, /hidden=""[\s\S]*id="recorder"/u);
});

test("the remaining length appears near the limit in the reader's digits", () => {
  assert.doesNotMatch(composer({ maxLength: 4096 }), /Characters left/u);
  assert.match(composer({ maxLength: 12 }), /Characters left: 7/u);
  assert.match(composer({ maxLength: 12 }, "ar"), /الأحرف المتبقية: ٧/u);
});

test("the header offers back, details and the heading in both languages", () => {
  const props = {
    name: "Huda Nasser",
    onBack: () => {},
    onDetails: () => {},
    detailsOpen: true,
  };
  const html = render("ConversationHeader", props);
  assert.match(html, /aria-label="Back to inbox"/u);
  assert.match(html, /<h2 tabindex="-1"[^>]*><bdi>Huda Nasser<\/bdi><\/h2>/iu);
  assert.equal(html.match(/aria-expanded="true"/gu)?.length, 2);
  assert.match(
    render("ConversationHeader", props, "ar"),
    /aria-label="العودة إلى الوارد"/u,
  );
  assert.doesNotMatch(
    render("ConversationHeader", { name: "Huda", onBack: () => {} }),
    /aria-label="Details"/u,
  );
  assert.match(
    render("ThreadMarker", { kind: "new", children: "New" }),
    /data-kind="new"><span>New/u,
  );
});

test("only messages from the other side that came after the last known one are announced", () => {
  const thread = [
    { id: "1", theirs: true },
    { id: "2", theirs: false },
    { id: "3", theirs: true },
    { id: "4", theirs: true },
  ];
  assert.equal(arrivedSince(thread, "4"), 0);
  assert.equal(
    arrivedSince(thread, "1"),
    2,
    "the team's own reply is not news",
  );
  assert.equal(arrivedSince(thread, undefined), 0, "opening is silent");
  assert.equal(
    arrivedSince(thread, "gone"),
    0,
    "a jump to an old message is silent",
  );
});
