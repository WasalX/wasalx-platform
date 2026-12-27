import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { getMessages } from "../lib/i18n/messages/index.ts";

const now = "2026-12-25T09:00:00.000Z";
const alert = (id, state = {}) => ({
  id,
  category: "numbers",
  view: "connections",
  target: { connection: id },
  raised_at: "2026-12-25T08:00:00.000Z",
  read_at: null,
  resolved_at: null,
  text: {
    en: { title: `Number ${id}`, body: "Check it." },
    ar: { title: `الرقم ${id}`, body: "تحقق منه." },
  },
  ...state,
});
const page = (items, next_cursor = null) => ({
  items,
  next_cursor,
  unread: items.filter((item) => !item.read_at && !item.resolved_at).length,
});

let server, Panel, stored, Provider;
before(async () => {
  server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("..", import.meta.url)),
    logLevel: "error",
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
  });
  [Panel, stored, Provider] = await Promise.all(
    ["NotificationPanel.tsx", "use-stored-alerts.ts", "I18nProvider.tsx"].map(
      (file) => server.ssrLoadModule(`/app/${file}`),
    ),
  );
});
after(() => server?.close());

const render = (locale, value) =>
  renderToStaticMarkup(
    createElement(
      Provider.I18nProvider,
      { locale, messages: getMessages(locale), renderedAt: now },
      createElement(Panel.NotificationPanel, {
        items: [],
        onChoose() {},
        onClose() {},
        onOpen() {},
        stored: {
          page: value,
          busy: false,
          problem: false,
          open() {},
          readAll() {},
          loadOlder() {},
        },
      }),
    ),
  );

test("a refresh keeps older alerts that are already loaded, without repeats", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => alert(id));
  const ids = (value) => value.items.map((item) => item.id).join("");
  assert.equal(ids(stored.mergeAlerts(null, page([a, b], "b"))), "ab");
  const shown = page([a, b, c, d], "d");
  // The alert "d" was raised again, so it moved to the top.
  const moved = stored.mergeAlerts(shown, page([d, a, b], "b"));
  assert.equal(ids(moved), "dabc");
  assert.equal(moved.next_cursor, "d");
  // Too many new alerts to join the two lists: start again from the first page.
  const fresh = page([alert("x"), alert("y")], "y");
  assert.equal(stored.mergeAlerts(shown, fresh), fresh);
  const empty = page([]);
  assert.equal(stored.mergeAlerts(shown, empty), empty);
});

test("the list separates new alerts from read and solved ones in both languages", () => {
  const value = page(
    [
      alert("one"),
      alert("two", { read_at: now }),
      alert("three", { resolved_at: now }),
    ],
    "three",
  );
  for (const [locale, labels] of [
    ["en", ["New", "Earlier", "Solved", "Mark all as read", "Show older"]],
    ["ar", ["جديدة", "سابقة", "تم الحل", "تحديد الكل كمقروء", "عرض الأقدم"]],
  ]) {
    const html = render(locale, value);
    for (const label of labels) assert.ok(html.includes(label), label);
    const order = ["one", "two", "three"].map((id) =>
      html.indexOf(alert(id).text[locale].title),
    );
    assert.ok(order[0] > 0 && order[0] < html.indexOf(labels[1]));
    assert.ok(order[1] > html.indexOf(labels[1]) && order[2] > order[1]);
  }
});

test("without unread alerts there is nothing to mark, and an empty list says so", () => {
  assert.doesNotMatch(
    render("en", page([alert("one", { read_at: now })])),
    /Mark all as read/u,
  );
  const empty = render("en", page([]));
  assert.ok(empty.includes(getMessages("en")["home.needsNothing"]));
  assert.match(empty, /Choose alerts/u);
});
