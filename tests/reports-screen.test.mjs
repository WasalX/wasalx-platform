import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as contract from "../lib/reports-contract.ts";
import * as model from "../app/reports-model.ts";
import * as format from "../lib/i18n/format.ts";
import { textDirection } from "../lib/i18n/locales.ts";
import { arabicReportsMessages } from "../lib/i18n/messages/ar/reports.ts";
import { englishReportsMessages } from "../lib/i18n/messages/en/reports.ts";
import { translateMessage } from "../lib/i18n/translate.ts";

const dictionaries = { en: englishReportsMessages, ar: arabicReportsMessages };
const preset = (period) => ({ period, from: "", to: "", team: "" });

const report = {
  timezone: "Asia/Riyadh",
  totals: {
    conversations: 12,
    answered: 9,
    closed: 4,
    first_reply_median_seconds: 260,
    close_median_seconds: null,
    rating_average: null,
    rating_count: 0,
  },
  by_day: [
    { date: "2026-12-23", received: 5, answered: 4, closed: 1 },
    { date: "2026-12-24", received: 7, answered: 5, closed: 3 },
  ],
  by_team: [
    {
      id: "1",
      name: '=HYPERLINK("x")',
      conversations: 12,
      first_reply_median_seconds: null,
      closed: 4,
    },
  ],
  by_agent: [
    { id: "9", name: "سارة", replies: 9, closed: 4, rating_average: null },
  ],
};

/** Runs the real component source with only its styles and locale context replaced. */
async function load(name, provided) {
  const source = await readFile(
    new URL(`../app/${name}.tsx`, import.meta.url),
    "utf8",
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const modules = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "../lib/i18n/format": format,
    "../lib/reports-contract": contract,
    "./reports-model": model,
    "./Reports.module.css": new Proxy({}, { get: (_, key) => String(key) }),
    ...provided,
  };
  const exports = {};
  new Function("require", "exports", outputText)((path) => {
    assert.ok(path in modules, `unexpected import ${path}`);
    return modules[path];
  }, exports);
  return exports;
}

async function render(locale, value) {
  const h = React.createElement;
  const context = {
    "./I18nProvider": {
      useI18n: () => ({
        locale,
        direction: textDirection(locale),
        t: (key, values) => translateMessage(dictionaries[locale], key, values),
      }),
    },
  };
  const { ReportBody } = await load("ReportBody", {
    ...context,
    "./ReportChart": await load("ReportChart", context),
    "./design-system/kit": {
      Card: ({ children }) => h("section", null, children),
      SectionHead: ({ action, title }) => h("div", null, title, action),
    },
    "./design-system/primitives": {
      Button: ({ children }) => h("button", null, children),
    },
  });
  return renderToStaticMarkup(h(ReportBody, { report: value }));
}

test("a period ends on the workspace's day, across midnight and clock changes", () => {
  const evening = Date.parse("2026-12-24T21:30:00Z");
  assert.equal(model.todayIn("Asia/Riyadh", evening), "2026-12-25");
  assert.equal(model.todayIn("UTC", evening), "2026-12-24");
  assert.equal(model.todayIn("America/New_York", evening), "2026-12-24");
  assert.equal(model.todayIn("Not/AZone", evening), "2026-12-24");
  assert.deepEqual(model.reportRange(preset("7"), "2026-12-25"), {
    from: "2026-12-19",
    to: "2026-12-25",
  });
  for (const days of [7, 30, 90]) {
    const range = model.reportRange(preset(String(days)), "2026-04-02");
    assert.equal(model.countDays(range.from, range.to), days);
  }
});

test("a custom period is checked before it is sent", () => {
  const custom = (from, to) =>
    model.reportRange({ ...preset("custom"), from, to }, "2026-12-25");
  assert.deepEqual(custom("2026-09-25", "2026-12-25"), {
    from: "2026-09-25",
    to: "2026-12-25",
  });
  assert.deepEqual(custom("2026-09-24", "2026-12-25"), { problem: "long" });
  assert.deepEqual(custom("2026-12-25", "2026-12-24"), { problem: "order" });
  assert.deepEqual(custom("2026-12-25", "2026-12-26"), { problem: "future" });
  assert.deepEqual(custom("", "2026-12-25"), { problem: "missing" });
  assert.deepEqual(custom("2026-02-30", "2026-12-25"), { problem: "missing" });
});

test("the choices survive a link and unknown values fall back", () => {
  const filter = {
    period: "custom",
    from: "2026-12-01",
    to: "2026-12-05",
    team: "3",
  };
  const query = new URLSearchParams(model.reportUrlParams(filter)).toString();
  assert.deepEqual(model.readReportFilter(`?${query}`), filter);
  assert.deepEqual(
    model.readReportFilter("?period=9&from=2026-12-01&team=<x>"),
    preset("7"),
  );
  assert.deepEqual(
    model.reportInput({ from: "2026-12-01", to: "2026-12-05" }, ""),
    { from: "2026-12-01", to: "2026-12-05" },
  );
});

test("the file opens as text in a spreadsheet and never as a formula", () => {
  for (const text of [
    "=1+1",
    "+1",
    "-1",
    "@SUM(A1)",
    " =1",
    "\t=1",
    "\r=1",
    "\n=1",
  ])
    assert.equal(model.csvCell(text), `"'${text}"`);
  assert.equal(model.csvCell('a "b", c'), '"a ""b"", c"');
  assert.equal(model.csvCell(null), "");
  assert.equal(model.csvCell(0), "0");
  const labels = new Proxy({}, { get: (_, key) => String(key) });
  const csv = model.reportCsv(
    report,
    { from: "2026-12-23", to: "2026-12-24" },
    labels,
  );
  assert.ok(csv.startsWith('\uFEFF"totals"\r\n'));
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")",12,,4\r\n`));
  assert.ok(csv.includes('"2026-12-24",7,5,3\r\n'));
  assert.ok(csv.includes('"سارة",9,4,\r\n'));
  assert.ok(csv.includes('"firstReply",260\r\n"closeTime",\r\n'));
});

test("times are short and the chart axis uses whole numbers", () => {
  assert.equal(model.formatShortDuration(260, "en"), "4 min");
  assert.equal(model.formatShortDuration(3599, "en"), "1 hr");
  assert.equal(model.formatShortDuration(17_400, "en"), "4 hr 50 min");
  assert.equal(model.formatShortDuration(45, "en"), "45 sec");
  assert.match(model.formatShortDuration(260, "ar"), /٤/u);
  assert.deepEqual(model.axisTicks(0), [0, 1]);
  assert.deepEqual(model.axisTicks(3), [0, 1, 2, 3]);
  assert.deepEqual(model.axisTicks(48), [0, 20, 40, 60]);
  for (const maximum of [1, 7, 13, 99, 101, 2500]) {
    const ticks = model.axisTicks(maximum);
    assert.ok(ticks.every(Number.isInteger));
    assert.ok(ticks.at(-1) >= maximum && ticks.length <= 5);
  }
});

for (const locale of ["en", "ar"])
  test(`missing medians and ratings are a dash that is read as "no data" (${locale})`, async () => {
    const text = dictionaries[locale];
    const html = await render(locale, report);
    const dash = `<span aria-hidden="true">–</span><span class="sr-only">${text["reports.noValue"]}</span>`;
    // Close time and rating in the totals, first reply of the team, rating of the person.
    assert.equal(html.split(dash).length - 1, 4);
    assert.ok(html.includes("=HYPERLINK(&quot;x&quot;)"));
    assert.match(html, /role="slider"/u);
    assert.ok(html.includes(`<title>${text["reports.chart.title"]}</title>`));
    assert.ok(html.includes(text["reports.showTable"]));
    assert.ok(html.includes(format.formatNumber(12, locale)));
    // Time runs from right to left in Arabic.
    assert.equal(html.includes("matrix(-1 0 0 1 100 0)"), locale === "ar");
    assert.doesNotMatch(html, /NaN|undefined|Infinity/u);
  });

const targets = (all, met) => ({
  ...report.totals,
  first_replies_with_target: all,
  first_replies_within_target: met,
});

test("the share within the target is absent without a target and never rounds up", () => {
  assert.equal(contract.withinTarget(report.totals), null);
  assert.equal(contract.withinTarget(targets(0, 0)), null);
  assert.equal(contract.withinTarget(targets(1000, 999)), 99);
  assert.equal(contract.withinTarget(targets(100, 29)), 29);
  assert.equal(contract.withinTarget(targets(4, 0)), 0);
  assert.equal(contract.withinTarget(targets(4, 4)), 100);
});

for (const locale of ["en", "ar"])
  test(`target share and tags appear only when the server sends them (${locale})`, async () => {
    const text = dictionaries[locale];
    const older = await render(locale, report);
    for (const key of ["withinTarget", "topTags", "noTags"])
      assert.ok(!older.includes(text[`reports.${key}`]), key);
    const html = await render(locale, {
      ...report,
      totals: targets(25, 23),
      top_tags: [
        { name: "Prices", conversations: 8 },
        { name: "الفواتير", conversations: 2 },
      ],
    });
    const percent = format.formatNumber(0.92, locale, { style: "percent" });
    assert.ok(
      html.includes(
        `<dt>${text["reports.withinTarget"]}</dt><dd>${percent}<small>`,
      ),
    );
    assert.ok(html.includes(format.formatNumber(25, locale)));
    assert.ok(html.includes(text["reports.topTags"]));
    assert.match(html, /<bdi>Prices<\/bdi>.*100%.*<bdi>الفواتير<\/bdi>.*25%/u);
    const untagged = await render(locale, { ...report, top_tags: [] });
    assert.ok(untagged.includes(text["reports.noTags"]));
  });

test("the file carries the target share and the tags when they are known", () => {
  const labels = new Proxy({}, { get: (_, key) => String(key) });
  const range = { from: "2026-12-23", to: "2026-12-24" };
  assert.doesNotMatch(
    model.reportCsv(report, range, labels),
    /withinTarget|topTags/u,
  );
  const csv = model.reportCsv(
    {
      ...report,
      totals: targets(25, 23),
      top_tags: [{ name: "=Prices", conversations: 8 }],
    },
    range,
    labels,
  );
  assert.ok(csv.includes('"withinTarget",92\r\n"withTarget",25\r\n'));
  assert.ok(
    csv.endsWith('"topTags"\r\n"tag","conversations"\r\n"\'=Prices",8\r\n'),
  );
});
