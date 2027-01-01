import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";
import { formatNumber } from "../lib/i18n/format.ts";
import { interpolateMessage, pluralCategory } from "../lib/i18n/translate.ts";

// WCAG 2.2 SC 2.5.3 Label in Name (#1486): a control that shows text and also
// carries an aria-label must have a name that starts with the text it shows,
// so a speech-input user can say what they see. This check covers every
// statically resolvable case in app/: an aria-label from one t("key") call on a
// control whose visible text is static JSX text or t("key") calls. Controls
// whose name or text depends on runtime values are covered in the browser by
// axe's label-content-name-mismatch rule (expectAxeClean in tests/helpers/axe.ts).

const root = new URL("../", import.meta.url);
const catalogs = { en: englishMessages, ar: arabicMessages };
const translators = new Set(["t", "translate"]);
const controlTags = new Set(["a", "button", "Link", "summary"]);
const controlRoles = new Set([
  "button",
  "checkbox",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "switch",
  "tab",
  "treeitem",
]);

async function sourceFiles(directory) {
  const entries = await readdir(new URL(directory, root), {
    withFileTypes: true,
  });
  const files = [];
  for (const entry of entries) {
    const path = `${directory}${entry.name}`;
    if (entry.isDirectory()) files.push(...(await sourceFiles(`${path}/`)));
    else if (entry.name.endsWith(".tsx")) files.push(path);
  }
  return files.sort();
}

function attribute(element, name) {
  return element.attributes.properties.find(
    (property) =>
      ts.isJsxAttribute(property) && property.name.getText() === name,
  );
}

function staticString(attr) {
  if (!attr?.initializer) return attr ? "true" : undefined;
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
  const expression = attr.initializer.expression;
  if (expression && ts.isStringLiteralLike(expression)) return expression.text;
  if (expression && expression.kind === ts.SyntaxKind.TrueKeyword)
    return "true";
  return undefined;
}

function translationKey(expression) {
  if (
    expression &&
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    translators.has(expression.expression.text) &&
    expression.arguments[0] &&
    ts.isStringLiteralLike(expression.arguments[0])
  ) {
    return expression.arguments[0].text;
  }
  return undefined;
}

function hiddenFromSight(element) {
  if (staticString(attribute(element, "aria-hidden")) === "true") return true;
  return /(?:^|\s)sr-only(?:\s|$)/u.test(
    staticString(attribute(element, "className")) ?? "",
  );
}

// JSX keeps whitespace inside a line and drops indentation around line breaks.
function renderedJsxText(raw) {
  if (!/[\r\n]/u.test(raw)) return raw;
  const lines = raw.split(/\r\n|\n|\r/u);
  return lines
    .map((line, index) => {
      let text = line;
      if (index > 0) text = text.replace(/^[ \t]+/u, "");
      if (index < lines.length - 1) text = text.replace(/[ \t]+$/u, "");
      return text;
    })
    .filter(Boolean)
    .join(" ");
}

// Visible text parts in source order, or null when any part is only known at runtime.
function visibleParts(children) {
  const parts = [];
  for (const child of children) {
    if (ts.isJsxText(child)) {
      const text = renderedJsxText(child.text);
      if (text) parts.push({ text });
    } else if (ts.isJsxExpression(child)) {
      if (!child.expression) continue;
      const key = translationKey(child.expression);
      if (!key) return null;
      parts.push({ key });
    } else if (ts.isJsxElement(child)) {
      if (hiddenFromSight(child.openingElement)) continue;
      const nested = visibleParts(child.children);
      if (!nested) return null;
      parts.push(...nested);
    } else if (ts.isJsxFragment(child)) {
      const nested = visibleParts(child.children);
      if (!nested) return null;
      parts.push(...nested);
    }
    // Self-closing children (icons, images, handles) carry no visible text.
  }
  return parts;
}

function words(value, locale) {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase(locale)
    .replace(/[\p{P}\p{S}]/gu, " ")
    .split(/\s+/u)
    .filter(Boolean)
    .join(" ");
}

async function labelledControls() {
  const controls = [];
  for (const path of await sourceFiles("app/")) {
    const source = await readFile(new URL(path, root), "utf8");
    const file = ts.createSourceFile(
      path,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node) => {
      if (ts.isJsxElement(node)) {
        const opening = node.openingElement;
        const tag = opening.tagName.getText(file);
        const role = staticString(attribute(opening, "role"));
        const label = attribute(opening, "aria-label");
        const labelKey = translationKey(label?.initializer?.expression);
        if ((controlTags.has(tag) || controlRoles.has(role)) && labelKey) {
          const parts = visibleParts(node.children);
          if (parts?.length) {
            const line =
              file.getLineAndCharacterOfPosition(opening.getStart(file)).line +
              1;
            controls.push({ location: `${path}:${line}`, labelKey, parts });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return controls;
}

test("every statically known control name starts with its visible label in English and Arabic", async () => {
  const controls = await labelledControls();
  const checkedKeys = new Set(controls.map((control) => control.labelKey));
  // A number's card and a support request name themselves at run time, so their messages carry the visible label first.
  for (const messages of Object.values(catalogs)) {
    assert.match(messages["tenant.connections.viewNamed"], /^\{name\}/u);
    assert.match(messages["platform.support.inspectLabel"], /^\{tenant\}/u);
    assert.match(messages["platformSettings.actionFor"], /^\{action\}/u);
    for (const action of ["finish", "reconnect"])
      assert.ok(
        messages[`channels.action.${action}Named`].startsWith(
          messages[`channels.action.${action}`],
        ),
      );
  }
  for (const key of [
    "cases.action.startFor",
    "bot.entry.removeRow",
  ]) {
    assert.ok(
      checkedKeys.has(key),
      `${key} must stay within the static label-in-name check`,
    );
  }
  const mismatches = [];
  for (const { location, labelKey, parts } of controls) {
    for (const [locale, messages] of Object.entries(catalogs)) {
      const name = messages[labelKey];
      const visible = parts
        .map((part) => part.text ?? messages[part.key])
        .join("");
      if (
        name === undefined ||
        parts.some((part) => part.key && messages[part.key] === undefined)
      ) {
        mismatches.push(
          `${location} [${locale}] missing catalog entry for ${labelKey} or its visible text`,
        );
        continue;
      }
      const spokenName = words(name, locale);
      const spokenLabel = words(visible, locale);
      // A symbol such as "×" or "•••" is not a spoken label (axe skips it too).
      if (!spokenLabel) continue;
      if (
        spokenName !== spokenLabel &&
        !spokenName.startsWith(`${spokenLabel} `)
      ) {
        mismatches.push(
          `${location} [${locale}] ${labelKey}: name "${name}" does not start with visible "${visible}"`,
        );
      }
    }
  }
  assert.deepEqual(
    mismatches,
    [],
    `Accessible names must start with the visible label:\n${mismatches.join("\n")}`,
  );
});

test("the icon-only search button has a name, a tooltip and its shortcut", async () => {
  const shell = await readFile(new URL("app/WasalXApp.tsx", root), "utf8");
  const trigger = shell.match(
    /<button\s[^>]*className=\{quickJumpTriggerStyles\.trigger\}[^]*?<\/button>/u,
  )?.[0];
  assert.ok(trigger, "Quick Jump trigger markup");
  assert.match(trigger, /aria-label=\{t\("shell\.search"\)\}/u);
  assert.match(trigger, /title=\{t\("shell\.search"\)\}/u);
  assert.match(trigger, /aria-keyshortcuts="Control\+K Meta\+K"/u);
  assert.match(trigger, /<MarketingIcon name="search" \/>/u);
  for (const messages of Object.values(catalogs)) assert.ok(messages["shell.search"]);
});

const countedPlaces = {
  inbox: "shell.inboxWaiting",
  home: "shell.homeAttention",
  channels: "shell.channelsNeedAction",
};

test("a counted place's name starts with its visible label and count in every plural form", () => {
  for (const [locale, messages] of Object.entries(catalogs)) {
    for (const [place, key] of Object.entries(countedPlaces)) {
      const label = messages[`shell.place.${place}`];
      for (const category of ["zero", "one", "two", "few", "many", "other"]) {
        const name = messages[`${key}.${category}`];
        assert.ok(name, `${locale} ${key} ${category} form`);
        assert.ok(
          words(name, locale).startsWith(`${words(label, locale)} count `),
          `${locale} ${category}: "${name}" must start with "${label}" and the count`,
        );
      }
    }
  }
});

// axe compares names and visible text after removing ASCII and General
// Punctuation marks, but not the Arabic comma, so the canvas node joins its
// visible texts only with spaces and such marks (#1508).
const axeStrippedPunctuation =
  /^[\s\u2000-\u206F\u2E00-\u2E7F\\'!"#$%&\xa3\xa2\xa5\xa7\u20ac()*+,\-./:;<=>?@[\]^_`{|}~\xb1]+$/u;

test("the workflow canvas node name starts with its step title and keeps its visible text in order", async () => {
  const canvas = await readFile(
    new URL("app/WorkflowCanvas.tsx", root),
    "utf8",
  );
  assert.match(
    canvas,
    /const visibleText = \[\s*title,\s*problem \?\? description,\s*entryLabel,\s*overlay\?\.label,\s*\];/u,
  );
  assert.match(
    canvas,
    /ariaLabel: t\("bot\.canvas\.edit", \{\s*content: visibleText\s*\.filter\(Boolean\)\s*\.join\(t\("bot\.canvas\.textSeparator"\)\),\s*\}\),/u,
  );
  assert.match(
    canvas,
    /ariaLabel: \[\s*t\("bots\.trigger\.title"\),\s*t\("bots\.trigger\.detail"\),\s*t\("bot\.editor\.settings"\),\s*\]\.join\(t\("bot\.canvas\.textSeparator"\)\),/u,
  );
  for (const [locale, messages] of Object.entries(catalogs)) {
    const separator = messages["bot.canvas.textSeparator"];
    assert.match(
      separator,
      axeStrippedPunctuation,
      `${locale} separator "${separator}" must be spaces or punctuation axe ignores`,
    );
    assert.ok(
      messages["bot.canvas.edit"].startsWith("{content}"),
      `${locale} canvas node name must start with the node's visible text`,
    );
  }
});

test("no label element carries an aria-label, which does not name its control", async () => {
  const offenders = [];
  for (const path of await sourceFiles("app/")) {
    const source = await readFile(new URL(path, root), "utf8");
    const file = ts.createSourceFile(
      path,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node) => {
      const opening = ts.isJsxElement(node)
        ? node.openingElement
        : ts.isJsxSelfClosingElement(node)
          ? node
          : undefined;
      if (
        opening?.tagName.getText(file) === "label" &&
        attribute(opening, "aria-label")
      ) {
        const line =
          file.getLineAndCharacterOfPosition(opening.getStart(file)).line + 1;
        offenders.push(`${path}:${line}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  assert.deepEqual(offenders, []);
});

test("the Channels name uses the plural form the count needs", async () => {
  const navigation = await readFile(new URL("app/ShellNavigation.tsx", root), "utf8");
  for (const key of Object.values(countedPlaces)) assert.ok(navigation.includes(`"${key}"`), key);
  assert.match(
    navigation,
    /t\(`\$\{countLabel\}\.\$\{pluralCategory\(locale, count\)\}`, \{\s*count: formatNumber\(count, locale\),\s*\}\)/u,
  );
  assert.match(navigation, /: formatNumber\(count, locale\)\}\s*<\/em>/u);
  // One count for each category the badge can show; the badge is hidden at zero.
  const expected = {
    en: [
      [1, "Channels, 1 needs action"],
      [2, "Channels, 2 need action"],
      [12, "Channels, 12 need action"],
    ],
    ar: [
      [1, "القنوات: ١ منها يحتاج إلى إجراء"],
      [2, "القنوات: ٢ منها يحتاجان إلى إجراء"],
      [3, "القنوات: ٣ منها تحتاج إلى إجراء"],
      [11, "القنوات: ١١ منها تحتاج إلى إجراء"],
      [100, "القنوات: ١٠٠ منها تحتاج إلى إجراء"],
    ],
  };
  for (const [locale, cases] of Object.entries(expected)) {
    const messages = catalogs[locale];
    const categories = new Set();
    for (const [count, name] of cases) {
      const category = pluralCategory(locale, count);
      categories.add(category);
      assert.equal(
        interpolateMessage(
          messages[`shell.channelsNeedAction.${category}`],
          { count: formatNumber(count, locale) },
        ),
        name,
        `${locale} ${count} (${category})`,
      );
    }
    assert.deepEqual(
      [...categories].sort(),
      locale === "ar"
        ? ["few", "many", "one", "other", "two"]
        : ["one", "other"],
    );
  }
});
