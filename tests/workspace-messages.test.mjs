import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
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

test("/app sends every message it can show and none of the other areas", () => {
  for (const locale of ["en", "ar"]) {
    const all = getMessages(locale);
    const sent = getWorkspaceMessages(locale);
    for (const [key, value] of Object.entries(all))
      assert.equal(
        sent[key],
        OUTSIDE_WORKSPACE.includes(key.split(".")[0]) ? undefined : value,
        `${locale} ${key}`,
      );
  }
  const files = reachable("app/WasalXApp.tsx");
  assert.ok(files.size > 150, `${files.size} files reached`);
  const other = new RegExp(
    `["'\`](?:${OUTSIDE_WORKSPACE.join("|")})\\.[a-zA-Z$]`,
    "u",
  );
  for (const [file, source] of files)
    assert.doesNotMatch(source.replace(/^import .*$/gmu, ""), other, file);
});
