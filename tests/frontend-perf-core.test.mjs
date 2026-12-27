import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import * as format from "../lib/i18n/format.ts";
import { languageTag } from "../lib/i18n/locales.ts";

const ROWS = 10_000;
const FIRST = Date.parse("2026-01-15T12:00:00.000Z");
const instants = Array.from({ length: ROWS }, (_, row) => FIRST + row * 61_000);
const locales = ["en", "ar"];

/** The Intl constructions made while `run` runs. */
function countBuilds(run) {
  const names = [
    "DateTimeFormat",
    "NumberFormat",
    "ListFormat",
    "RelativeTimeFormat",
  ];
  const originals = names.map((name) => Intl[name]);
  let builds = 0;
  names.forEach((name, index) => {
    Intl[name] = new Proxy(originals[index], {
      construct(target, args) {
        builds += 1;
        return Reflect.construct(target, args);
      },
    });
  });
  try {
    run();
  } finally {
    names.forEach((name, index) => (Intl[name] = originals[index]));
  }
  return builds;
}

const milliseconds = (run) => {
  const started = performance.now();
  run();
  return performance.now() - started;
};
const fastest = (run, times = 5) =>
  Math.min(...Array.from({ length: times }, () => milliseconds(run)));

test("10,000 formatted rows build a handful of formatters and equal uncached output in both languages", (t) => {
  format.setDisplayTimeZone("Asia/Riyadh");
  try {
    for (const locale of locales) {
      const tag = languageTag(locale);
      const date = {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Riyadh",
      };
      const plain = {
        date: (row) => new Intl.DateTimeFormat(tag, date).format(instants[row]),
        number: (row) => new Intl.NumberFormat(tag).format(row * 37),
        relative: (row) =>
          new Intl.RelativeTimeFormat(tag, { numeric: "auto" }).format(
            -(row % 50) - 1,
            "hour",
          ),
      };
      const shared = {
        date: (row) => format.formatDateTime(instants[row], locale),
        number: (row) => format.formatNumber(row * 37, locale),
        relative: (row) =>
          format.formatRelativeTime(
            FIRST - ((row % 50) + 1) * 3_600_000,
            locale,
            FIRST,
          ),
      };
      // formatRelativeTime moves on to days after 24 hours.
      const comparable = (kind, row) => kind !== "relative" || row % 50 < 23;
      for (const kind of Object.keys(plain)) {
        const all =
          (one, rows = ROWS) =>
          () => {
            for (let row = 0; row < rows; row++) one(row);
          };
        for (let row = 0; row < ROWS; row += 41)
          if (comparable(kind, row))
            assert.equal(shared[kind](row), plain[kind](row));
        const builds = countBuilds(all(shared[kind]));
        assert.ok(builds <= 1, `${locale} ${kind} built ${builds} formatters`);
        // Uncached rows are slow enough to sample: each costs the same.
        const uncached = milliseconds(all(plain[kind], ROWS / 20)) * 20;
        const cached = fastest(all(shared[kind]));
        t.diagnostic(
          `${locale} ${kind} x ${ROWS}: ${uncached.toFixed(1)} ms uncached (from ${ROWS / 20}), ${cached.toFixed(1)} ms cached (${(uncached / cached).toFixed(0)}x)`,
        );
        assert.ok(
          cached * 2 < uncached,
          `${locale} ${kind}: ${cached} ms cached, ${uncached} ms uncached`,
        );
      }
    }
  } finally {
    format.setDisplayTimeZone(undefined);
  }
});

test("cached formatters keep options, zones and languages apart", () => {
  const at = "2026-01-15T22:30:00.000Z";
  const options = [
    { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
    { hourCycle: "h23", minute: "2-digit", hour: "2-digit" },
    { dateStyle: "full" },
    { hour: "numeric", hour12: true },
    { hour: "numeric", hour12: false },
    { dateStyle: undefined, timeStyle: "short" },
  ];
  for (let pass = 0; pass < 2; pass++)
    for (const locale of locales)
      for (const timeZone of ["UTC", "Asia/Riyadh", "America/New_York"])
        for (const each of options)
          assert.equal(
            format.formatDateTime(at, locale, { ...each, timeZone }),
            new Intl.DateTimeFormat(languageTag(locale), {
              ...each,
              timeZone,
            }).format(new Date(at)),
          );
  for (const locale of locales)
    for (const each of [
      { maximumFractionDigits: 0 },
      { maximumFractionDigits: 2 },
      { style: "percent" },
      { style: "currency", currency: "SAR" },
      { style: "currency", currency: "USD" },
    ])
      assert.equal(
        format.formatNumber(1234.567, locale, each),
        new Intl.NumberFormat(languageTag(locale), each).format(1234.567),
      );
  assert.equal(format.wallClock(at, "Asia/Riyadh"), "2026-01-16T01:30");
  assert.equal(format.wallClock(at, "UTC"), "2026-01-15T22:30");
});

test("a changed options object, an unknown zone and an unknown display zone never reuse a formatter", () => {
  const at = "2026-01-15T12:00:00.000Z";
  const options = { hour: "2-digit", hourCycle: "h23", timeZone: "UTC" };
  assert.equal(format.formatDateTime(at, "en", options), "12");
  options.timeZone = "Asia/Riyadh";
  assert.equal(format.formatDateTime(at, "en", options), "15");
  // Text that spells out another option is still one invalid zone.
  for (const timeZone of [
    "Not/AZone",
    "UTC|hour:string:7:2-digit",
    "UTC|hourCycle:string:3:h23",
  ])
    for (let pass = 0; pass < 2; pass++)
      assert.throws(
        () => format.formatDateTime(at, "en", { timeZone }),
        RangeError,
      );
  assert.equal(format.wallClock(at, "Not/AZone"), "");
  format.setDisplayTimeZone("UTC");
  try {
    assert.notEqual(format.formatDateTime(at, "en"), "");
    format.setDisplayTimeZone(null);
    assert.equal(format.formatDateTime(at, "en"), "");
    format.setDisplayTimeZone("Asia/Tokyo");
    assert.match(format.formatDateTime(at, "en"), /9:00/u);
  } finally {
    format.setDisplayTimeZone(undefined);
  }
});

test("the formatter cache is bounded and a formatter that left it is built again", () => {
  const limit = format.FORMATTER_CACHE_LIMIT;
  assert.ok(limit >= 128 && limit <= 256);
  const codes = Array.from({ length: limit }, (_, index) =>
    [676, 26, 1]
      .map((size) => String.fromCharCode(65 + (Math.floor(index / size) % 26)))
      .join(""),
  );
  const first = () => format.formatCurrency(5, "SAR", "en");
  const expected = first();
  assert.equal(countBuilds(first), 0);
  for (const code of codes) format.formatCurrency(5, code, "en");
  assert.equal(countBuilds(first), 1, "the oldest formatter was dropped");
  assert.equal(first(), expected);
});

let server, list, provider;
before(async () => {
  server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("..", import.meta.url)),
    cacheDir: "node_modules/.vite-perf-core-test",
    logLevel: "error",
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
  });
  [list, provider] = await Promise.all(
    ["VirtualList.tsx", "I18nProvider.tsx"].map((file) =>
      server.ssrLoadModule(`/app/${file}`),
    ),
  );
});
after(() => server?.close());

const keys = Array.from({ length: ROWS }, (_, index) => `row-${index}`);
const varied = (index) => 40 + (index % 7) * 12;
const items = keys.map((id, index) => ({ id, index }));
const render = (props, dir = "ltr") =>
  renderToStaticMarkup(
    createElement(
      "div",
      { dir },
      createElement(list.VirtualList, {
        items,
        itemKey: (item) => item.id,
        renderItem: (item) => createElement("button", null, item.id),
        rowHeight: 50,
        label: dir === "rtl" ? "المحادثات" : "Conversations",
        ...props,
      }),
    ),
  );
const indexes = (html) =>
  [...html.matchAll(/data-row="(\d+)"/gu)].map(([, index]) => Number(index));

test("row positions match a plain sum while heights change", () => {
  const positions = new list.RowPositions(keys, varied);
  const heights = keys.map((_, index) => varied(index));
  const check = () => {
    let offset = 0;
    heights.forEach((height, index) => {
      if (index % 97 === 0 || index === ROWS - 1) {
        assert.equal(positions.offset(index), offset);
        assert.equal(positions.indexAt(offset), index);
        assert.equal(positions.indexAt(offset + height - 1), index);
      }
      offset += height;
    });
    assert.equal(positions.total, offset);
  };
  check();
  for (const [index, height] of [
    [0, 300],
    [4_999, 12],
    [ROWS - 1, 640],
    [0, 41],
  ]) {
    positions.resize(index, height);
    heights[index] = height;
  }
  check();
  assert.equal(positions.indexAt(-10), 0);
  assert.equal(positions.indexAt(Infinity), ROWS - 1);
  assert.equal(positions.indexOf("row-731"), 731);
  assert.equal(positions.indexOf("gone"), -1);
  const empty = new list.RowPositions([], varied);
  assert.deepEqual(empty.window(0, 600, 6), { start: 0, end: 0 });
});

test("the window over 10,000 rows covers the viewport, stays small and takes well under 5 ms", (t) => {
  const positions = new list.RowPositions(keys, varied);
  for (let top = 0; top < positions.total - 600; top += 9_973) {
    const { start, end } = positions.window(top, 600, 6);
    assert.ok(end - start <= 600 / 40 + 14, `${end - start} rows`);
    assert.ok(positions.offset(start) <= top);
    assert.ok(positions.offset(end) >= top + 600);
  }
  const windows = fastest(() => {
    for (let step = 0; step < 1_000; step++)
      positions.window(step * 600, 600, 6);
  });
  const build = fastest(() => new list.RowPositions(keys, varied));
  t.diagnostic(
    `one window: ${(windows / 1_000).toFixed(4)} ms; positions for ${ROWS} rows: ${build.toFixed(2)} ms`,
  );
  assert.ok(windows / 1_000 < 5);
});

test("a row can be scrolled to the start, centre, end or nearest edge, within the list", () => {
  const positions = new list.RowPositions(keys, () => 50);
  const to = (index, align, top = 0) =>
    positions.scrollTopFor(index, align, top, 600);
  assert.equal(to(5_000, "start"), 250_000);
  assert.equal(to(5_000, "center"), 249_725);
  assert.equal(to(5_000, "end"), 249_450);
  assert.equal(to(5_000, "nearest", 249_800), 249_800, "already visible");
  assert.equal(to(5_000, "nearest", 0), 249_450);
  assert.equal(to(5_000, "nearest", 300_000), 250_000);
  assert.equal(to(0, "end"), 0);
  assert.equal(to(ROWS - 1, "start"), ROWS * 50 - 600);
});

test("the focused row and its neighbours stay rendered outside the window, in order", () => {
  const near = { start: 100, end: 103 };
  assert.deepEqual(list.renderedRows(near, -1, ROWS), [100, 101, 102]);
  assert.deepEqual(list.renderedRows(near, 101, ROWS), [100, 101, 102]);
  assert.deepEqual(list.renderedRows(near, 0, ROWS), [0, 1, 100, 101, 102]);
  assert.deepEqual(
    list.renderedRows(near, 103, ROWS),
    [100, 101, 102, 103, 104],
  );
  assert.deepEqual(list.renderedRows(near, ROWS - 1, ROWS), [
    100,
    101,
    102,
    ROWS - 2,
    ROWS - 1,
  ]);
});

test("10,000 items render only the rows near the viewport, with their place in the set, in both directions", () => {
  for (const dir of ["ltr", "rtl"]) {
    const html = render({}, dir);
    const rows = indexes(html);
    assert.equal(rows[0], 0);
    assert.ok(rows.length >= 16 && rows.length <= 30, `${rows.length} rows`);
    assert.match(html, /block-size:500000px/u);
    assert.match(html, /aria-setsize="10000" aria-posinset="1"/u);
    // Only logical properties, so the same markup works in both directions.
    assert.doesNotMatch(html, /(?:left|right|translate)/u);
    assert.match(html, /role="region"[^>]*tabindex="0"/iu);
  }
  assert.match(render({ setSize: -1 }), /aria-setsize="-1"/u);
});

test("a timeline renders its end first", () => {
  const rows = indexes(render({ stickToEnd: true, rowHeight: varied50 }));
  assert.equal(rows.at(-1), ROWS - 1);
  assert.ok(rows.length <= 40, `${rows.length} rows`);
});
const varied50 = (item) => varied(item.index);

test("a short list renders every row in normal flow", () => {
  const html = render({ items: items.slice(0, 40) });
  assert.equal(indexes(html).length, 40);
  assert.doesNotMatch(html, /style=|aria-setsize/u);
  assert.ok(indexes(render({ items: items.slice(0, 41) })).length < 41);
  assert.deepEqual(indexes(render({ items: [] })), []);
});

test("the locale provider still renders its children and both contexts on the server", () => {
  const Reader = () => {
    const { locale, direction, timeZone } = provider.useI18n();
    return `${locale} ${direction} ${timeZone} ${provider.useRelativeClock()}`;
  };
  assert.equal(
    renderToStaticMarkup(
      createElement(
        provider.I18nProvider,
        { locale: "ar", messages: {}, renderedAt: FIRST },
        createElement(Reader),
      ),
    ),
    `ar rtl null ${FIRST}`,
  );
});
