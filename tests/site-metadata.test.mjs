import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const layoutUrl = new URL("../app/layout.tsx", import.meta.url);

test("site metadata uses a request-scoped origin and no promotional image", async () => {
  const layout = await readFile(layoutUrl, "utf8");

  assert.match(layout, /\bexport\s+async\s+function\s+generateMetadata\b/);
  assert.match(layout, /\brequestHeaders\s*\.\s*get\(\s*"x-forwarded-host"\s*,?\s*\)/);
  assert.match(layout, /\bmetadataBase:\s*new\s+URL\(\s*origin\s*,?\s*\)/);
  assert.doesNotMatch(layout, /wasalx-social\.png|summary_large_image/);
});

test("host-derived metadata fails closed for malformed hosts", async () => {
  const layout = await readFile(layoutUrl, "utf8");

  assert.match(layout, /\bif\s*\(\s*!host\s*\|\|\s*\/\[\\s\/@\\\\\]\/u\s*\.test\(\s*host\s*,?\s*\)\s*\)/);
  assert.match(layout, /\breturn[ \t]+"https:\/\/wasalx\.invalid"/);
});

test("tenant deep links use the canonical localized view title", async () => {
  const [page, titles] = await Promise.all([
    readFile(new URL("../app/app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../lib/tenant-view-titles.ts", import.meta.url), "utf8"),
  ]);
  assert.match(page, /\btenantViewTitle\(\s*requested\s*,?\s*\)/u);
  assert.doesNotMatch(page, /· WasalX/u);
  for (const view of [
    "connections",
    "groups",
    "automation",
    "plugins",
    "routing",
    "deliveries",
  ])
    assert.match(titles, new RegExp(`\\b${view}\\s*:`));
});
