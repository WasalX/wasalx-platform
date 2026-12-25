// Canonical stylesheet text for source assertions, so they hold whether or not a stylesheet is Prettier-formatted.
// It removes only what Prettier changes: whitespace around braces, semicolons, commas, colons, parentheses and
// selector combinators, the last semicolon in a block, the leading zero of a decimal, and the difference between
// quoted and unquoted attribute values. Strings keep their exact
// text and comments keep their words. Each top-level rule, at-rule or comment takes one line, so `[^\n]*` and `.`
// stay within one block. Strings and comments are set aside behind a private-use placeholder while spacing changes.
const mark = String.fromCharCode(0xe000);
const preserved = /\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/gu;
const placeholder = `${mark}(\\d+)${mark}`;
const token = `${mark}\\d+${mark}`;
// Compiled once: canonicalCss runs for every compact stylesheet read, and the loop below visits every token.
const splitPattern = new RegExp(`(${token}|[{};])`, "u");
const placeholderExact = new RegExp(`^${placeholder}$`, "u");
const placeholderGlobal = new RegExp(placeholder, "gu");
const punctuation = /^[{};]$/u;

export function canonicalCss(source) {
  if (source.includes(mark))
    throw new Error(
      "stylesheet contains the canonical CSS placeholder character",
    );
  const kept = [];
  const text = source
    .replace(
      preserved,
      (keptText) =>
        `${mark}${kept.push(keptText.startsWith("/*") ? keptText.replace(/\s+/gu, " ") : keptText) - 1}${mark}`,
    )
    .replace(/\s+/gu, " ")
    .replace(/ ?([{};,]) ?/gu, "$1")
    .replace(/: /gu, ":")
    .replace(/\( | \)/gu, (match) => match.trim())
    .replace(/;+\}/gu, "}")
    .replace(/ !important/gu, "!important")
    .replace(/(?<=^|[^\w.-]|[^\w.-]-)0\.(?=\d)/gu, ".")
    .replace(/\[([\w-]+)([~|^$*]?=)([\w-]+)( [is])?\]/gu, '[$1$2"$3"$4]')
    .replace(/(@[\w-]+) \(/gu, "$1(")
    // Combinators in selectors and at-rule preludes; declaration values such as calc() keep their spaces.
    .replace(
      /(^|[{};])([^{};]*)(?=\{)/gu,
      (_, boundary, prelude) =>
        boundary + prelude.replace(/ ?([>+~]) ?/gu, "$1"),
    );
  let depth = 0;
  const canonical = [];
  for (const part of text.split(splitPattern)) {
    if (!part) continue;
    const index = placeholderExact.exec(part)?.[1];
    if (
      depth === 0 &&
      index !== undefined &&
      kept[Number(index)].startsWith("/*")
    )
      canonical.push(`\n${part}\n`);
    else
      canonical.push(
        depth === 0 && !punctuation.test(part) ? part.trimStart() : part,
      );
    if (part === "{") depth += 1;
    if (part === "}") depth -= 1;
    if (depth === 0 && (part === "}" || part === ";")) canonical.push("\n");
  }
  return canonical
    .join("")
    .replace(placeholderGlobal, (_, index) => kept[Number(index)])
    .replace(/ ?\n ?/gu, "\n")
    .replace(/\n+/gu, "\n")
    .trim();
}

// Stylesheets whose source assertions are written against compact rules such as `.tabs{position:relative}`.
const compactStylesheets = new Set([
  "app/globals.css",
  "app/Inbox.module.css",
  "app/marketing.css",
  "app/MetaCostUsage.module.css",
  "app/platform/PlatformConsole.module.css",
  "app/event-rules/EventRules.module.css",
]);

/** Returns repository file text for source assertions: canonical text for the compact stylesheets, unchanged otherwise. */
export const sourceText = (path, text) =>
  compactStylesheets.has(path) ? canonicalCss(text) : text;
