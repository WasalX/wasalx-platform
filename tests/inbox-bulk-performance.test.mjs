import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { createBlobCache } from "../app/conversation/blob-cache.ts";
import { threadEntries } from "../app/conversation/thread-model.ts";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";

const ROWS = 10_000;
/** The most rows that may be in the page, whatever the length of the list. */
const IN_PAGE = 60;
const start = Date.parse("2026-01-01T00:00:00.000Z");
const at = (index) => new Date(start + index * 60_000).toISOString();
const keysOf = (count, from = 0) =>
  Array.from({ length: count }, (_, index) => `row:${from + index}`);
const drawnRows = (slots) => slots.filter(({ space }) => space === null);
const heightOf = (layout, slots) =>
  slots.reduce(
    (sum, { index, space }) =>
      sum + (space ?? layout.top(index + 1) - layout.top(index)),
    0,
  );
const median = (values) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const timed = (work) => {
  const from = performance.now();
  work();
  return performance.now() - from;
};

let server;
let load;
let VIRTUAL_THRESHOLD, RowLayout, firstRange, moveRange, rowSlots, rowsInView;
before(async () => {
  server = await createServer({
    appType: "custom",
    configFile: false,
    logLevel: "error",
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    oxc: { jsx: { runtime: "automatic" } },
  });
  load = (path) => server.ssrLoadModule(path);
  ({ VIRTUAL_THRESHOLD } = await load("/app/VirtualList.tsx"));
  ({ RowLayout, firstRange, moveRange, rowSlots, rowsInView } = await load(
    "/app/conversation/virtual-window.ts",
  ));
});
after(() => server?.close());

test("the window over 10,000 rows of different heights is found in under 2 ms", (t) => {
  const keys = keysOf(ROWS);
  const layout = new RowLayout();
  layout.use(keys, (index) => 40 + (index % 7) * 20);
  const total = layout.top(ROWS);
  const times = [];
  for (let step = 0; step < 200; step++) {
    const top = (total / 200) * step;
    let range;
    let slots;
    times.push(
      timed(() => {
        // A measured row near the start makes every later position count again: the slowest case.
        layout.measure("row:0", 40 + (step % 2) * 30);
        range = { keys, ...rowsInView(layout, top, 900), held: [] };
        slots = rowSlots(layout, range);
      }),
    );
    assert.ok(layout.top(range.start) <= top, "nothing is missing above");
    assert.ok(
      layout.top(range.end) >= Math.min(layout.top(ROWS), top + 900),
      "nothing is missing below",
    );
    assert.ok(drawnRows(slots).length <= IN_PAGE);
    assert.ok(
      Math.abs(heightOf(layout, slots) - layout.top(ROWS)) < 0.01,
      "the scrollbar keeps the length of the whole list",
    );
  }
  t.diagnostic(
    `window over ${ROWS} rows: median ${median(times).toFixed(3)} ms`,
  );
  assert.ok(median(times) < 2, `median ${median(times)} ms`);
});

test("short lists are drawn whole", () => {
  for (const opensAt of ["start", "end"]) {
    const keys = keysOf(VIRTUAL_THRESHOLD);
    const layout = new RowLayout();
    layout.use(keys, () => 50);
    const slots = rowSlots(layout, firstRange(keys, opensAt));
    assert.deepEqual(
      slots.map(({ key }) => key),
      keys,
    );
  }
});

test("rows that hold the focus stay in the page, in their place", () => {
  const keys = keysOf(ROWS);
  const layout = new RowLayout();
  layout.use(keys, () => 50);
  const slots = rowSlots(
    layout,
    { keys, start: 5_000, end: 5_030, held: ["row:3"] },
    ["row:9999", "gone"],
  );
  assert.deepEqual(
    slots.map(({ index, space }) => space ?? `#${index}`),
    [
      150,
      "#3",
      4_996 * 50,
      ...Array.from({ length: 30 }, (_, index) => `#${5_000 + index}`),
      4_969 * 50,
      "#9999",
    ],
  );
  assert.equal(new Set(slots.map(({ key }) => key)).size, slots.length);
});

test("the same rows stay when the list changes around them", () => {
  const layout = new RowLayout();
  const move = (range, keys, opensAt) => {
    layout.use(keys, () => 50);
    return moveRange(range, layout, opensAt);
  };
  const keys = keysOf(100, 100);
  const range = { keys, start: 10, end: 40, held: [] };

  // Earlier messages came in above.
  const longer = [...keysOf(50, 50), ...keys];
  assert.deepEqual(move(range, longer, "end"), {
    keys: longer,
    start: 60,
    end: 90,
    held: [],
  });
  // One of the visible conversations got a message and went to the top: the others hold the place.
  const sorted = ["row:115", ...keys.filter((key) => key !== "row:115")];
  const moved = move(range, sorted, "start");
  assert.deepEqual([moved.start, moved.end], [10, 40]);
  // At the end, new messages are drawn at once.
  const atEnd = { keys, start: 70, end: 100, held: [] };
  const grown = move(atEnd, [...keys, "new"], "end");
  assert.equal(grown.end, 101);
  // A list that grows past the limit keeps what was in the page.
  const plain = keysOf(VIRTUAL_THRESHOLD, 50);
  const crossed = move(
    firstRange(plain, "end"),
    [...keysOf(50), ...plain],
    "end",
  );
  assert.deepEqual([crossed.start, crossed.end], [50, 90]);
  // Other rows altogether start over.
  assert.equal(move(range, keysOf(100, 900), "start").start, 0);
});

test("a photo that returns to the screen is not loaded again, within a limit", async () => {
  const keep = createBlobCache(10);
  let loads = 0;
  const load = async () => {
    loads++;
    return new Blob(["12345"]);
  };
  await keep("a", load);
  await keep("b", load);
  await keep("a", load);
  assert.equal(loads, 2);
  await keep("c", load);
  await keep("a", load);
  assert.equal(loads, 3, "the photo used last stays");
  await keep("b", load);
  assert.equal(loads, 4, "the oldest one went");
  await assert.rejects(keep("d", () => Promise.reject(new Error("offline"))));
  await keep("d", load);
  assert.equal(loads, 5, "a failed load is tried again");
});

test("group chats, search and panels load only when they are opened", async () => {
  const lazily = {
    "app/InboxWorkspace.tsx": ["./GroupInbox", "./conversation/SearchPage"],
    "app/GroupInbox.tsx": ["./conversation/GroupCaseDialog"],
    "app/Inbox.tsx": ["./conversation/TemplateReply"],
    "app/conversation/EmojiPicker.tsx": ["./EmojiGrid"],
    "app/conversation/SavedReplyPicker.tsx": ["./SavedReplyPanel"],
  };
  for (const [file, modules] of Object.entries(lazily)) {
    const source = await readFile(
      new URL(`../${file}`, import.meta.url),
      "utf8",
    );
    for (const name of modules) {
      assert.ok(source.includes(`import("${name}")`), `${file}: ${name}`);
      assert.ok(!source.includes(`from "${name}"`), `${file} pulls ${name} in`);
    }
  }
});

async function render(component, props, locale) {
  const { I18nProvider } = await load("/app/I18nProvider.tsx");
  let html = "";
  const time = timed(() => {
    html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        {
          locale,
          messages: locale === "ar" ? arabicMessages : englishMessages,
          renderedAt: start,
        },
        React.createElement(component, props),
      ),
    );
  });
  return { html, rows: html.match(/<li\b/gu)?.length ?? 0, time };
}
const nothing = () => undefined;
const articles = (count) =>
  Array.from({ length: count }, (_, index) => ({
    id: String(count - index),
    body: `Synthetic message ${count - index}`,
    body_complete: true,
    body_sha256: "a".repeat(64),
    total_characters: 20,
    internal: false,
    author: index % 3 ? null : "Synthetic agent",
    sender: index % 3 ? "Customer" : "Agent",
    created_at: at(count - index),
    attachments: [],
  }));
const thread = (count) => ({
  articles: articles(count),
  canLoadOlder: false,
  detail: { id: "1", number: "1001", channel: "whatsapp", owners: [] },
  loadingOlder: false,
  loadAttachment: nothing,
  now: start,
  onDownload: nothing,
  onOlder: nothing,
  onOpenCase: nothing,
  pending: null,
  readFull: nothing,
  scope: "test",
});
const groupThread = (count) => ({
  groupId: "g",
  messages: Array.from({ length: count }, (_, index) => ({
    id: `m${count - index}`,
    participant_name: `Synthetic person ${index % 4}`,
    message_text: `Synthetic message ${count - index}`,
    provider_timestamp: at(count - index),
    from_me: false,
  })),
  notes: [],
  tickets: [],
  people: [],
  newFrom: null,
  highlighted: "m17",
  follow: { current: true },
  latestRef: null,
  headers: {},
});
const conversations = (count) => ({
  items: Array.from({ length: count }, (_, index) => ({
    kind: "private",
    id: String(index),
    ticket_number: String(index),
    title: "Synthetic case",
    name: `Synthetic customer ${index}`,
    preview: "Synthetic question",
    last_sender: "customer",
    last_at: at(index),
    waiting_since: null,
    unread: 0,
    closed: false,
    tags: ["VIP"],
  })),
  now: start,
  onOpen: nothing,
  selected: { group: null, ticket: null },
});

for (const [name, path, props, part] of [
  ["conversation list", "ConversationList", conversations, "ConversationRows"],
  ["case thread", "Thread", thread, "Thread"],
  ["group thread", "GroupThread", groupThread, "GroupThread"],
])
  for (const locale of ["en", "ar"])
    test(`the ${name} keeps 10,000 rows to at most ${IN_PAGE} in the page (${locale})`, async (t) => {
      const component = (await load(`/app/conversation/${path}.tsx`))[part];
      const short = await render(component, props(20), locale);
      assert.ok(short.rows >= 20);
      assert.doesNotMatch(
        short.html,
        /data-windowed|aria-setsize|aria-hidden="true" style/u,
      );

      const long = await render(component, props(ROWS), locale);
      t.diagnostic(`${long.rows} rows in ${long.time.toFixed(1)} ms`);
      assert.ok(long.rows > 20 && long.rows <= IN_PAGE, `${long.rows} rows`);
      assert.match(long.html, /data-windowed="true"/u);
      const size = Number(/aria-setsize="(\d+)"/u.exec(long.html)?.[1]);
      assert.ok(size >= ROWS, "screen readers hear the whole length");
      if (name === "group thread")
        assert.match(
          long.html,
          /id="wx-group-message-m17"/u,
          "a linked message is always there",
        );
      if (name !== "conversation list")
        assert.match(
          long.html,
          new RegExp(`Synthetic message ${ROWS}<`, "u"),
          "it opens at the newest message",
        );
    });

test("day lines and author runs over 10,000 messages stay right", () => {
  const entries = threadEntries(articles(ROWS).reverse(), "5000", "en");
  assert.equal(entries.filter(({ type }) => type === "message").length, ROWS);
  assert.equal(entries.filter(({ type }) => type === "new").length, 1);
  const days = entries.filter(({ type }) => type === "day").length;
  assert.ok(days >= 7 && days <= 8, `${days} days`);
  assert.equal(new Set(entries.map(({ key }) => key)).size, entries.length);
});
