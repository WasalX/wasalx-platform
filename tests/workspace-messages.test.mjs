import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { arabicOperatorToolsMessages } from "../lib/i18n/messages/ar/operator-tools.ts";
import { englishOperatorToolsMessages } from "../lib/i18n/messages/en/operator-tools.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import {
  getWorkspaceMessages,
  OUTSIDE_WORKSPACE,
} from "../lib/i18n/messages/workspace.ts";

const root = new URL("../", import.meta.url);

/** Every source file that /app can load, now or on demand. */
function reachable(entry) {
  const files = new Map();
  const queue = [new URL(entry, root)];
  while (queue.length) {
    const file = queue.pop();
    if (files.has(file.href)) continue;
    const source = readFileSync(file, "utf8");
    files.set(file.href, source);
    for (const [, target] of source.matchAll(
      /(?:\bfrom\s*|\bimport\(\s*)["'](\.[^"']+)["']/gu,
    )) {
      if (/i18n\/messages/u.test(target)) continue;
      const found = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
        .map((suffix) => new URL(target + suffix, file))
        .find((url) => /\.tsx?$/u.test(url.pathname) && existsSync(url));
      if (found) queue.push(found);
    }
  }
  return files;
}

test("the platform keeps operator tools and cost management text out of /app", () => {
  for (const [locale, tools] of [
    ["en", englishOperatorToolsMessages],
    ["ar", arabicOperatorToolsMessages],
  ]) {
    const all = getMessages(locale);
    const sent = getWorkspaceMessages(locale);
    for (const [key, value] of Object.entries(tools))
      assert.equal(all[key], value, `${locale} ${key}`);
    for (const key of [
      "cost.statement.manage",
      "cost.manage.title",
      "operatorTools.review",
    ])
      assert.ok(tools[key], `${locale} ${key}`);
    for (const key of [
      "cost.statement.title",
      "cost.statement.financePrivacyReview",
    ])
      assert.ok(sent[key], `${locale} ${key}`);
  }
});

test("/app sends every message it can show and none of the other areas", () => {
  for (const locale of ["en", "ar"]) {
    const all = getMessages(locale);
    const sent = getWorkspaceMessages(locale);
    for (const [key, value] of Object.entries(all))
      assert.equal(
        sent[key],
        OUTSIDE_WORKSPACE.includes(key.split(".")[0]) ||
          Object.hasOwn(englishOperatorToolsMessages, key)
          ? undefined
          : value,
        `${locale} ${key}`,
      );
  }
  const files = reachable("app/WasalXApp.tsx");
  assert.ok(files.size > 150, `${files.size} files reached`);
  const other = new RegExp(
    `["'\`](?:${OUTSIDE_WORKSPACE.join("|")})\\.[a-zA-Z$]`,
    "u",
  );
  // The cost namespace is shared. Check both literal keys and dynamic families.
  const operatorKeys = Object.keys(englishOperatorToolsMessages);
  for (const [file, source] of files) {
    assert.doesNotMatch(source.replace(/^import .*$/gmu, ""), other, file);
    for (const [, key, end] of source.matchAll(
      /["'`](cost\.[\w.]+)(["'`]|\$\{)/gu,
    )) {
      const used =
        end === "${"
          ? operatorKeys.some((name) => name.startsWith(key))
          : operatorKeys.includes(key);
      assert.ok(!used, `${file} uses operator text ${key}`);
    }
  }
});
