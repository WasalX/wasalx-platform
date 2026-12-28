import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob, posix } from "node:path";
import test from "node:test";
import { readBotsSource } from "./helpers/bots-source.mjs";
import { pathToFileURL } from "node:url";
import { canonicalCss, sourceText } from "./helpers/css-source.mjs";
import ts from "typescript";
import { parse } from "yaml";
import { readCustomersSource } from "./helpers/customers-source.mjs";

const root = new URL("../", import.meta.url);
// The repository is read-only here (only temporary directories are written), so each repository file is read and
// canonicalized once and the recursive app/ listing is taken once; every caller gets its own copy of the listing.
const repositoryTexts = new Map();
const read = (path) => {
  if (!repositoryTexts.has(path)) repositoryTexts.set(path, readFile(new URL(path, root), "utf8").then((text) => sourceText(path, text)));
  return repositoryTexts.get(path);
};
let appListing;
const appEntries = async () => [...(await (appListing ??= readdir(new URL("app/", root), { recursive: true })))];

function marketingIconPaths(source) {
  const file = ts.createSourceFile("MarketingIcon.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const paths = file.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find(({ name }) => ts.isIdentifier(name) && name.text === "paths");
  const initializer = paths?.initializer;
  const object = initializer && ts.isAsExpression(initializer) ? initializer.expression : initializer;
  assert.ok(object && ts.isObjectLiteralExpression(object), "MarketingIcon.tsx declares a paths object");
  const entries = object.properties
    .filter((property) => ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && ts.isStringLiteral(property.initializer))
    .map((property) => [property.name.text, property.initializer.text]);
  return new Map(entries);
}

function relativeLuminance(hex) {
  const channels = hex.match(/[\da-f]{2}/giu).map((channel) => Number.parseInt(channel, 16) / 255);
  const linear = channels.map((channel) => channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(first, second) {
  const luminances = [relativeLuminance(first), relativeLuminance(second)].sort((a, b) => b - a);
  return (luminances[0] + 0.05) / (luminances[1] + 0.05);
}

test("Storybook dependencies and scripts are exact and version-aligned", async () => {
  const packageJson = JSON.parse(await read("package.json"));
  const required = [
    "storybook",
    "@storybook/react-vite",
    "@storybook/addon-docs",
    "@storybook/addon-a11y",
  ];
  for (const dependency of required) {
    assert.equal(packageJson.devDependencies[dependency], "10.6.2", `${dependency} must stay pinned to the Storybook release`);
  }
  assert.equal(packageJson.devDependencies["@playwright/test"], "1.62.1");
  assert.equal(packageJson.devDependencies["@axe-core/playwright"], "4.12.1");
  assert.match(packageJson.scripts["build:storybook"], /storybook build/u);
  assert.match(packageJson.scripts["test:visual"], /storybook-visual-regression/u);
});

test("Dependabot skips standalone updates of the patched Storybook package", async () => {
  const dependabot = parse(await read(".github/dependabot.yml"));
  const npm = dependabot.updates.find(update => update["package-ecosystem"] === "npm");
  assert.deepEqual(npm.ignore.find(rule => rule["dependency-name"] === "storybook"), { "dependency-name": "storybook" });
});

test("Dependabot groups Docker, Docker Compose and GitHub Actions version updates by ecosystem", async () => {
  const dependabot = parse(await read(".github/dependabot.yml"));
  const docker = dependabot.updates.filter(update => update["package-ecosystem"] === "docker");
  const compose = dependabot.updates.filter(update => update["package-ecosystem"] === "docker-compose");
  const actions = dependabot.updates.filter(update => update["package-ecosystem"] === "github-actions");
  assert(!docker[0].ignore.some(rule => rule["dependency-name"] === "keycloak/keycloak"));
  assert.deepEqual(docker.map(update => update.directories), [["/", "/infra/docker"]]);
  assert.deepEqual(compose, [{
    "package-ecosystem": "docker-compose",
    directory: "/",
    "exclude-paths": ["tests/fixtures/dev-live-compose/**"],
    "open-pull-requests-limit": docker[0]["open-pull-requests-limit"],
    schedule: docker[0].schedule,
    cooldown: docker[0].cooldown,
    ignore: [
      { "dependency-name": "node", "update-types": ["version-update:semver-major"] },
      { "dependency-name": "postgres", "update-types": ["version-update:semver-major"] },
      {
        "dependency-name": "elasticsearch",
        "update-types": ["version-update:semver-major", "version-update:semver-minor"],
      },
      { "dependency-name": "jaegertracing/jaeger", "versions": [">=2.21.0"] },
      { "dependency-name": "prom/prometheus" },
      { "dependency-name": "devlikeapro/waha" },
      { "dependency-name": "wasalx/*" },
    ],
    groups: { "docker-compose-version-updates": { patterns: ["*"] } },
  }]);
  const { services } = parse(await read("compose.full.yaml"));
  // Dependabot matches Docker image names without the registry prefix.
  assert.match(services.minio.image, /^ghcr\.io\/wasalx\/minio@sha256:[0-9a-f]{64}$/u);
  assert.match(services["minio-bootstrap"].image, /^ghcr\.io\/wasalx\/mc@sha256:[0-9a-f]{64}$/u);
  assert.deepEqual(actions.map(update => update.directory), ["/"]);
  for (const [ecosystem, [update]] of [["docker", docker], ["github-actions", actions]]) {
    assert.deepEqual(update.groups, {
      [`${ecosystem}-version-updates`]: { patterns: ["*"] },
      [`${ecosystem}-security`]: { "applies-to": "security-updates", patterns: ["*"] },
    });
  }
});

test("production and Storybook share the pinned local Geist assets", async () => {
  const fonts = new Map([
    ["app/fonts/Geist-Variable.woff2", "a369fcf5628ea2aa4e1b9e2ec6a5b3624e365bda588e1f0f2f12b564f728fbb8"],
    ["app/fonts/GeistMono-Variable.woff2", "fba8f577f38a2bbcbe818efa6348dd58f36303a10b8737c42fefad275be563ab"],
  ]);
  for (const [path, expected] of fonts) {
    const contents = await readFile(new URL(path, root));
    assert.equal(createHash("sha256").update(contents).digest("hex"), expected, `${path} must remain pinned`);
  }
  assert.match(await read("app/fonts/LICENSE.txt"), /SIL OPEN FONT LICENSE/u);
});

test("token source defines the complete WasalX foundation and theme aliases", async () => {
  const tokens = await read("app/design-system/tokens.css");
  for (const value of ["0.75rem", "0.8125rem", "0.875rem", "1rem", "1.25rem", "1.5rem", "2rem"]) {
    assert.match(tokens, new RegExp(value.replace(".", "\\."), "u"), `missing type size ${value}`);
  }
  for (const step of ["1", "2", "3", "4", "6", "8", "12", "16"]) {
    assert.match(tokens, new RegExp(`--wx-space-${step}:`, "u"), `missing spacing token ${step}`);
  }
  for (const token of [
    "--wx-radius-control",
    "--wx-radius-panel",
    "--wx-radius-dialog",
    "--wx-duration-fast",
    "--wx-duration-default",
    "--wx-duration-slow",
    "--wx-color-success",
    "--wx-color-warning",
    "--wx-color-danger",
  ]) assert.match(tokens, new RegExp(`${token}:`, "u"), `missing ${token}`);
  assert.match(tokens, /\.theme-light\s*\{/u);
  assert.match(tokens, /\.theme-dark\s*\{/u);
  assert.match(tokens, /@media \(prefers-reduced-motion: reduce\)/u);
});

test("semantic text and solid-action pairs meet WCAG AA contrast", async () => {
  const tokens = await read("app/design-system/tokens.css");
  for (const theme of ["dark", "light"]) {
    const values = themeColors(tokens, theme);
    const pairs = [
      ["--wx-color-text", "--wx-color-surface"],
      ["--wx-color-text-muted", "--wx-color-surface"],
      ["--wx-color-text-subtle", "--wx-color-surface"],
      ["--wx-color-text-subtle", "--wx-color-surface-raised"],
      ["--wx-color-success", "--wx-color-surface-raised"],
      ["--wx-color-warning", "--wx-color-surface-raised"],
      ["--wx-color-danger", "--wx-color-surface"],
      ["--wx-color-accent-solid", "--wx-color-on-solid"],
      ["--wx-color-accent-solid-hover", "--wx-color-on-solid"],
      ["--wx-color-danger-solid", "--wx-color-on-solid"],
    ];
    for (const [background, foreground] of pairs) {
      assert.ok(contrast(values[background], values[foreground]) >= 4.5, `${theme} ${background}/${foreground} must meet 4.5:1`);
    }
  }
});

test("placeholders share one rule whose subtle text token meets 4.5:1 on the field surfaces (issue 818)", async () => {
  const files = (await appEntries()).map((file) => `app/${file.replaceAll("\\", "/")}`).filter((path) => path.endsWith(".css"));
  const rules = [];
  for (const path of files) for (const [rule] of (await read(path)).replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/[^{}]*::placeholder\s*\{[^}]*\}/gu)) rules.push(`${path}: ${rule.trim()}`);
  // The subtle/surface and subtle/surface-raised pairs are checked above in both themes.
  assert.deepEqual(rules, ["app/globals.css: ::placeholder{color:var(--subtle);opacity:1}"]);
});

test("rejected fields share one aria-invalid rule: danger border, and danger outline on focus (issue 919)", async () => {
  const files = (await appEntries()).map((file) => `app/${file.replaceAll("\\", "/")}`).filter((path) => path.endsWith(".css"));
  const rules = [];
  for (const path of files) for (const [rule] of (await read(path)).replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/[^{}]*\[aria-invalid[^{]*\{[^}]*\}/gu)) rules.push(`${path}: ${rule.trim()}`);
  assert.deepEqual(rules, [
    'app/globals.css: :is(input,select,textarea)[aria-invalid="true"]:not(#aria-invalid-field){border-color:var(--danger)}',
    'app/globals.css: :is(input,select,textarea)[aria-invalid="true"]:not(#aria-invalid-field):focus{box-shadow:none;outline:2px solid var(--danger);outline-offset:2px}',
  ]);
});

test("a rejected Settings field's focus outline uses the danger token: no screen's field rule outranks the shared aria-invalid rule (issue 919)", async () => {
  const files = (await appEntries()).map((file) => `app/${file.replaceAll("\\", "/")}`).filter((path) => path.endsWith(".css"));
  const shared = [];
  const screens = [];
  for (const path of files) {
    for (const [, selector, body] of (await read(path)).replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]*)\{([^{}]*)\}/gu)) {
      const declarations = body.split(";").map((declaration) => declaration.trim()).filter(Boolean);
      if (selector.includes("[aria-invalid")) shared.push({ selector: selector.trim(), declarations });
      else if (/\b(?:input|select|textarea)\b/u.test(selector) && declarations.some((declaration) => /^(?:outline|border|box-shadow)/u.test(declaration))) screens.push({ path, selector: selector.trim(), declarations });
    }
  }
  // An ID in a selector outranks any number of classes, attributes and pseudo-classes, whatever the load order.
  const hasId = (selector) => /#[A-Za-z_-]/u.test(selector.replace(/"[^"]*"|'[^']*'/gu, ""));
  const name = ({ path, selector }) => `${path}: ${selector}`;
  // The Settings fieldset rule (specificity 0,2,3) is the one that kept a rejected field's outline accent-coloured.
  assert.ok(screens.some(({ path, selector }) => path === "app/settings/Settings.module.css" && selector === ".fact :is(input, select):focus-visible"), "the Settings field focus rule is checked");
  assert.deepEqual(shared.filter(({ selector }) => !hasId(selector)).map(({ selector }) => selector), [], "every shared aria-invalid selector has ID specificity");
  assert.ok(shared.some(({ selector, declarations }) => selector.endsWith(":focus") && declarations.includes("outline:2px solid var(--danger)")), "the focus outline uses the danger token");
  assert.deepEqual(screens.filter(({ selector }) => hasId(selector)).map(name), [], "no screen field rule reaches ID specificity, so none outranks the shared rule");
  assert.deepEqual(screens.filter(({ declarations }) => declarations.some((declaration) => /^(?:outline|border|box-shadow)[^:]*:.*!important$/u.test(declaration))).map(name), [], "no screen field rule uses !important on outline, border or box-shadow");
});

function themeColors(tokens, theme) {
  const palette = tokens.match(/\.theme-dark,\s*\.theme-light,\s*\.theme-system \{([^}]*--wx-color-page:[^}]*)\}/u);
  assert.ok(palette, "dark, light and system share one palette");
  const colors = /(--wx-(?:color|hue)-[\w-]+):\s*(?:(#[\da-f]{6})|light-dark\((#[\da-f]{6}), (#[\da-f]{6})\));/giu;
  return Object.fromEntries([...palette[1].matchAll(colors)].map(([, name, both, light, dark]) => [name, both ?? (theme === "light" ? light : dark)]));
}

test("every tag hue meets WCAG AA in both themes: text on its fill, and text, icon and dot on every surface", async () => {
  const [tokens, kit, kitCss] = await Promise.all(["app/design-system/tokens.css", "app/design-system/kit.tsx", "app/design-system/kit.module.css"].map(read));
  const hues = [...(kit.match(/export const HUES = \[([^\]]*)\]/u)?.[1] ?? "").matchAll(/"(\w+)"/gu)].map((match) => match[1]);
  assert.equal(hues.length, 8, "the kit exports the eight tag hues");
  const surfaces = ["--wx-color-surface", "--wx-color-surface-raised", "--wx-color-page"];
  for (const theme of ["dark", "light"]) {
    const values = themeColors(tokens, theme);
    const declared = [...new Set(Object.keys(values).map((name) => name.match(/^--wx-hue-(\w+)-/u)?.[1]).filter(Boolean))];
    assert.deepEqual(declared.sort(), [...hues].sort(), `${theme} declares exactly the kit's hues`);
    for (const hue of hues) {
      const color = (part) => values[`--wx-hue-${hue}-${part}`];
      const check = (first, second, floor, name) => {
        const ratio = contrast(first, second);
        assert.ok(ratio >= floor, `${theme} ${hue} ${name} is ${ratio.toFixed(2)}:1, needs ${floor}:1`);
      };
      check(color("text"), color("soft"), 4.5, "text on its fill");
      for (const surface of surfaces) check(color("text"), values[surface], 4.5, `text on ${surface}`);
      // A dot on an outline tag sits on the card surface.
      check(color("solid"), values["--wx-color-surface"], 3, "dot on the card");
      for (const part of ["soft", "text", "solid"]) assert.ok(kitCss.includes(`--hue-${part}: var(--wx-hue-${hue}-${part})`) || kitCss.includes(`--hue-${part}:var(--wx-hue-${hue}-${part})`), `the kit maps ${hue} ${part}`);
    }
    // Outline tags use the gray text on the card, and a field's border is visible around it.
    const field = Math.min(...["--wx-color-surface", "--wx-color-page"].map((surface) => contrast(values["--wx-color-border-field"], values[surface])));
    assert.ok(field >= 3, `${theme} field border is ${field.toFixed(2)}:1, needs 3:1`);
  }
});

test("color fills only a status: each toned status uses one hue pair, and every other tag is an outline", async () => {
  const [globals, primitives] = await Promise.all(["app/globals.css", "app/design-system/primitives.css"].map(read));
  const badges = [...globals.matchAll(/\.status-([\w-]+)\{color:var\(--wx-hue-(\w+)-text\);background:var\(--wx-hue-(\w+)-soft\)/gu)];
  // The pair's 4.5:1 contrast is checked above; its opaque fill keeps it whatever surface is behind.
  assert.deepEqual(badges.map(([, variant, text, soft]) => [variant, text, soft]).sort(), [["danger", "coral", "coral"], ["success", "teal", "teal"], ["warning", "amber", "amber"]], "every toned .status-* variant uses one hue pair");
  assert.match(globals, /\.status,\.tag\{[^}]*border:1px solid var\(--border\);[^}]*background:var\(--surface\);color:var\(--wx-hue-gray-text\)/u, "a plain tag is an outline on the card surface");
  assert.doesNotMatch(globals, /(?:^|\})\.tag\{[^}]*background:(?!var\(--surface\))/mu, "no rule fills a plain tag");
  for (const [variant, hue] of [["success", "teal"], ["warning", "amber"], ["danger", "coral"]]) {
    assert.match(primitives, new RegExp(`\\.wx-status-${variant} \\{[^}]*background: var\\(--wx-hue-${hue}-soft\\);[^}]*color: var\\(--wx-hue-${hue}-text\\);`, "u"), `.wx-status-${variant} uses the ${hue} pair`);
  }
});

test("app source has no fullwidth plus, which has no glyph in the app fonts, and plus actions share one icon", async () => {
  const found = [];
  for (const file of await appEntries()) {
    const path = `app/${file.replaceAll("\\", "/")}`;
    if (/\.(?:[cm]?[jt]sx?|css|json|md|html)$/u.test(path) && (await read(path)).includes("＋")) found.push(path);
  }
  assert.deepEqual(found, [], 'use <MarketingIcon name="plus" /> instead of U+FF0B');
  const [icon, groups, library, connections, rules, team, settings, globals] = await Promise.all(["app/MarketingIcon.tsx", "app/Groups.tsx", "app/AutomationLibrary.tsx", "app/Connections.tsx", "app/Rules.tsx", "app/TeamAccess.tsx", "app/settings/Privacy.tsx", "app/globals.css"].map(read));
  assert.equal(marketingIconPaths(icon).get("plus"), "M12 5v14M5 12h14");
  assert.match(icon, /aria-hidden="true"/u);
  for (const [name, source] of Object.entries({ groups, library, connections, rules, team, settings })) assert.match(source, /<MarketingIcon\s+name="plus"\s*\/>/u, `${name} uses the shared plus icon`);
  assert.match(globals, /:is\(\s*\.connect-number-action\s*,\s*\.icon-action\s*,\s*\.icon-button\s*,\s*\.team-access-note\s*>\s*span\s*,\s*\.search\s*\)\s*>\s*\.marketing-icon\s*\{\s*inline-size:\s*var\(--wx-icon-size-inline\)\s*;\s*block-size:\s*var\(--wx-icon-size-inline\)/u);
});

test("every sidebar navigation item has its own shared line icon, never a text glyph", async () => {
  const [icon, app, globals] = await Promise.all(["app/MarketingIcon.tsx", "app/WasalXApp.tsx", "app/globals.css"].map(read));
  const nav = app.match(/\bconst\s+NAV\s*=\s*\[([\s\S]*?)\]\s*as\s+const\s*;/u)?.[1];
  assert.ok(nav, "WasalXApp.tsx declares NAV");
  const items = [...nav.matchAll(/\[\s*"([^"]+)"\s*,\s*"[^"]+"\s*,\s*"([^"]*)"\s*,?\s*\]/gu)].map(([, id, name]) => ({ id, name }));
  assert.equal(items.length, nav.match(/\[/gu).length, "every NAV entry is an [id, label key, icon name] triple");
  const lineIcons = new Set([...marketingIconPaths(icon)].filter(([name, path]) => /^[a-z]+$/u.test(name) && /^[Mm]/u.test(path)).map(([name]) => name));
  for (const { id, name } of items) assert.ok(lineIcons.has(name), `${id} uses a MarketingIcon line icon, not the text glyph "${name}"`);
  assert.equal(new Set(items.map(({ name }) => name)).size, items.length, "each navigation item has a distinct icon");
  assert.match(app, /<MarketingIcon name="search" \/>/u, "search renders the shared aria-hidden icon");
  const navigation = await read("app/ShellNavigation.tsx");
  assert.match(navigation, /<MarketingIcon\s+name=\{place\.icon\}\s*\/>/u, "places render the shared aria-hidden icon");
  assert.match(navigation, /<MarketingIcon\s+name=\{section\.icon\}\s*\/>/u, "settings sections render the shared aria-hidden icon");
  const places = [...(await read("app/places.ts")).matchAll(/\bicon:\s*"([^"]+)"/gu)].map(([, name]) => name);
  assert.equal(places.length, 22);
  for (const name of places) assert.ok(lineIcons.has(name), `places.ts uses a MarketingIcon line icon, not "${name}"`);
  assert.match(globals, /\[dir="rtl"\]\s+\.marketing-icon-send\s*\{\s*transform:\s*scaleX\(-1\)\s*;?\s*\}/u, "the direction-bearing send icon mirrors in Arabic");
});

test("every app stylesheet uses color, type, radius, elevation and spacing tokens", async () => {
  const tokens = await read("app/design-system/tokens.css");
  const sideTabs = [];
  for (const file of await appEntries()) {
    const path = `app/${file.replaceAll("\\", "/")}`;
    if (!path.endsWith(".css") || path === "app/design-system/tokens.css") continue;
    const css = (await read(path)).replace(/\/\*[\s\S]*?\*\//gu, "");
    const drift = (pattern) => [...css.matchAll(pattern)].map((match) => match[0]);
    assert.deepEqual(drift(/#[\da-f]{3,8}\b|(?:rgb|hsl)a?\(|[:,(]\s*(?:white|black)\b(?!-)/giu), [], `${path}: colors must come from tokens.css`);
    // Any raw length in a font size, also inside clamp(); fluid sizes run between tokens.
    assert.deepEqual(drift(/font-size\s*:[^;}]*?[\d.](?:px|r?em)\b[^;}]*|font\s*:\s*(?:\d{3}\s+)?[\d.]+(?:px|r?em)/giu), [], `${path}: font sizes must use --wx-font-size-*`);
    assert.deepEqual(drift(/radius\s*:(?!\s*(?:0\b|50%|inherit\b|revert\b|var\(--wx-radius-))[^;}]+/giu), [], `${path}: radii must use --wx-radius-*`);
    // Elevation is the control or dialog shadow; everything else is a flat, blur-free ring.
    const shadows = drift(/box-shadow\s*:\s*[^;}]+/giu).map((declaration) => declaration.replace(/^box-shadow\s*:\s*/u, "").trim());
    assert.deepEqual(shadows.filter((value) => !/^(?:none|var\(--(?:wx-shadow-dialog|shadow)\)|0 1px 1px var\(--wx-color-control-shadow\)|(?:inset )?0 0 0 [^\s,]+ (?:var\([^()]*\)|color-mix\([^()]*(?:\([^()]*\)[^()]*)*\)))$/u.test(value)), [], `${path}: off-token shadow`);
    assert.doesNotMatch(css, /@media([^{]+)\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}\s*@media\1\{/u, `${path}: adjacent blocks for one breakpoint must be merged`);
    // Spacing is a --wx-space-* step, 0 or a 1px hairline; width, height and min-* target sizes are not spacing.
    assert.deepEqual(drift(/(?<![\w-])(?:padding|margin|inset|gap|row-gap|column-gap)(?:-[a-z-]+)?\s*:[^;}]*?(?<![\w.-])-?(?!1px\b)(?:\d*\.)?\d+(?:px|r?em)\b[^;}]*/giu), [], `${path}: spacing must use --wx-space-*`);
    assert.deepEqual(drift(/--wx-space-\d+\b/gu).filter((token) => !tokens.includes(`${token}:`)), [], `${path}: undefined spacing step`);
    for (const [match] of css.matchAll(/border-(?:inline-start|inline-end|left|right)(?:-width)?\s*:\s*(?:[2-9]|\d{2,})|box-shadow\s*:\s*inset\s+(?!0\s)[^;}]+/gu)) sideTabs.push(`${path}: ${match}`);
  }
  assert.deepEqual(sideTabs, [], "no thick one-side accent borders");
});

test("working surfaces are flat: gradients stay on the brand mark, chart grid and skeletons", async () => {
  const allowed = new Set([".brand-mark", ".operatorMark", ".group-skeleton", ".review-loading span", ".skeleton span", ".wx-skeleton-stack span"]);
  const gradients = [];
  for (const path of await appEntries()) {
    if (!path.endsWith(".css")) continue;
    const css = (await read(`app/${path.replaceAll("\\", "/")}`)).replace(/\/\*[\s\S]*?\*\//gu, "");
    for (const [, selector, body] of css.matchAll(/([^{}]*)\{([^{}]*)\}/gu)) {
      if (/(?:linear|radial|conic)-gradient\(/u.test(body) && !allowed.has(selector.trim())) gradients.push(`${path}: ${selector.trim()}`);
    }
  }
  assert.deepEqual(gradients, [], "use flat token surfaces on working surfaces");
});

test("form controls keep a visible keyboard focus ring, also in forced colors", async () => {
  const primitives = await read("app/design-system/primitives.css");
  assert.match(primitives, /:where\(button, input, select, textarea\):focus-visible\s*\{\s*outline:\s*2px solid var\(--wx-color-accent\)/u);
  assert.match(primitives, /@media \(forced-colors: active\)\s*\{[^}]*:focus-visible\s*\{\s*outline:[^;}]*Highlight/u);
  const removals = [];
  for (const path of await appEntries()) {
    if (!path.endsWith(".css")) continue;
    const css = await read(`app/${path.replaceAll("\\", "/")}`);
    for (const [, selector] of css.matchAll(/([^{}]*)\{[^{}]*\boutline\s*:\s*(?:0(?:px)?|none)\b[^{}]*\}/gu)) {
      if (/\b(?:input|select|textarea|button)\b/u.test(selector)) removals.push(`${path}: ${selector.trim()}`);
    }
  }
  assert.deepEqual(removals, [], "form-control rules must not remove the shared focus outline");
});

test("toggle switches keep a 42 x 24 track with a 44 x 44 hit area on coarse pointers", async () => {
  const globals = await read("app/globals.css");
  const [, width, height] = globals.match(/\.switch\{[^}]*width:(\d+)px;height:(\d+)px/u);
  const coarse = globals.match(/@media\(any-pointer:coarse\)\{:is\(button[^{]*\{min-block-size:44px\}.*?\}\}/u)[0];
  assert.match(coarse, /^@media\(any-pointer:coarse\)\{:is\(button:not\(\.switch\),/u, "the 44 px button minimum must not stretch the switch track");
  assert.deepEqual([Number(width), Number(height)], [42, 24]);
  assert.match(coarse, /\.switch::after\{content:"";position:absolute;inset:50% auto auto 50%;width:44px;height:44px;translate:-50% -50%\}/u, "the hit area is a centred 44 x 44 box");
});

test("the production portal consumes governed tokens without duplicate theme values", async () => {
  const layout = await read("app/layout.tsx");
  const globals = await read("app/globals.css");
  const packageJson = JSON.parse(await read("package.json"));
  const dockerfile = await read("Dockerfile.portal");
  const authenticationError = await read("app/auth/error/page.tsx");
  const tokenImport = layout.search(/\bimport\s+"\.\/design-system\/tokens\.css"/u);
  const primitiveImport = layout.search(/\bimport\s+"\.\/design-system\/primitives\.css"/u);
  const legacyImport = layout.search(/\bimport\s+"\.\/globals\.css"/u);
  assert.ok(tokenImport >= 0 && tokenImport < primitiveImport && primitiveImport < legacyImport, "governed CSS must load before portal features");
  assert.match(layout, /localFont.*next\/font\/local/u);
  assert.match(layout, /src:\s*"\.\/fonts\/Geist-Variable\.woff2"/u);
  assert.match(layout, /src:\s*"\.\/fonts\/GeistMono-Variable\.woff2"/u);
  assert.doesNotMatch(layout, /next\/font\/google/u);
  assert.doesNotMatch(globals, /\.theme-(?:dark|light)\s*\{\s*--bg:/u);
  assert.doesNotMatch(globals, /\.theme-(?:system|dark|light)\b[^{]*\{[^}]*transition:/u, "theme changes must not animate through inaccessible contrast states");
  const shell = await read("app/Shell.module.css");
  assert.match(shell, /padding-inline-start:\s*var\(--wx-sidebar-width\)/u);
  assert.match(shell, /inline-size:\s*var\(--wx-sidebar-width\)/u);
  assert.match(shell, /max-inline-size:\s*calc\(var\(--wx-content-max\)/u);
  assert.doesNotMatch(globals, /tailwind/u);
  assert.equal(packageJson.devDependencies.tailwindcss, undefined);
  assert.equal(packageJson.devDependencies["@tailwindcss/postcss"], undefined);
  assert.doesNotMatch(dockerfile, /postcss\.config|tailwind/u);
  assert.doesNotMatch(authenticationError, /style=\{\{/u);
  assert.match(authenticationError, /wx-button wx-button-primary/u);
});

test("Storybook fails accessibility violations and exposes theme exploration", async () => {
  const preview = await read(".storybook/preview.tsx");
  const styles = await read(".storybook/storybook.css");
  const main = await read(".storybook/main.ts");
  const vite = await read(".storybook/vite.storybook-isolated.ts");
  assert.match(main, /@storybook\/react-vite/u);
  assert.match(main, /@storybook\/addon-a11y/u);
  assert.match(main, /@storybook\/addon-docs/u);
  assert.match(main, /viteConfigPath:\s*"\.storybook\/vite\.storybook-isolated\.ts"/u);
  assert.match(main, /developmentModeForBuild:\s*true/u);
  assert.match(preview, /a11y:\s*\{\s*test:\s*"error"/su);
  assert.match(preview, /initialGlobals:\s*\{\s*theme:\s*"light"/su);
  assert.match(preview, /value:\s*"dark"/u);
  assert.match(styles, /Geist-Variable\.woff2/u);
  assert.match(styles, /GeistMono-Variable\.woff2/u);
  assert.match(vite, /defineConfig\(\{\}\)/u);
  assert.doesNotMatch(vite, /plugins\s*:/u);
});

// #1497: Storybook builds the stories with no Next runtime (the isolated Vite config above), so no module a story reaches
// may import a Next module. This is why the router-bound boundary helpers live in app/boundary-router.ts.
const scriptExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
// Vite resolves a TypeScript-style specifier such as ./x.js to ./x.ts when the importer is TypeScript.
const typeScriptExtensions = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

// Walks every module Storybook loads under base: the stories matching the globs in .storybook/main.ts and the preview and
// manager modules. It returns each Next import, and each relative import that resolves to no file, as a problem.
async function storybookNextImportProblems(base) {
  const exists = (path) => stat(new URL(path, base)).then((entry) => entry.isFile(), () => false);
  const main = await readFile(new URL(".storybook/main.ts", base), "utf8");
  const globs = [...(main.match(/stories:\s*\[([^\]]*)\]/u)?.[1] ?? "").matchAll(/["']([^"']+)["']/gu)].map(([, pattern]) => posix.normalize(posix.join(".storybook", pattern)));
  assert.ok(globs.length > 0, ".storybook/main.ts lists its stories");
  const roots = (await readdir(new URL(".storybook/", base))).filter((file) => /^(?:preview|manager)\.[cm]?[jt]sx?$/u.test(file)).map((file) => `.storybook/${file}`);
  for (const glob of globs) {
    const segments = glob.split("/");
    const directory = segments.slice(0, segments.findIndex((segment) => /[*?[\]{}()!+@]/u.test(segment))).join("/");
    for (const file of await readdir(new URL(`${directory}/`, base), { recursive: true })) {
      const path = `${directory}/${file.replaceAll("\\", "/")}`;
      if (matchesGlob(path, glob)) roots.push(path);
    }
  }
  const problems = [];
  const seen = new Set();
  const queue = [...roots];
  while (queue.length) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    for (const { fileName } of ts.preProcessFile(await readFile(new URL(path, base), "utf8"), true, true).importedFiles) {
      if (/^next(?:\/|$)/u.test(fileName)) problems.push(`${path} imports ${fileName}, which Storybook cannot resolve`);
      if (!fileName.startsWith(".")) continue;
      const target = posix.normalize(posix.join(posix.dirname(path), fileName.replace(/[?#].*$/u, "")));
      const extension = posix.extname(target);
      const candidates = scriptExtensions.includes(extension)
        ? [target, ...(typeScriptExtensions[extension] ?? []).map((typeScript) => target.slice(0, -extension.length) + typeScript)]
        : [...scriptExtensions.map((script) => target + script), ...scriptExtensions.map((script) => `${target}/index${script}`)];
      let resolved;
      for (const candidate of candidates) {
        if (await exists(candidate)) {
          resolved = candidate;
          break;
        }
      }
      if (resolved) queue.push(resolved);
      // A non-script asset such as a stylesheet is not walked, but it must exist too.
      else if (scriptExtensions.includes(extension) || !extension || !(await exists(target))) problems.push(`${path} imports ${fileName}, which resolves to no file`);
    }
  }
  return { roots, seen, problems };
}

test("no module a story reaches imports a Next module", async () => {
  const { roots, seen, problems } = await storybookNextImportProblems(root);
  assert.deepEqual(problems, []);
  assert.ok(roots.includes(".storybook/preview.tsx"), "the walk starts from the preview, which Storybook loads with every story");
  assert.ok(seen.has("app/platform/PlatformConsole.tsx") && seen.has("app/boundary-preferences.ts"), "the walk follows relative imports");
});

test("the story-import check finds every module Storybook loads and resolves imports as Vite does", async (t) => {
  const storybook = {
    ".storybook/main.ts": 'export default { stories: ["../app/design-system/**/*.stories.@(ts|tsx)"] };\n',
    ".storybook/preview.tsx": 'import "../app/design-system/tokens.css";\nexport default {};\n',
    "app/design-system/tokens.css": "",
  };
  const check = async (files) => {
    const directory = await mkdtemp(join(tmpdir(), "wasalx-story-imports-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    for (const [path, text] of Object.entries({ ...storybook, ...files })) {
      await mkdir(dirname(join(directory, path)), { recursive: true });
      await writeFile(join(directory, path), text);
    }
    return (await storybookNextImportProblems(pathToFileURL(`${directory}/`))).problems;
  };
  assert.deepEqual(await check({ "app/design-system/Probe.stories.tsx": 'export * from "../probe.ts";\n', "app/probe.ts": "export const probe = 1;\n" }), [], "a clean tree passes");
  assert.deepEqual(
    await check({ "app/design-system/nested/Probe.stories.tsx": 'import Link from "next/link";\nexport default { component: Link };\n' }),
    ["app/design-system/nested/Probe.stories.tsx imports next/link, which Storybook cannot resolve"],
    "a story in a subfolder",
  );
  assert.deepEqual(
    await check({ "app/design-system/Probe.stories.tsx": 'export * from "../probe.js";\n', "app/probe.ts": 'export { default as Link } from "next/link";\n' }),
    ["app/probe.ts imports next/link, which Storybook cannot resolve"],
    "a .js specifier for a .ts module",
  );
  assert.deepEqual(
    await check({ ".storybook/preview.tsx": 'import { usePathname } from "next/navigation";\nexport default { usePathname };\n' }),
    [".storybook/preview.tsx imports next/navigation, which Storybook cannot resolve"],
    "the preview",
  );
  assert.deepEqual(
    await check({ "app/design-system/Probe.stories.tsx": 'export * from "../missing.js";\nimport "./missing.css";\n' }),
    [
      "app/design-system/Probe.stories.tsx imports ../missing.js, which resolves to no file",
      "app/design-system/Probe.stories.tsx imports ./missing.css, which resolves to no file",
    ],
    "an unresolved relative import fails instead of being skipped",
  );
});

test("stories cover every governed interaction and operational state", async () => {
  const controls = await read("app/design-system/Controls.stories.tsx");
  const operations = await read("app/design-system/OperationalStates.stories.tsx");
  for (const state of ["default", "hover", "focus", "disabled", "loading"]) {
    assert.match(controls, new RegExp(`\\b${state}\\b`, "u"), `missing control state ${state}`);
  }
  for (const state of ["loading", "empty", "sparse", "dense", "partial", "fatal", "recovery"]) {
    assert.match(operations, new RegExp(`\\b${state}\\b`, "u"), `missing operational state ${state}`);
  }
  assert.match(controls, /ControlStatesLight/u);
  assert.match(controls, /ControlStatesDark/u);
  assert.match(operations, /StateMatrixLight/u);
  assert.match(operations, /StateMatrixDark/u);
});

test("visual gate reports browser absence truthfully and can fail closed", async () => {
  const runner = await read("scripts/storybook-visual-regression.mjs");
  const spec = await read("tests/visual/design-system.spec.ts");
  const config = await read("playwright.storybook.config.ts");
  assert.match(runner, /SKIP design-system visual regression/u);
  assert.match(runner, /WASALX_REQUIRE_VISUAL/u);
  assert.match(spec, /toHaveScreenshot/u);
  const readinessHelper = await read("tests/helpers/browser-readiness.mjs");
  assert.match(readinessHelper, /import AxeBuilder from "@axe-core\/playwright"/u);
  assert.match(readinessHelper, /export async function axeOnReady\(page, \.\.\.selectors\) \{\s*const audit = new AxeBuilder\(\{ page \}\)/u);
  for (const browserSpec of [spec, await read("tests/visual/storybook-ci.spec.ts")]) {
    assert.match(browserSpec, /import \{[^}]*\baxeOnReady\b[^}]*\} from "\.\.\/helpers\/browser-readiness\.mjs"/u);
    assert.match(browserSpec, /\(await axeOnReady\(page,\s*[^)]+\)\)\s*\.withTags\([^)]*\)\s*\.analyze\(\)/u);
  }
  assert.match(spec, /violations/u);
  assert.match(config, /timeout:\s*60_000/u);
  assert.match(config, /outputFolder:\s*resolve\("output",\s*"playwright",\s*"design-system"\)/u);
});


test("Arabic typography shares one font registration across explicit locale boundaries", async () => {
  const tokens = await read("app/design-system/tokens.css");
  assert.match(tokens, /@font-face\s*\{[^}]*font-family: "Noto Sans Arabic"/u);
  for (const locale of ["ar", "en"]) {
    const block = tokens.match(new RegExp(`\\[lang="${locale}"\\] \\{([^}]+)`, "u"))?.[1] ?? "";
    assert.match(block, /--wx-font-sans:/u);
    assert.match(block, /--font-sans: var\(--wx-font-sans\)/u);
    assert.match(block, /font-family: var\(--wx-font-sans\)/u);
  }
  assert.doesNotMatch(await read("app/marketing.css"), /@font-face/u);
  assert.ok((await readFile(new URL("public/fonts/NotoSansArabic-Variable.woff2", root))).length > 1000);
});

test("platform case-service labels keep backend identifiers out of visible copy", async () => {
  const console = await read("app/platform/PlatformConsole.tsx");
  assert.doesNotMatch(console, />\s*Zammad\s*</u);
  for (const locale of ["en", "ar"]) {
    const messages = await read(`lib/i18n/messages/${locale}/platform.ts`);
    assert.doesNotMatch(messages, /: "[^"\n]*Zammad/u);
    assert.match(messages, /"platform\.states\.zammad":/u);
  }
  assert.match(console, /zammadVersion: String\(data\.get\("zammadVersion"\)\)/u);
});

test("group selection checkboxes have 24 px targets and 44 px targets on coarse pointers", async () => {
  const app = await read("app/Groups.tsx");
  const globals = await read("app/globals.css");
  const cells = [...app.matchAll(/<(th|td)\s+className="select-column"\s*>(.*?)<\/\1>/gsu)].map((match) => match[2]);
  assert.equal(cells.length, 2);
  for (const cell of cells) {
    const input = cell.match(/^\s*<label>\s*(<input\b.*?\/>)/su)?.[1] ?? "";
    assert.match(input, /\btype="checkbox"/u, "the native checkbox sits in its label hit area");
    assert.match(input, /\baria-label=\{[^}]+\}/u, "the checkbox keeps an accessible name");
  }
  const size = (css) => css.match(/\.select-column label\{[^}]*min-inline-size:(\d+)px;min-block-size:(\d+)px/u).slice(1).map(Number);
  assert.deepEqual(size(globals), [24, 24]);
  assert.deepEqual(size(globals.match(/@media\(any-pointer:coarse\)\{\.select-column\{[^}]*\}[^}]*\}\}/u)[0]), [44, 44]);
});


test("the phone bar and header grow with their text and never cover the content", async () => {
  const shell = await read("app/Shell.module.css");
  const heading = shell.match(/\n\.heading \{([^}]*)\}/u)[1];
  assert.match(heading, /min-block-size:\s*2\.75rem/u);
  assert.match(heading, /flex-wrap:\s*wrap/u, "wrapped title text and buttons take a new row at 200% text");
  assert.doesNotMatch(heading, /(?:^|[;\s])(?:height|block-size)\s*:/u);
  assert.match(shell, /padding-block-end:\s*var\(--shell-nav-height\)/u, "content ends above the fixed bar");
  assert.match(shell, /--shell-nav-height:\s*calc\(\s*var\(--wx-phone-nav-height\) \+ env\(safe-area-inset-bottom\)\s*\)/u);
  assert.match(await read("app/globals.css"), /html:has\(\.app-shell\)\s*\{\s*scroll-padding-bottom:\s*calc\(var\(--wx-phone-nav-height\)/u, "focus never lands behind the bar (WCAG 2.4.11)");
});

test("tenant screens keep the URL, icon, name and mailbox fixes from issue 565", async () => {
  const [app, home, connections, settings, mailbox, mailboxList] = await Promise.all(["app/WasalXApp.tsx", "app/Home.tsx", "app/Connections.tsx", "app/TenantSettings.tsx", "app/MailboxSettings.tsx", "app/email-setup/MailboxList.tsx"].map(read));
  for (const [name, source] of Object.entries({ app, home, connections })) assert.doesNotMatch(source, /\uff0b/u, `${name}: the fullwidth plus has no glyph in the app fonts`);
  // The Numbers page adds a number; the first step of Home's setup list has its own icon and a plain Connect button.
  assert.match(connections, /<MarketingIcon\s+name="plus"\s*\/>\s*<span\s+className="connect-number-action-label"\s*>/u, "Connect number uses the shared plus icon and its label");
  assert.match(home, /<Button onClick=\{onConnect\} variant="primary">\s*\{t\("home\.setup\.connectAction"\)\}\s*<\/Button>/u, "Home setup connects a number with the shared button");
  assert.match(app, /<b\s+dir="auto"\s+title=\{\s*user\.displayName\s*\}\s*>\s*\{\s*user\.displayName\s*\}\s*<\/b>/u, "the truncating name element takes its own direction and keeps the full name as its title");
  assert.match(settings, /id="workspace-slug"\s+dir="ltr"/u, "the short name reads left to right in Arabic too");
  for (const [source, key] of [[mailbox, "setupRequired"], [mailbox, "templateReview"], [mailboxList, "loading"]]) {
    assert.match(source, new RegExp(String.raw`<Card>\s*(?:\{loading \? \(\s*)?<p className="workspace-access-state"[^>]*>\s*\{t\("mailboxes\.${key}"\)\}`, "u"), `mailboxes.${key} sits in the padded muted body of a card`);
  }
  assert.match(mailboxList, /<EmptyNote icon="email" title=\{t\("mailboxes\.empty"\)\} \/>/u, "the empty state uses the shared padded note");
});

test("workspace settings keep the mailbox spacing fixes from issue 571", async () => {
  const mailbox = await read("app/email-setup/MailboxList.tsx");
  assert.match(mailbox, /if \(!rows\.length\)\s*return[\s\S]*?<EmptyNote[\s\S]*?<ul className=\{styles\.list\} role="list">/u, "an empty padded list leaves a blank band above the empty state");
});

test("ticket routing sync keeps its body on the card inset at body size (issue 596)", async () => {
  const [panel, css] = await Promise.all(["app/NativeRoutingSync.tsx", "app/NativeRoutingSync.module.css"].map(read));
  const body = panel.slice(panel.search(/<div\s+className=\{\s*styles\.body\s*\}\s*>/u), panel.lastIndexOf("</section>"));
  assert.match(panel, /<\/div>\s*<div\s+className=\{\s*styles\.body\s*\}\s*>\s*<div\s+role="status"\s*>/u, "the status, actions, policy text and editor sit in the padded body right after the heading");
  for (const part of ['role="status"', "styles.actions", "nativeRouting.defaults.description", "nativeRouting.defaults.count", "styles.editor"]) assert.ok(body.includes(part), `${part} is inside the padded body`);
  assert.match(css, /\.body \{[^}]*padding: var\(--wx-space-4\);[^}]*font-size: var\(--wx-font-size-2\);/u, "the body uses the card inset and the card text size");
});

test("Workflows and Client routing fields share one field style at body size (issue 597)", async () => {
  const [globals, routing, bot] = await Promise.all([read("app/globals.css"), readCustomersSource(), readBotsSource()]);
  const shared = globals.match(/\.bot-automation :where\(input,select,textarea\),\.routing-workspace :where\(input,select,textarea\)\{([^}]*)\}/u);
  assert.ok(shared, "Client routing fields join the Workflows field rule");
  assert.match(shared[1], /border:1px solid var\(--wx-color-border-field\);[^}]*background:var\(--surface\);[^}]*padding:var\(--wx-space-2\) var\(--wx-space-3\);font-size:var\(--wx-font-size-3\)$/u);
  for (const state of ["focus-visible", "user-invalid", "disabled"]) assert.ok(globals.includes(`.routing-workspace :where(input,select,textarea):${state}{`), `Client routing fields share the ${state} state`);
  assert.doesNotMatch(globals, /:where\(input,select(?:,textarea)?\)\{[^}]*font-size:var\(--wx-font-size-4\)/u, "no shared field rule uses the 16 px size");
  const workspaceStart = routing.search(/<div\s+className="routing-workspace"/u);
  assert.ok(workspaceStart >= 0 && workspaceStart < routing.search(/<RoutingSimulator\b/u), "the simulator renders inside the routing workspace");
  assert.match(bot, /<div\s+className="bot-automation"\s+dir=\{\s*direction\s*\}\s*>/u);
});

test("Shell, Cases and Settings keep the phone, tone and font fixes from issue 822", async () => {
  const [tokens, cases, globals] = await Promise.all(["app/design-system/tokens.css", "app/CaseLifecycle.module.css", "app/globals.css"].map(read));
  const arabic = tokens.match(/\[lang="ar"\] \{([^}]+)/u)[1];
  assert.match(arabic, /--wx-font-sans:\s+"Noto Sans Arabic",\s+var\(--font-geist-sans, "Geist Sans"\),\s+ui-sans-serif,\s+system-ui,\s+sans-serif;/u, "Latin text in Arabic pages uses Geist, not the system font");
  const resolved = cases.match(/\.resolved \{([^}]+)\}/u)[1];
  assert.match(resolved, /background: var\(--wx-hue-gray-soft\);\s*color: var\(--wx-hue-gray-text\);/u, "Closed uses the quiet gray status tag; violet is for interaction only");
  assert.doesNotMatch(resolved, /accent|violet/u);
  assert.doesNotMatch(globals, /\.settings-nav[^{]*\{display:grid/u, "no Settings menu grid on phones");
  assert.match(await read("app/Shell.module.css"), /\.tabs a \{[^}]*border-block-end: 2px solid transparent;[^}]*white-space: nowrap/u, "the section tabs are a one-line strip");
  assert.match(globals, /\.workspace-switcher b\{[^}]*overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/u, "a workspace name is one line ending in an ellipsis (issue 1014)");
  assert.match(await read("app/Shell.module.css"), /\.places em \{[^}]*min-inline-size:\s*1\.25rem;\s*block-size:\s*1\.25rem;/u, "a count is at least as wide as it is tall");
  assert.match(globals, /\.input-prefix\{display:flex;align-items:center;/u);
  assert.match(globals, /\.settings-fields \.input-prefix input\{height:34px;border:0\}/u, "the slug input has no border inside its group");
});

test("Client routing keeps code fields left-to-right, fields at the field height and card actions in one row (issue 820)", async () => {
  const [globals, routing, fixture] = await Promise.all([read("app/globals.css"), readCustomersSource(), read("lib/fixture-data.ts")]);
  const fields = 'input:not([type="checkbox"],[type="radio"],[type="file"]),select';
  const selector = `.bot-automation :where(${fields}),.routing-workspace :where(${fields}){`;
  const start = globals.indexOf(selector);
  assert.ok(start >= 0, "Workflows and Client routing single-line fields share one fixed-height rule");
  const fixed = globals.slice(start + selector.length, globals.indexOf("}", start));
  assert.match(fixed, /block-size:var\(--wx-control-height\)/u, "Arabic line height cannot grow a field past the control height");
  for (const marker of ["value={source.id}", "value={client.id}", "value={matcher.value}", 'value={matcher.namespace ?? ""}', "value={key}", 'name="identifier"', 'name="identifierNamespace"', 'type="email"', 'type="url"']) {
    const at = routing.indexOf(marker);
    assert.ok(at > 0, `${marker} is rendered`);
    const tag = routing.slice(routing.lastIndexOf("<input", at), routing.indexOf("/>", at));
    assert.ok(tag.includes('dir="ltr"'), `the ${marker} field sets dir="ltr"`);
  }
  for (const key of ["routing.editor.removeSource", "routing.editor.addSource", "routing.fields.add", "routing.editor.addMatch", "routing.editor.removeClient", "routing.editor.addClient"]) {
    const at = routing.indexOf(`{t("${key}")}`);
    const row = routing.slice(routing.lastIndexOf('<div className="wx-card-actions">', at), at);
    assert.ok(row.startsWith('<div className="wx-card-actions">') && row.split("<button").length === 2 && !row.includes("</div>"), `${key} sits in the shared card-actions row`);
  }
  assert.match(globals, /\.routing-editor-grid label>small\{[^}]*font-size:var\(--wx-font-size-2\)/u, "field notes use the 13 px detail size");
  assert.doesNotMatch(fixture, /Zammad owner ID/u, "the sample workspace does not name the help-desk provider");
});

test("no later rule gives block padding back to a select whose text must stay whole", async () => {
  const globals = (await read("app/globals.css")).replace(/\/\*[\s\S]*?\*\//gu, "");
  // For each `.group select` selector, the padding of its last rule wins: every one has the same specificity.
  const lastBlockPadding = new Map();
  for (const [, selectors, body] of globals.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    for (const selector of selectors.split(",").map((part) => part.trim()).filter((part) => /^\.[\w-]+ select$/u.test(part))) {
      for (const [, longhand, value] of body.matchAll(/(?:^|;)padding(-block)?:([^;]+)/gu)) lastBlockPadding.set(selector, longhand ? value : value.trim().split(/\s+/u)[0]);
    }
  }
  assert.ok(lastBlockPadding.has(".group-config-grid select") && lastBlockPadding.size >= 8, "the shared select groups are checked");
  assert.deepEqual([...lastBlockPadding].filter(([, value]) => value !== "0"), [], "block padding clips the text of a fixed-height select (#1769)");
});

test("record pages share one inset and tenant copy never names the internal safe-field idea (issue 1040)", async () => {
  const [globals, record, english, arabic] = await Promise.all(["app/globals.css", "app/RecordPage.module.css", "lib/i18n/messages/en/tenant.ts", "lib/i18n/messages/ar/tenant.ts"].map(read));
  assert.match(record, /\.head\.head \{[^}]*padding-inline-start: var\(--record-inset\);/u, "every record header uses the shared inset");
  for (const sheet of ["app/people/People.module.css", "app/Deliveries.module.css", "app/number/number.module.css", "app/groups/GroupSetup.module.css"]) assert.match(await read(sheet), /padding-inline(?:-start)?: var\(--record-inset\)/u, `${sheet}: the record body starts where its header does`);
  assert.match(globals, /\.group-drawer-loading\{[^}]*padding:var\(--wx-space-4\);/u, "a loading drawer body uses the same inset");
  assert.doesNotMatch(english, /:\s*"[^"]*\bsafe (?:issue|summary|evidence|request metadata|review metadata)\b/iu, "English tenant copy says what the operator sees, not the internal safe field");
  assert.doesNotMatch(arabic, /المشكلة الآمنة|ملخص آمن|الأدلة الآمنة|الوصفية الآمنة|المراجعة الآمنة/u, "Arabic tenant copy says what the operator sees, not the internal safe field");
});

test("dialogs stay within 520 px, form fields keep the control height and settings fieldsets draw no border (issue 1037)", async () => {
  const globals = await read("app/globals.css");
  const appFiles = (await appEntries()).map((path) => `app/${path.replaceAll("\\", "/")}`);
  const cssRules = (css) => [...css.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(([, selector, body]) => ({ selectors: selector.split(",").map((part) => part.trim()), body }));
  const sheets = new Map(await Promise.all(appFiles.filter((path) => path.endsWith(".css")).map(async (path) => [path, cssRules(await read(path))])));
  const globalSheets = [...sheets.keys()].filter((path) => !path.endsWith(".module.css"));
  // End of a JSX opening tag, skipping `>` inside quotes and {expressions} such as `=>`.
  const tagEnd = (source, start) => {
    let depth = 0, quote = "";
    for (let index = start; index < source.length; index++) {
      const char = source[index];
      if (quote) { if (char === quote) quote = ""; } else if (`"'\``.includes(char)) quote = char;
      else if (char === "{") depth++; else if (char === "}") depth--; else if (char === ">" && !depth) return index + 1;
    }
    return source.length;
  };
  // Every dialog surface: the class names on each <ModalDialog>, <dialog> or role="dialog"/"alertdialog" element, on its first child element, and on every "modal" className, in every app folder; CSS module names resolve to their own stylesheet.
  const dialogs = new Map();
  for (const path of appFiles.filter((file) => file.endsWith(".tsx"))) {
    const source = await read(path);
    const modules = new Map([...source.matchAll(/import (\w+) from "(\.[^"]+\.module\.css)"/gu)].map(([, name, file]) => [name, new URL(file, new URL(path, root)).href.slice(root.href.length)]));
    const starts = new Set([...source.matchAll(/<(?:ModalDialog|dialog)\b/gu)].map((match) => match.index));
    for (const match of source.matchAll(/role="(?:alert)?dialog"/gu)) starts.add(source.lastIndexOf("<", match.index));
    const tags = [...source.matchAll(/className=\{?["`]modal[\s"`]/gu)].map((match) => source.slice(match.index, tagEnd(source, match.index)));
    for (const start of starts) {
      const end = tagEnd(source, start), child = source.slice(end).match(/^\s*(?:\{[^<]*?)?(<\w[\s\S]*)/u)?.[1];
      tags.push(source.slice(start, end), child ? child.slice(0, tagEnd(child, 0)) : "");
    }
    for (const tag of tags) {
      for (const [, plain, template, expression] of tag.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\}|\{([^`{}]*)\})/gu)) {
        // Static class text, every string literal in the expression (so `${open ? "a" : ""}` and `open && "a"` count) and every CSS module reference.
        const code = expression ?? [...(template ?? "").matchAll(/\$\{([^}]*)\}/gu)].map(([, inner]) => inner).join(" ");
        const literals = [...code.matchAll(/"([^"]*)"|'([^']*)'/gu)].map(([, double, single]) => double ?? single);
        const references = [...code.replace(/"[^"]*"|'[^']*'/gu, " ").matchAll(/\b\w+\.\w+\b/gu)].map(([reference]) => reference);
        const tokens = [...[plain ?? (template ?? "").replace(/\$\{[^}]*\}/gu, " "), ...literals].join(" ").split(/\s+/u).filter(Boolean), ...references];
        for (const token of tokens) {
          const [sheet, name] = token.includes(".") ? token.split(".") : [undefined, token];
          const files = sheet ? [modules.get(sheet)] : globalSheets;
          assert.ok(files.every(Boolean), `${path}: ${token} names an imported CSS module`);
          dialogs.set(`${files.length === 1 ? files[0] : "global"}:${name}`, { name, files });
        }
      }
    }
  }
  // The named wide exceptions in DESIGN.md (Dialog): the two-pane rule history editor and the privacy record-detail reader.
  for (const name of ["rule-governance-dialog", "privacy-detail-dialog"]) assert.ok(dialogs.delete(`global:${name}`), `.${name} is no longer a dialog; update DESIGN.md and this list together`);
  // A record page fills the window beside the menu and is a dialog only for its address, focus and Escape (DESIGN.md, Record page).
  assert.match(await read("app/RecordPage.module.css"), /\.sheet > \* \{[^}]*max-inline-size: calc\(var\(--wx-content-max\) \+ 2 \* var\(--wx-space-8\)\);/u, "a record is never wider than the other pages");
  // Backdrops are full-screen layers, and the operators' console keeps side sheets with their own width rule, not Dialogs.
  for (const [key, { name }] of dialogs) if (/(?:drawer|backdrop)$/iu.test(name)) dialogs.delete(key);
  for (const key of ["global:team-dialog", "global:privacy-dialog", "global:privacy-confirm-dialog", "app/conversation/NewConversation.module.css:dialog", "global:wx-group-modal", "app/platform/PlatformConsole.module.css:dialog", "app/CaseLifecycle.module.css:dialog"]) assert.ok(dialogs.has(key), `${key} is checked`);
  for (const { name, files } of dialogs.values()) {
    for (const file of files) {
      // Rules whose subject (last compound selector) carries the class, such as `.x`, `.modal.x` or `.x[open]`.
      for (const { body } of sheets.get(file).filter((rule) => rule.selectors.some((selector) => new RegExp(`\\.${name}(?![\\w-])`, "u").test(selector.split(/[\s>+~]+/u).at(-1))))) {
        for (const [, property, declared] of body.matchAll(/(?:^|;)\s*((?:min-|max-)?(?:width|inline-size))\s*:([^;]*)/gu)) {
          const value = declared.replace(/!important/u, "").trim();
          // The largest px, rem or em length anywhere in the value, at any depth inside min(), max(), clamp() and calc(), bounds the dialog.
          const lengths = [...value.matchAll(/(?<![\w.-])(\d*\.?\d+)(px|rem|em)\b/gu)].map(([, number, unit]) => Number(number) * (unit === "px" ? 1 : 16));
          // Fail closed: after the lengths, percentages, min(), calc(), clamp() and operators, only auto, fit-content or none may remain; max(), vw, ch, var() and anything else fails.
          assert.ok(/^(?:auto|fit-content|none)?$/u.test(value.replace(/(?<![\w.-])\d*\.?\d+(?:px|rem|em|%)?|\b(?:min|calc|clamp)\(|[()+\-*/,\s]/gu, "")), `.${name} in ${file} has ${property}: ${value}, a width the 520 px Dialog check cannot read`);
          const px = Math.max(0, ...lengths);
          assert.ok(px <= 520, `.${name} in ${file} has ${property}: ${value} (${px} px), past the 520 px Dialog width`);
        }
      }
    }
  }
  const fields = 'input:not([type="checkbox"],[type="radio"],[type="file"],[type="hidden"]),select';
  assert.ok(globals.includes(`:where(.modal,.wx-group-modal,.meta-group-form,.meta-credential-grid,.privacy-policy-fields) :where(${fields}){block-size:var(--wx-control-height)}`), "dialog, settings and privacy policy fields share one fixed-height rule, so Arabic line height cannot grow them");
  assert.ok(sheets.get("app/platform/PlatformConsole.module.css").some((rule) => rule.selectors.join(",") === `.dialog .formGrid :is(${fields})` && /block-size:var\(--wx-control-height\)/u.test(rule.body)), "platform console dialog fields keep the control height, so Arabic line height cannot grow them");
  const costRules = cssRules(await read("app/MetaCostUsage.module.css"));
  for (const selector of [".filters select", ".fieldset select"]) {
    assert.ok(costRules.some((rule) => rule.selectors.includes(selector) && /block-size:var\(--wx-control-height\)/u.test(rule.body)), `Meta cost ${selector} keeps the control height, so Arabic line height cannot grow it`);
  }
  // Card groups (bot editor cards, .provider-options, .settings-role-grid) keep their border and are not listed.
  for (const [file, selector] of [["app/globals.css", ".meta-template-preparation fieldset"], ["app/MetaCostUsage.module.css", ".fieldset"], ["app/platform/PlatformConsole.module.css", ".routingFields"], ["app/platform/PlatformConsole.module.css", ".routingFields fieldset"], ["app/NativeRoutingSync.module.css", ".policy"]]) {
    const bodies = cssRules(await read(file)).filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.body);
    assert.ok(bodies.length, `${file} styles ${selector}`);
    for (const body of bodies) assert.doesNotMatch(body, /border:\s*1px/u, `${selector} in ${file} draws no border; its legend is a title above the fields`);
    assert.ok(bodies.some((body) => /border:\s*0/u.test(body)), `${selector} in ${file} removes the browser fieldset border`);
  }
  const [people, adminPages] = await Promise.all(["app/teams/TeamPeople.tsx", "app/teams/AdminPages.module.css"].map(read));
  assert.match(people, /<SectionHead[\s\S]*?id="team-grants-heading"/u, "People uses the shared section heading");
  for (const selector of [/\.form > fieldset,\s*\.plainSet \{([^}]*)\}/u, /\.exact \{([^}]*)\}/u]) assert.match(adminPages.match(selector)?.[1] ?? "", /border: 0;/u, "team and email fieldsets draw no browser border");
  assert.match(globals, /\.panel-heading :is\(h2,h3\)\{/u, "panel headings share one title size");
});

test("List-pane filter fields keep the control height in Arabic (issue 1133)", async () => {
  // Every list-pane filter bar's single-line field rule; a new filter bar joins this list.
  const rules = [
    ["app/conversation/ConversationList.module.css", ".search input,.field select"],
    ["app/cases/cases.module.css", ".search"],
    ["app/globals.css", ".search"],
    ["app/globals.css", ".filter-select select"],
    ["app/platform/PlatformConsole.module.css", ".toolbar input,.toolbar select"],
    ["app/MetaCostUsage.module.css", ".filters input,.filters select"],
  ];
  for (const [path, selector] of rules) {
    const css = (await read(path)).replace(/\s*([,{}])\s*/gu, "$1").replace(/\s+/gu, " ");
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const bodies = [...css.matchAll(new RegExp(`(?:^|\\})${escaped}\\{([^}]*)\\}`, "gu"))].map((match) => match[1]);
    assert.ok(bodies.length, `${path} has a ${selector} rule`);
    assert.ok(bodies.some((body) => /(?:^|;) ?block-size: ?var\(--wx-control-height(?:-touch)?\)/u.test(body)), `${path} ${selector} has a fixed block size equal to a control height, so Arabic line height cannot grow it`);
  }
});

test("directional marks mirror in right-to-left, destructive actions are danger buttons and a not-verified note takes the warning tone (issue 1039)", async () => {
  const [globals, status] = await Promise.all(["app/globals.css", "app/NativeAccountStatus.tsx"].map(read));
  const files = (await appEntries()).map((file) => `app/${file.replaceAll("\\", "/")}`).filter((path) => path.endsWith(".tsx") && !path.includes(".stories."));
  assert.match(globals, /\[dir="rtl"\] \.mirror-rtl\{transform:scaleX\(-1\)\}/u, "one shared rule mirrors direction-bearing marks");
  for (const path of files) {
    const source = await read(path);
    for (const match of source.matchAll(/[↗↖↘↙→←⇢⇠]/gu)) {
      const tag = source.slice(source.lastIndexOf("<", match.index), match.index);
      assert.match(tag, /mirror-rtl/u, `${path}: the ${match[0]} mark sits in a .mirror-rtl element`);
    }
    assert.doesNotMatch(source, /className="text-button danger-text"/u, `${path}: a destructive action uses the danger button, not red text`);
  }
  assert.match(status, /UNVERIFIED: "warning"/u, "a not-verified ticket account note takes the warning tone");
});

test("the platform console keeps the primary, full-value, heading and Arabic tracking fixes from issue 1013", async () => {
  const css = await read("app/platform/PlatformConsole.module.css");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(([, selector, body]) => ({ selectors: selector.trim().split(",").map((part) => part.trim()), body }));
  const rule = (selector) => rules.filter((entry) => entry.selectors.includes(selector)).map((entry) => entry.body).join(";");
  assert.match(rule(".primaryButton"), /border-color:var\(--wx-color-accent-solid\);background:var\(--wx-color-accent-solid\);color:var\(--wx-color-on-solid\)(?:;|$)/u, "primary actions use the violet primary");
  assert.match(rule(".primaryButton:hover"), /border-color:var\(--wx-color-accent-solid-hover\);background:var\(--wx-color-accent-solid-hover\)(?:;|$)/u, "primary actions use the violet hover");
  assert.doesNotMatch(css, /background:var\(--wx-color-text\)/u, "no action uses the old text-colour fill");
  assert.doesNotMatch(css, /text-overflow:ellipsis/u, "no value is clipped; long values wrap");
  for (const selector of [".workerKey", ".operatorCard b", ".workerList small", ".pageHeader h1"]) assert.match(rule(selector), /overflow-wrap:anywhere/u, `${selector} wraps so the whole value shows`);
  assert.match(rule(".pageHeader h1"), /font-size:var\(--wx-font-size-6\)/u, "the page heading uses the page-heading size");
  assert.ok(rules.filter((entry) => entry.selectors.some((selector) => /\bh[1-3]$/u.test(selector))).every((entry) => !/font-size:var\(--wx-font-size-[7-9]\)/u.test(entry.body)), "no heading exceeds the page-heading size");
  assert.doesNotMatch(css, /letter-spacing:(?!normal)/u, "nothing is tracked, so Arabic needs no reset");
});

test("fixed-height selects zero block padding, circular marks stay non-shrinking, GroupInvite keeps desktop sizing and aria-disabled styling, and radius tokens stay defined (issue 214)", async () => {
  const [tokens, globals, groupInbox, ticketInbox, metaCost, platformConsole, caseLifecycle, primitives] = await Promise.all([
    "app/design-system/tokens.css",
    "app/globals.css",
    "app/GroupInbox.css",
    "app/TicketInbox.css",
    "app/MetaCostUsage.module.css",
    "app/platform/PlatformConsole.module.css",
    "app/CaseLifecycle.module.css",
    "app/design-system/primitives.css",
  ].map(read));
  const parseRules = (css) => [...css.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(([, selector, body]) => ({
    selectors: selector.split(",").map((part) => part.trim()),
    body: body.trim(),
  }));
  const sheets = new Map([
    ["app/globals.css", parseRules(globals)],
    ["app/GroupInbox.css", parseRules(groupInbox)],
    ["app/TicketInbox.css", parseRules(ticketInbox)],
    ["app/MetaCostUsage.module.css", parseRules(metaCost)],
    ["app/platform/PlatformConsole.module.css", parseRules(platformConsole)],
    ["app/CaseLifecycle.module.css", parseRules(caseLifecycle)],
    ["app/design-system/primitives.css", parseRules(primitives)],
  ]);

  const fixedHeightSelects = [
    ["app/globals.css", ".modal select"],
    ["app/globals.css", ".meta-group-form select"],
    ["app/globals.css", ".group-config-grid select"],
    ["app/globals.css", ".review-reprocess-form select"],
    ["app/globals.css", ".review-resolution select"],
    ["app/globals.css", ".settings-fields select"],
    ["app/globals.css", ".team-dialog-grid select"],
    ["app/globals.css", ".audit-export-fields select"],
    ["app/globals.css", ".rule-compare-selectors select"],
    ["app/globals.css", ".privacy-policy-fields select"],
    ["app/globals.css", ".privacy-dialog-fields select"],
    ["app/globals.css", ".data-credential-form select"],
    ["app/GroupInbox.css", ".wx-group-modal select"],
    ["app/MetaCostUsage.module.css", ".fieldset select"],
    ["app/platform/PlatformConsole.module.css", ".dialog .formGrid select"],
  ];
  for (const [path, selector] of fixedHeightSelects) {
    assert.ok(
      sheets.get(path).some((rule) => rule.selectors.includes(selector) && /(?:^|;)\s*padding-block\s*:\s*0(?:\s*;|\s*$)/u.test(rule.body)),
      `${path}: ${selector} must zero padding-block so Arabic text is not clipped`,
    );
  }

  const newConversation = await read("app/conversation/NewConversation.module.css");
  assert.match(newConversation, /\.field :is\(input, select\) \{\s*block-size: var\(--wx-control-height-touch\);\s*padding-block: 0;/u, "new conversation selects zero padding-block so Arabic text is not clipped");

  const circularMarks = [
    ["app/globals.css", ".settings-load-error>span"],
    ["app/globals.css", ".rule-readiness>span"],
    ["app/globals.css", ".status i"],
    ["app/platform/PlatformConsole.module.css", ".steps li>i"],
    ["app/design-system/primitives.css", ".wx-spinner"],
    ["app/design-system/primitives.css", ".wx-status::before"],
    ["app/design-system/primitives.css", ".wx-state-icon"],
  ];
  for (const [path, selector] of circularMarks) {
    assert.ok(
      sheets.get(path).some((rule) => rule.selectors.includes(selector) && /(?:^|;)\s*flex\s*:\s*(?:none|0 0 auto)(?:\s*;|\s*$)/u.test(rule.body)),
      `${path}: circular mark ${selector} must declare flex: none or flex: 0 0 auto`,
    );
  }
  assert.doesNotMatch(globals, /\.connection-detail-section \.setting-row>\.switch\{flex:none\}/u, "redundant switch flex override stays removed because .switch already sets flex:0 0 auto");

  const withoutCoarse = globals.replace(/@media\s*\(any-pointer\s*:\s*coarse\)\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gu, "");
  assert.doesNotMatch(withoutCoarse, /\.group-invite[^{]*\{[^}]*44px/u, "GroupInvite must not force 44 px controls outside @media (any-pointer: coarse)");
  assert.match(globals, /@media\s*\(any-pointer\s*:\s*coarse\)\s*\{[^{}]*\.group-invite :is\(button,\s*input\)\s*\{[^}]*min-block-size\s*:\s*44px/u, "GroupInvite keeps 44 px touch targets on coarse pointers");
  assert.ok(
    sheets.get("app/globals.css").some((rule) => rule.selectors.includes(".group-invite button") && /min-block-size\s*:\s*var\(--wx-control-height\)/u.test(rule.body)),
    "GroupInvite desktop buttons use --wx-control-height",
  );
  assert.ok(
    sheets.get("app/globals.css").some((rule) => rule.selectors.includes(".group-invite input") && /block-size\s*:\s*var\(--wx-control-height\)/u.test(rule.body) && /font-family\s*:\s*var\(--font-mono\)/u.test(rule.body)),
    "GroupInvite URL input uses --wx-control-height and --font-mono",
  );
  assert.ok(
    sheets.get("app/globals.css").some((rule) => rule.selectors.includes('.button[aria-disabled="true"]') && /cursor\s*:\s*not-allowed/u.test(rule.body) && /opacity\s*:/u.test(rule.body)),
    'app/globals.css styles .button[aria-disabled="true"] to match disabled buttons',
  );
  assert.ok(
    sheets.get("app/design-system/primitives.css").some((rule) => rule.selectors.includes('.wx-button[aria-disabled="true"]') && /cursor\s*:\s*not-allowed/u.test(rule.body) && /opacity\s*:/u.test(rule.body)),
    'app/design-system/primitives.css styles .wx-button[aria-disabled="true"] to match disabled buttons',
  );

  for (const file of await appEntries()) {
    const path = `app/${file.replaceAll("\\", "/")}`;
    if (!path.endsWith(".css") || path === "app/design-system/tokens.css") continue;
    const css = (await read(path)).replace(/\/\*[\s\S]*?\*\//gu, "");
    assert.deepEqual(
      [...css.matchAll(/--wx-radius-[\w-]+/gu)].map((match) => match[0]).filter((token) => !tokens.includes(`${token}:`)),
      [],
      `${path}: radius tokens must be defined in tokens.css`,
    );
  }
  assert.ok(
    sheets.get("app/MetaCostUsage.module.css").some((rule) => rule.selectors.includes(".section") && /border-radius\s*:\s*var\(--wx-radius-panel\)/u.test(rule.body)),
    "MetaCostUsage .section uses --wx-radius-panel",
  );
  for (const selector of [".filters input", ".filters select", ".section button", ".fieldset select"]) {
    assert.ok(
      sheets.get("app/MetaCostUsage.module.css").some((rule) => rule.selectors.includes(selector) && /border-radius\s*:\s*var\(--wx-radius-control\)/u.test(rule.body)),
      `MetaCostUsage ${selector} uses --wx-radius-control`,
    );
  }
});

test("mobile form grids avoid RTL overflow, disclosures share focus rings, switches stay visible in forced colors, and targets meet WCAG 2.5.8 (issues 1252-1255)", async () => {
  const [primitives, globals, metaSignup, platformConsole] = await Promise.all([
    "app/design-system/primitives.css",
    "app/globals.css",
    "app/MetaSignup.module.css",
    "app/platform/PlatformConsole.module.css",
  ].map(read));

  // #1252: mobile single-column form grids use minmax(0, 1fr) and allow fieldsets/rows to shrink without RTL overflow.
  assert.match(globals, /\.bot-form-grid>\*,\.bot-form-grid fieldset,\.bot-form-grid fieldset>div\{min-inline-size:0;max-inline-size:100%\}/u);
  assert.match(globals, /\.bot-form-grid fieldset>legend\{max-inline-size:100%;overflow-wrap:anywhere\}/u);
  assert.match(globals, /\.bot-form-grid,\.bot-node-fields,\.bot-choice-row,\.bot-action-inputs>div\{grid-template-columns:minmax\(0,1fr\)\}/u);
  assert.match(globals, /\.routing-simulator-fields,\.routing-editor-grid,\.routing-source-list dl\{grid-template-columns:minmax\(0,1fr\)\}/u);
  assert.match(globals, /\.rule-command-input>\*\{min-inline-size:0\}\n@media\(max-width:640px\)\{\.rule-command-input\{grid-template-columns:minmax\(0,1fr\)\}/u);
  assert.match(globals, /\.settings-fields\{grid-template-columns:minmax\(0,1fr\);/u);
  assert.match(globals, /\.privacy-policy-fields,\.privacy-dialog-fields,\.privacy-confirm-facts,\.privacy-detail-facts,\.privacy-detail-summary dl\{grid-template-columns:minmax\(0,1fr\)\}/u);
  assert.match(platformConsole, /\.formGrid,\.usageSummary,\.detailGrid\s*\{grid-template-columns:\s*minmax\(0,1fr\)[;}]/u);

  // #1253: <summary>, links, and focusable targets share the 2 px accent and Highlight :focus-visible ring in primitives.css.
  assert.match(primitives, /:where\(a\[href\], summary, \[tabindex\]:not\(\[tabindex="-1"\]\)\):focus-visible,\s*:where\(button, input, select, textarea\):focus-visible\s*\{\s*outline:\s*2px solid var\(--wx-color-accent\);\s*outline-offset:\s*2px;\s*\}/u);
  assert.match(primitives, /@media \(forced-colors: active\)\s*\{\s*:where\(a\[href\], summary, \[tabindex\]:not\(\[tabindex="-1"\]\)\):focus-visible,\s*:where\(button, input, select, textarea\):focus-visible\s*\{\s*outline:\s*2px solid Highlight;\s*outline-offset:\s*2px;\s*\}/u);

  // #1254: .switch track, thumb, checked, disabled and focus states stay visible in forced-colors mode, and drawn radios revert cleanly.
  const forcedGlobals = [...globals.matchAll(/^@media\(forced-colors:active\)\{(.*)\}$/gmu)].at(-1)?.[1] ?? "";
  assert.ok(forcedGlobals, "app/globals.css defines a forced-colors block for switches and disclosure focus");
  assert.match(forcedGlobals, /\.switch\s*\{[^}]*forced-color-adjust:\s*none;[^}]*border:\s*1px solid ButtonBorder;[^}]*background:\s*Canvas[;}]/u);
  assert.match(forcedGlobals, /\.switch span\s*\{[^}]*border:\s*1px solid ButtonText;[^}]*background:\s*ButtonText[;}]/u);
  assert.match(forcedGlobals, /\.switch\.on\s*\{[^}]*border-color:\s*Highlight;[^}]*background:\s*Highlight[;}]/u);
  assert.match(forcedGlobals, /\.switch\.on span\s*\{[^}]*border-color:\s*HighlightText;[^}]*background:\s*HighlightText[;}]/u);
  assert.match(forcedGlobals, /\.switch:disabled\s*\{[^}]*border-color:\s*GrayText[;}]/u);
  assert.match(forcedGlobals, /\.switch:focus-visible,\s*\.workspace-select summary:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight[;}]/u);
  assert.match(metaSignup, /@media \(forced-colors: active\)\s*\{\s*\.choice input\[type="radio"\]\s*\{\s*appearance:\s*auto;\s*\}\s*\}/u);

  // #1255: WCAG 2.5.8 >= 24x24 px desktop target floor (and coarse-pointer 44 px rules) for disclosures and modal close buttons.
  assert.match(primitives, /:where\(summary\)\s*\{\s*min-inline-size:\s*24px;\s*min-block-size:\s*24px;\s*\}/u);
  assert.match(globals, /\.routing-raw summary\{[^}]*min-inline-size:24px;min-block-size:24px;padding-block:var\(--wx-space-1\)/u);
  // A bot conversation row opens from one 44 px button instead of a disclosure.
  assert.match(await read("app/bots/bots.module.css"), /\.open \{[^}]*inline-size: var\(--wx-control-height-touch\);\s*block-size: var\(--wx-control-height-touch\);/u);
  assert.match(globals, /\.modal-head>button\{min-inline-size:24px;min-block-size:24px;flex:0 0 auto;/u);
  assert.match(globals, /\.toast-dismiss\{min-inline-size:24px;min-block-size:24px;/u);
  assert.match(globals, /@media\(any-pointer:coarse\)\{:is\(button:not\(\.switch\),[^}]*,summary\)\{min-block-size:44px\}/u);
  // #1488: every button and disclosure, not a list of classes, is at least 44 px wide on coarse pointers.
  assert.match(globals, /@media\(any-pointer:coarse\)\{:is\(button:not\(\.switch\),[^}]*,summary\)\{min-block-size:44px\}:is\(button:not\(\.switch\),summary,[^}]*\)\{min-inline-size:44px\}/u);
  const shell = await read("app/Shell.module.css");
  assert.match(shell, /\.tools > button,\s*\.tools :global\(\.notification\) \{[^}]*inline-size:\s*2\.75rem;\s*block-size:\s*2\.75rem;/u, "search, notifications and account are 44 x 44");
  assert.match(shell, /\.placeIcon \{[^}]*inline-size:\s*2\.75rem;\s*block-size:\s*var\(--wx-control-height\)/u);
  assert.match(platformConsole, /\.dialog header>button,\.drawer header>button\s*\{min-inline-size:\s*24px;\s*min-block-size:\s*24px;\s*flex:\s*0 0 auto[;}]/u);
});

// #1497: a link styled as a button gets the same target as a button. It lays out as a box, so its minimum sizes apply in a
// block flow, and plain `.button` is in the coarse-pointer 44 px height list alongside `button`.
test("link buttons lay out as boxes and keep the coarse-pointer 44 px height", async () => {
  const [globals, primitives] = await Promise.all([read("app/globals.css"), read("app/design-system/primitives.css")]);
  const coarseHeight = globals.match(/@media\(any-pointer:coarse\)\{:is\((button:not\(\.switch\),[^{]*)\)\{min-block-size:44px\}/u);
  assert.ok(coarseHeight, "globals.css keeps the shared coarse-pointer 44 px height rule");
  assert.match(coarseHeight[1], /(?:^|,)\.button(?:,|$)/u, "plain .button, not only .button.small, gets the 44 px touch height");
  assert.match(globals, /:where\(a\.button\)\{display:inline-flex;align-items:center;justify-content:center\}/u);
  assert.match(primitives, /\.wx-button\s*\{\s*display:\s*inline-flex;/u);
  assert.match(primitives, /@media \(any-pointer: coarse\)\s*\{\s*\.wx-button\s*\{\s*min-block-size:\s*44px;\s*\}\s*\}/u);
});

// #1497: pages outside the app shells follow the stored or system theme through BoundaryThemeScope. Only public pages
// (invitations and the privacy deletion status) keep a fixed light theme.
test("no page outside the public site hard-codes its theme", async () => {
  const publicLightPages = new Set(["app/invitations/InvitationShell.tsx", "app/privacy/meta-deletion/MetaDeletionStatus.tsx"]);
  const sources = (await appEntries())
    .filter((path) => /\.tsx$/u.test(path) && !/\.stories\.tsx$/u.test(path))
    .map((path) => `app/${path.replaceAll("\\", "/")}`);
  const fixed = [];
  for (const path of sources) {
    const source = await readFile(new URL(path, root), "utf8");
    for (const match of source.matchAll(/className=\{?["`][^"`]*\btheme-(?:dark|light)\b[^"`]*["`]/gu)) fixed.push(`${path}: ${match[0]}`);
  }
  assert.deepEqual(fixed.filter((entry) => !publicLightPages.has(entry.split(":")[0])), []);
  assert.equal(fixed.length, publicLightPages.size, "each public light page keeps its one fixed theme");

  const [accessDenied, application, notFound] = await Promise.all(["app/app/page.tsx", "app/WasalXApp.tsx", "app/not-found.tsx"].map((path) => readFile(new URL(path, root), "utf8")));
  // The access-denied and role-unavailable pages share the session-expired page's markup, whose sign-in link the
  // application journeys measure on a touch phone (tests/e2e/slice-three-access.fixture.ts).
  for (const [name, source] of [["access denied", accessDenied], ["role unavailable", application]]) {
    assert.match(source, /<BoundaryThemeScope className="portal-session-expired" lang=\{locale\} dir=\{[^}]+\}>\s*<section role="alert"[^>]*>[\s\S]*?<a className="button primary" href="\/auth\/login\?prompt=login&return_to=\/app">/u, name);
  }
  assert.match(application, /<main className=\{`portal-session-expired theme-\$\{theme\}`\}[^>]*>\s*<section[^>]*>[\s\S]*?<a className="button primary" href=/u);
  assert.match(notFound, /<BoundaryThemeScope\s+className=\{`wx-design-system \$\{styles\.page\}`\}\s*>/u);

  // The server and the client take the scope's surface from the same request path, so its first paint is the theme that
  // hydration keeps; no caller can name a surface that differs from its route. The public surface stays light, like the public site.
  const boundary = await readFile(new URL("app/boundary-router.ts", root), "utf8");
  assert.match(boundary, /useBoundaryPreferences\(\s*recoverySurface\(usePathname\(\)\),?\s*\)/u);
  assert.match(boundary, /className: `theme-\$\{surface === "public" \? "light" : theme\} \$\{className\}`/u);
  for (const path of sources) {
    const source = await readFile(new URL(path, root), "utf8");
    assert.doesNotMatch(source, /<BoundaryThemeScope\b[^>]*\bsurface=/u, `${path}: BoundaryThemeScope takes its surface from the path`);
  }
});

test("active tabs, navigation items and selected controls remain distinguishable with distinct focus rings in forced colors (issue 214)", async () => {
  const [globals, platformConsole, groupInbox, supportTeams, marketing] = await Promise.all([
    "app/globals.css",
    "app/platform/PlatformConsole.module.css",
    "app/GroupInbox.css",
    "app/teams/AdminPages.module.css",
    "app/marketing.css",
  ].map(read));

  const forcedBlock = (css, label) => {
    const block = [...css.matchAll(/@media \(forced-colors: active\)\s*\{([\s\S]*?)\n\}|^@media\(forced-colors:active\)\{(.*)\}$/gmu)].map((match) => match[1] ?? match[2]).join("\n");
    assert.ok(block, `${label} defines a @media (forced-colors: active) block`);
    return block;
  };

  const forcedGlobals = forcedBlock(globals, "app/globals.css");
  assert.match(forcedGlobals, /\.tabs button\s*\{border-block-end-color:\s*transparent;\s*padding-inline:\s*var\(--wx-space-2\)\}/u);
  const activeRule = forcedGlobals.match(/([^{}]+)\{forced-color-adjust:\s*none;\s*border:\s*1px solid Highlight;\s*background:\s*Highlight;\s*color:\s*HighlightText\}/u)?.[1] ?? "";
  for (const selector of [
    '.tabs button:is(.active,[aria-selected="true"],[aria-pressed="true"])',
    '.connection-detail-auth-methods .button[aria-pressed="true"]',
    '.workspace-options button[aria-current="true"]',
    '.routing-combobox-options>button[aria-selected="true"]',
    '.bot-version-list>div:last-child>button:is(.selected,[aria-pressed="true"])',
  ]) {
    assert.ok(activeRule.includes(selector), `app/globals.css forced-colors active rule includes ${selector}`);
  }
  assert.match(forcedGlobals, /\.tabs button:is\(\.active,\s*\[aria-selected="true"\],\s*\[aria-pressed="true"\]\)\s*\{border-block-end:\s*2px solid Highlight\}/u);
  assert.match(forcedGlobals, /\.tabs button:is\(\.active,\s*\[aria-selected="true"\],\s*\[aria-pressed="true"\]\):focus-visible[^{]*\{outline:\s*2px solid HighlightText;\s*outline-offset:\s*-4px\}/u);

  const forcedShell = forcedBlock(await read("app/Shell.module.css"), "app/Shell.module.css");
  assert.match(forcedShell, /\.places a\[aria-current="page"\],\s*\.tabs a\[aria-current="page"\],\s*\.settingsLinks a\[aria-current="page"\]\s*\{\s*border:\s*1px solid Highlight;\s*background:\s*Highlight;\s*color:\s*HighlightText;\s*forced-color-adjust:\s*none;/u);
  assert.match(forcedShell, /\.places a\[aria-current="page"\] em\s*\{\s*border:\s*1px solid HighlightText;\s*background:\s*Highlight;\s*color:\s*HighlightText;/u);
  assert.match(forcedShell, /\.places a\[aria-current="page"\]:focus-visible,\s*\.tabs a\[aria-current="page"\]:focus-visible,\s*\.settingsLinks a\[aria-current="page"\]:focus-visible\s*\{\s*outline:\s*2px solid HighlightText;\s*outline-offset:\s*-4px;/u);

  const forcedPlatform = forcedBlock(platformConsole, "app/platform/PlatformConsole.module.css");
  assert.match(forcedPlatform, /\.navigation a\[aria-current="page"\]\s*\{forced-color-adjust:\s*none;\s*border:\s*1px solid Highlight;\s*background:\s*Highlight;\s*color:\s*HighlightText\}/u);
  assert.match(forcedPlatform, /\.navigation a\[aria-current="page"\]:focus-visible\s*\{outline:\s*2px solid Highlight;\s*outline-offset:\s*2px\}/u);

  const forcedGroupInbox = forcedBlock(groupInbox, "app/GroupInbox.css");
  assert.match(forcedGroupInbox, /\.wx-group-mentions li\[aria-selected="true"\]\s*\{\s*forced-color-adjust:\s*none;\s*background:\s*Highlight;\s*color:\s*HighlightText;\s*\}/u);
  assert.match(forcedGroupInbox, /\.wx-group-mentions li\[aria-selected="true"\] small\s*\{\s*color:\s*HighlightText;\s*\}/u);
  assert.match(forcedGroupInbox, /\.wx-group-messages > li\[data-source-target="true"\]\s*\{\s*outline:\s*2px solid Highlight;\s*outline-offset:\s*2px;\s*\}/u);

  const forcedSupportTeams = forcedBlock(supportTeams, "app/teams/AdminPages.module.css");
  assert.match(forcedSupportTeams, /\.switch\[aria-checked="true"\] > span\s*\{\s*forced-color-adjust:\s*none;\s*background:\s*Highlight;\s*\}/u);
  assert.match(forcedSupportTeams, /\.switch\[aria-checked="true"\] > span::before\s*\{\s*background:\s*HighlightText;\s*\}/u);
  assert.match(supportTeams, /\.name:focus-visible::after\s*\{[^}]*outline:\s*2px solid var\(--accent\);/u);

  const forcedMarketing = forcedBlock(marketing, "app/marketing.css");
  assert.match(forcedMarketing, /\.inbox-row\[aria-pressed="true"\]\s*\{border-color:\s*Highlight\}/u);
  assert.match(forcedMarketing, /\.inbox-status\s*\{border:\s*1px solid CanvasText\}/u);
  assert.match(forcedMarketing, /\.inbox-views button\s*\{border-block-end-color:\s*transparent\}/u);
  assert.match(forcedMarketing, /\.inbox-views button\[aria-pressed="true"\],\s*\.inbox-sender-switch button\[aria-pressed="true"\],\s*\.inbox-related-filters button\[aria-pressed="true"\]\s*\{forced-color-adjust:\s*none;\s*border:\s*1px solid Highlight;\s*background:\s*Highlight;\s*color:\s*HighlightText\}/u);
  assert.match(forcedMarketing, /:is\(\.inbox-views,\s*\.inbox-sender-switch,\s*\.inbox-related-filters\) button\[aria-pressed="true"\]:focus-visible\s*\{outline:\s*2px solid HighlightText;\s*outline-offset:\s*-4px\}/u);
});

test("Slice 2 connections and Meta panels keep live-region, control sizing, Arabic digits, forced-colors, RTL and ARIA invariants (issue 214)", async () => {
  const [
    metaSignup,
    metaSignupCss,
    metaCoexistence,
    metaCoexistenceCss,
    metaRouting,
    metaRoutingCss,
    metaLegacy,
    metaTemplate,
    metaPayment,
    metaTransition,
    metaCostUsage,
    metaCostStatements,
    connectionDetail,
    appShell,
    connectionsView,
    globals,
    enTenant,
    arTenant,
  ] = await Promise.all([
    "app/MetaSignup.tsx",
    "app/MetaSignup.module.css",
    "app/MetaCoexistence.tsx",
    "app/MetaCoexistence.module.css",
    "app/MetaRouting.tsx",
    "app/MetaRouting.module.css",
    "app/MetaLegacyMigration.tsx",
    "app/MetaTemplatePreparation.tsx",
    "app/MetaCustomerPaymentPolicy.tsx",
    "app/MetaAccountTransitionPreview.tsx",
    "app/MetaCostUsage.tsx",
    "app/MetaCostStatements.tsx",
    "app/ConnectionDetail.tsx",
    "app/WasalXApp.tsx",
    "app/Connections.tsx",
    "app/globals.css",
    "lib/i18n/messages/en/tenant.ts",
    "lib/i18n/messages/ar/tenant.ts",
  ].map(read));

  // H1: Live regions and their ancestors must not set aria-busy (leaf busy buttons are permitted per DESIGN.md / #1529).
  for (const [name, source] of [
    ["app/MetaSignup.tsx", metaSignup],
    ["app/MetaCoexistence.tsx", metaCoexistence],
    ["app/MetaRouting.tsx", metaRouting],
    ["app/MetaLegacyMigration.tsx", metaLegacy],
    ["app/MetaTemplatePreparation.tsx", metaTemplate],
  ]) {
    const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const forbidden = [];
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attrs = node.attributes.properties.filter(ts.isJsxAttribute);
        const hasBusy = attrs.some((attr) => attr.name.getText(sf) === "aria-busy");
        if (hasBusy) {
          const tag = node.tagName.getText(sf);
          const hasLive = attrs.some((attr) => {
            const attrName = attr.name.getText(sf);
            if (attrName === "aria-live") return true;
            if (attrName !== "role" || !attr.initializer) return false;
            return /"(?:status|alert)"/u.test(attr.initializer.getText(sf));
          });
          if (tag !== "button" || hasLive) forbidden.push(`<${tag}>`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    assert.deepEqual(forbidden, [], `${name} must not suppress live regions or ancestors with aria-busy`);
  }
  const validationMaskTag = appShell.match(/<div className="shell-validation-mask"[^>]*>/u)?.[0] ?? "";
  assert.ok(validationMaskTag, "WasalXApp renders .shell-validation-mask");
  assert.doesNotMatch(validationMaskTag, /\baria-busy\b/u, ".shell-validation-mask live region must not set aria-busy");

  // M3: Arabic select padding-block: 0 and desktop control height (44 px only on coarse pointers).
  const globalsNoCoarse = globals.replace(/@media\s*\(any-pointer\s*:\s*coarse\)\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gu, "");
  assert.match(
    globalsNoCoarse,
    /\.meta-template-preparation \.meta-template-create select\{[^}]*block-size:var\(--wx-control-height\);[^}]*padding-block:0;/u,
    "MetaTemplatePreparation select uses --wx-control-height and padding-block: 0 on desktop",
  );
  assert.doesNotMatch(
    globalsNoCoarse,
    /\.meta-template-preparation \.meta-template-create select\{[^}]*44px/u,
    "MetaTemplatePreparation select must not force 44 px outside coarse pointers",
  );
  assert.match(
    globals,
    /@media\s*\(any-pointer\s*:\s*coarse\)\s*\{\s*\.meta-template-preparation \.meta-template-create select\s*\{\s*min-block-size:\s*44px\s*;?\s*\}\s*\}/u,
    "MetaTemplatePreparation select keeps 44 px touch target on coarse pointers",
  );
  for (const [name, css, selector] of [
    ["app/MetaSignup.module.css", metaSignupCss, /\.actions > button/u],
    ["app/MetaCoexistence.module.css", metaCoexistenceCss, /\.section button/u],
    ["app/MetaRouting.module.css", metaRoutingCss, /\.section :global\(\.button\)/u],
  ]) {
    const desktop = css.replace(/@media\s*\(any-pointer\s*:\s*coarse\)\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gu, "");
    assert.doesNotMatch(desktop, /44px/u, `${name} must not force 44 px controls on desktop`);
    assert.match(desktop, new RegExp(`${selector.source}\\s*\\{[^}]*min-height:\\s*var\\(--wx-control-height\\)`, "u"), `${name} desktop buttons use --wx-control-height`);
    assert.match(css, new RegExp(`@media\\s*\\(any-pointer:\\s*coarse\\)\\s*\\{\\s*${selector.source}\\s*\\{\\s*min-height:\\s*44px;\\s*\\}\\s*\\}`, "u"), `${name} keeps 44 px buttons on coarse pointers`);
  }
  assert.doesNotMatch(metaRoutingCss, /\.section button\s*\{/u, "MetaRouting.module.css excludes .modal-head > button by scoping action buttons to :global(.button)");

  // M4: Localized Arabic digits via formatNumber.
  assert.match(enTenant, /"tenant\.setup\.eyebrow": "Step \{step\} of \{total\}"/u);
  assert.match(arTenant, /"tenant\.setup\.eyebrow": "الخطوة \{step\} من \{total\}"/u);
  assert.match(
    await read("app/ConnectNumber.tsx"),
    /t\("tenant\.setup\.eyebrow",\s*\{\s*step:\s*formatNumber\(step,\s*locale\),\s*total:\s*formatNumber\(3,\s*locale\),?\s*\}\)/u,
  );
  assert.match(metaPayment, /formatNumber\(index\s*\+\s*1,\s*locale\)/u);
  assert.match(metaPayment, /formatNumber\(tariff\.minorUnits,\s*locale\)/u);
  assert.match(metaLegacy, /count:\s*formatNumber\(view\.impact\.sourceConnections,\s*locale\)/u);
  assert.match(metaLegacy, /flows:\s*formatNumber\(view\.impact\.inheritedFlowVersions,\s*locale\)/u);
  assert.match(metaLegacy, /templates:\s*formatNumber\(view\.impact\.templates,\s*locale\)/u);
  assert.equal((metaTransition.match(/formatNumber\(execution\.impactConnectionCount,\s*locale\)/gu) ?? []).length, 2);
  assert.match(metaTransition, /formatNumber\(view\.impact\.sourceTemplateCount,\s*locale\)/u);
  assert.match(metaTransition, /formatNumber\(view\.impact\.affectedFlowVersionCount,\s*locale\)/u);
  assert.match(metaTransition, /formatNumber\(view\.impact\.externalPhoneCount,\s*locale\)/u);

  // M5: Provider card selection and focus remain visible in forced-colors mode.
  const forcedGlobals = [...globals.matchAll(/^@media\(forced-colors:active\)\{(.*)\}$/gmu)].at(-1)?.[1] ?? "";
  assert.match(forcedGlobals, /\.provider-options>label:has\(input:checked\)\s*\{forced-color-adjust:\s*none;\s*border-color:\s*Highlight;\s*background:\s*Highlight;\s*color:\s*HighlightText\}/u);
  assert.match(forcedGlobals, /\.provider-options>label:has\(input:checked\) :is\(small,em,i\)\s*\{color:\s*HighlightText\}/u);
  assert.match(forcedGlobals, /\.provider-options>label:has\(input:checked\) \.provider-big\s*\{border:\s*1px solid HighlightText;\s*background:\s*Highlight;\s*color:\s*HighlightText\}/u);
  assert.match(forcedGlobals, /\.provider-options>label:has\(input:focus-visible\)\s*\{outline:\s*2px solid Highlight;\s*outline-offset:\s*2px\}/u);

  // M6: RTL dir="ltr" on JSON/ASCII inputs and not around localized cost fallback copy.
  assert.match(connectionDetail, /<textarea[^>]*className="connection-detail-challenge"[^>]*dir="ltr"/u);
  assert.match(connectionDetail, /<textarea[^>]*dir="ltr"[^>]*value=\{manualAssertion\}/u);
  assert.match(connectionDetail, /<input[^>]*ref=\{disconnectInput\}[^>]*dir="ltr"/u);
  assert.doesNotMatch(metaCostUsage, /<bdi\s+dir="ltr"\s*>[^<]*t\(\s*"cost\.(?:partialPeriod|pending)"\s*,?\s*\)/u);
  assert.doesNotMatch(metaCostStatements, /<bdi\s+dir="ltr"\s*>[^<]*t\(\s*"cost\.pending"\s*,?\s*\)/u);
  assert.match(metaCostUsage, /item\.amount\s*===\s*null\s*\?\s*\(?\s*t\(\s*"cost\.partialPeriod"\s*,?\s*\)\s*\)?\s*:\s*\(?\s*<bdi\s+dir="ltr"\s*>/u);
  assert.match(metaCostUsage, /row\.amount\s*===\s*null\s*\?\s*\(?\s*t\(\s*"cost\.pending"\s*,?\s*\)\s*\)?\s*:\s*\(?\s*<bdi\s+dir="ltr"\s*>/u);
  assert.match(metaCostStatements, /currentDetail\.estimatedAmount\s*==\s*null\s*\?\s*\(?\s*t\(\s*"cost\.pending"\s*,?\s*\)\s*\)?\s*:\s*\(?\s*<bdi\s+dir="ltr"\s*>/u);
  assert.match(metaCostStatements, /currentDetail\.difference\s*===\s*null\s*\?\s*\(?\s*t\(\s*"cost\.pending"\s*,?\s*\)\s*\)?\s*:\s*\(?\s*<bdi\s+dir="ltr"\s*>/u);

  // L1: Disclosure aria-expanded, decorative glyphs aria-hidden, PIN aria-invalid, and explicit button types.
  assert.match(connectionDetail, /<button[^>]*type="button"[^>]*className="text-button connection-detail-advanced-toggle"[^>]*aria-expanded=\{advancedPasskeyOpen\}/su);
  assert.doesNotMatch(connectionDetail, /<span(?![^>]*aria-hidden="true")[^>]*>\s*[!✓]\s*<\/span>/u, "ConnectionDetail decorative alert/status glyphs must set aria-hidden=\"true\"");
  assert.match(connectionsView, /<IconTile\s+filled\s+hue=\{HUES\[state\.tone\]\}\s+icon="phone"\s*\/>/u, "the number tile is the shared decorative tile, hidden from assistive technology");
  assert.match(metaSignup, /id="meta-signup-registration-pin"[^>]*aria-invalid=\{\(Boolean\(pin\) && !pinValid\) \|\| undefined\}/su);
  const readTagEnd = (source, start) => {
    let depth = 0, quote = "";
    for (let index = start; index < source.length; index++) {
      const char = source[index];
      if (quote) { if (char === quote) quote = ""; } else if (`"'\``.includes(char)) quote = char;
      else if (char === "{") depth++; else if (char === "}") depth--; else if (char === ">" && !depth) return index + 1;
    }
    return source.length;
  };
  for (const [name, source] of [
    ["app/ConnectionDetail.tsx", connectionDetail],
    ["app/ConnectNumber.tsx", await read("app/ConnectNumber.tsx")],
    ["app/ConnectPhone.tsx", await read("app/ConnectPhone.tsx")],
    ["app/Connections.tsx", connectionsView],
    ["app/MetaLegacyMigration.tsx", metaLegacy],
    ["app/MetaTemplatePreparation.tsx", metaTemplate],
    ["app/MetaSignup.tsx", metaSignup],
    ["app/MetaCoexistence.tsx", metaCoexistence],
    ["app/MetaRouting.tsx", metaRouting],
    ["app/MetaCostUsage.tsx", metaCostUsage],
    ["app/MetaCostStatements.tsx", metaCostStatements],
    ["app/MetaCustomerPaymentPolicy.tsx", metaPayment],
    ["app/MetaAccountTransitionPreview.tsx", metaTransition],
  ]) {
    const missingType = [...source.matchAll(/<button\b/gu)]
      .map((match) => source.slice(match.index, readTagEnd(source, match.index)))
      .filter((tag) => !/\btype="(?:button|submit|reset)"/u.test(tag));
    assert.deepEqual(missingType, [], `${name}: every <button> must declare an explicit type attribute`);
  }
});

test("every table's times stay on one line through one shared rule, and every capture checks them (#1493)", async () => {
  const files = (await readdir(new URL("app/", root), { recursive: true }))
    .map((file) => `app/${file.replaceAll("\\", "/")}`)
    .filter((path) => path.endsWith(".css"))
    .sort();
  assert.ok(files.includes("app/design-system/primitives.css"), "app/ contains the shared primitives the app and Storybook both load");
  const shared = [];
  const perTable = [];
  for (const path of files) {
    // Compare every stylesheet, compact or Prettier-formatted, in one canonical form.
    const css = canonicalCss(await readFile(new URL(path, root), "utf8")).replace(/\/\*[\s\S]*?\*\//gu, "");
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
      if (!/(?:^|;)white-space:/u.test(body)) continue;
      for (const selector of selectors.split(",").map((part) => part.trim())) {
        if (!/(?:^|[\s>+~])time$/u.test(selector)) continue;
        if (path === "app/design-system/primitives.css" && selector === "td time" && body === "white-space:nowrap") shared.push(selector);
        else if (/\b(?:td|th|table)\b|table/iu.test(selector)) perTable.push(`${path}: ${selector}{${body}}`);
      }
    }
  }
  assert.deepEqual(shared, ["td time"], "app/design-system/primitives.css keeps every table cell's time on one line with td time{white-space:nowrap}");
  assert.deepEqual(perTable, [], "a table's times use the shared td time rule, not a rule of their own");
  assert.match(
    await read("tests/e2e/viewport-capture.ts"),
    /await expectTableTimesOnOneLine\(page\);\s*return page\.screenshot\(options\);/u,
    "every viewport capture checks that its tables' times render on one line",
  );
});

test("every app stylesheet uses logical directional properties, never physical left/right", async () => {
  const files = (await appEntries())
    .map((file) => `app/${file.replaceAll("\\", "/")}`)
    .filter((path) => path.endsWith(".css"))
    .sort();
  assert.ok(files.length > 0, "app/ contains stylesheets to check");

  const physicalProperty =
    /^(?:left|right|(?:margin|padding|border|scroll-margin|scroll-padding)-(?:left|right)(?:-[a-z-]+)?|border-(?:top|bottom)-(?:left|right)-radius)$/iu;
  const directionalValueProperty = /^(?:text-align(?:-last)?|float|clear)$/iu;
  const physicalDirectionValue = /\b(?:left|right)\b/iu;

  const violations = [];
  for (const path of files) {
    const css = (await read(path)).replace(/\/\*[\s\S]*?\*\//gu, "");
    for (const [, body] of css.matchAll(/\{([^{}]*)\}/gu)) {
      for (const declaration of body.split(";")) {
        const match = declaration.trim().match(/^([a-z-]+)\s*:\s*(.+)$/isu);
        if (!match) continue;
        const [, property, value] = match;
        if (
          physicalProperty.test(property) ||
          (directionalValueProperty.test(property) && physicalDirectionValue.test(value))
        ) {
          violations.push(`${path}: ${property}: ${value.trim()}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], "use logical properties (inline-start/end, start/end) instead of physical left/right");

  const primitives = await read("app/design-system/primitives.css");
  assert.match(
    primitives,
    /\.wx-data-panel th,\s*\.wx-data-panel td\s*\{[^}]*text-align:\s*start;/u,
    ".wx-data-panel table cells use logical text-align: start",
  );
});

test("tables listed in DESIGN.md Tables keep the shared .stacked-table phone cards (issue 1453)", async () => {
  const tablesRule = (await read("DESIGN.md")).split("\n").find((line) => line.startsWith("- **Tables:**")) ?? "";
  assert.match(tablesRule, /status, primary value \(such as an amount\) or row actions would scroll off screen stacks each row/u, "a primary value such as an amount stacks like a status or row action");
  const cssRules = (css) => [...css.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(([, selector, body]) => ({ selectors: selector.split(",").map((part) => part.trim()), body }));
  // Cells of different heights start at the top of their card row, so labels on one row line up (issue 1458).
  const cardRows = cssRules(await read("app/globals.css")).filter((rule) => rule.selectors.includes(".stacked-table tbody tr") && /display:grid/u.test(rule.body));
  assert.equal(cardRows.length, 1, "app/globals.css has one .stacked-table phone card rule");
  assert.match(cardRows[0].body, /(?:^|;)align-items:start(?:;|$)/u, "stacked-table cards align their cells to the top of each row");
  // Each listed table: its component, the class on its <table> and the stylesheet that places its cells on the card.
  for (const [file, name, sheet] of [
    ["app/DeliveryTable.tsx", "delivery-table", "app/globals.css"],
    ["app/Groups.tsx", "group-table", "app/globals.css"],
    ["app/TeamAccess.tsx", "team-members-table", "app/TeamAccess.css"],
    ["app/customers/CustomerList.tsx", "routing-table", "app/globals.css"],
    ["app/MetaCostUsage.tsx", "usageTable", "app/MetaCostUsage.module.css"],
    ["app/MetaCostStatements.tsx", "statementTable", "app/MetaCostUsage.module.css"],
    ["app/MetaCostStatements.tsx", "adjustmentTable", "app/MetaCostUsage.module.css"],
    ["app/Deliveries.tsx", "review-table", "app/globals.css"],
    ["app/CaseLifecycle.tsx", "table", "app/CaseLifecycle.module.css"],
    ["app/platform/PlatformConsole.tsx", "tenantsTable", "app/platform/PlatformConsole.module.css"],
    ["app/MetaCustomerPaymentPolicy.tsx", "rateTable", "app/MetaAdmin.module.css"],
    ["app/platform/MetaCostManagement.tsx", "tariffPreviewTable", "app/platform/OperatorTools.module.css"],
    ["app/design-system/primitives.tsx", "wx-data-panel-table", "app/design-system/primitives.css"],
  ]) {
    const className = sheet.endsWith(".module.css") ? `\${styles.${name}}` : name;
    const tables = [...(await read(file)).matchAll(/<table\b[^>]*>/gu)].map(([tag]) => tag).filter((tag) => tag.includes(className));
    assert.equal(tables.length, 1, `${file} renders one <table> with ${className}`);
    assert.match(tables[0], /className=[{"`][^>]*\bstacked-table\b/u, `${file}: the ${name} table keeps .stacked-table`);
    assert.ok(tablesRule.includes(`\`.${name}\``), `DESIGN.md Tables lists .${name}`);
    assert.ok(cssRules(await read(sheet)).some((rule) => rule.selectors.includes(`.${name} tbody tr`) && /grid-template-areas:/u.test(rule.body)), `${sheet} places the ${name} cells on the phone card`);
  }
});

test("every native date or time field in app/ shows its value once in the page locale (#1445)", async () => {
  const { formatNativeDateValue } = await import("../lib/i18n/format.ts");
  const { languageTag } = await import("../lib/i18n/locales.ts");
  // The value is the wall clock the operator chose, whatever the runtime's zone: format it in UTC, never shifted.
  for (const locale of ["en", "ar"]) {
    const intl = (options, instant) => new Intl.DateTimeFormat(languageTag(locale), { ...options, timeZone: "UTC" }).format(instant);
    assert.equal(formatNativeDateValue("2026-11-01T23:30", "datetime-local", locale), intl({ dateStyle: "medium", timeStyle: "short" }, Date.UTC(2026, 10, 1, 23, 30)));
    assert.equal(formatNativeDateValue("2026-11-01T23:30:15", "datetime-local", locale), intl({ dateStyle: "medium", timeStyle: "short" }, Date.UTC(2026, 10, 1, 23, 30)));
    assert.equal(formatNativeDateValue("2026-12-31", "date", locale), intl({ dateStyle: "medium" }, Date.UTC(2026, 11, 31)));
    assert.equal(formatNativeDateValue("07:05", "time", locale), intl({ timeStyle: "short" }, Date.UTC(1970, 0, 1, 7, 5)));
    // An empty or incomplete field has no line rather than a placeholder date.
    for (const [value, type] of [["", "date"], ["", "datetime-local"], ["", "time"], ["2026-13-01", "date"], ["2026-11-01T", "datetime-local"]]) {
      assert.equal(formatNativeDateValue(value, type, locale), "", `${type} ${JSON.stringify(value)} shows no line`);
    }
  }
  assert.match(formatNativeDateValue("2026-12-31", "date", "ar"), /^[^0-9]*٣١[^0-9]*٢٠٢٦[^0-9]*$/u, "Arabic shows Arabic digits");
  assert.match(formatNativeDateValue("2026-12-31", "date", "en"), /31.*2026/u);

  // The shared field renders the line after its label, so it describes the field without joining its name.
  const shared = await read("app/tenant-ui.tsx");
  const component = shared.slice(shared.indexOf("export function NativeDateField("), shared.indexOf("export function WideTable("));
  assert.match(component, /formatNativeDateValue\(value \?\? own, props\.type, locale\)/u, "NativeDateField formats the field's current value");
  // #1480: the field's help text sits outside the label too, so the name is the label alone; the description reads
  // the error (#1516), the help, then the value line.
  assert.match(component, /const described = \[error \? `\$\{id\}-error` : "", help \? `\$\{id\}-help` : "", shown \? `\$\{id\}-value` : ""\]\.filter\(Boolean\)\.join\(" "\);/u,
    "the description lists the error, the help, then the value line");
  assert.match(component, /<label>\{label\}<input \{\.\.\.props\}.*? aria-describedby=\{described \|\| undefined\}.*?\/><\/label>\s*\{error \? <small id=\{`\$\{id\}-error`\} className="field-error">\{error\}<\/small> : null\}\s*\{help \? <small id=\{`\$\{id\}-help`\} className="native-date-help">\{help\}<\/small> : null\}\s*\{shown \? <small id=\{`\$\{id\}-value`\} className="native-date-value">\{shown\}<\/small> : null\}/u,
    "the error, help and value line follow the label, outside it, and are the input's description");
  assert.doesNotMatch(component, /\{children\}/u, "the label holds nothing but the label text and the input");
  const globals = await read("app/globals.css");
  assert.match(globals, /^\.native-date-field\{display:flex;min-width:0;flex-direction:column;gap:var\(--wx-space-1\)\}$/mu, "the wrapper stacks the label and its value line");
  assert.match(globals, /^\.native-date-value\{color:var\(--wx-color-text-muted\);font-size:var\(--wx-font-size-2\);/mu, "the value line is muted 13 px help text");
  assert.match(globals, /^\.native-date-help\{color:var\(--wx-color-text-subtle\);font-size:var\(--wx-font-size-2\);/mu, "the help text is subtle 13 px text");
  assert.match((await read("DESIGN.md")).split("\n").find((line) => line.startsWith("- **Inputs**")) ?? "", /`NativeDateField`.*page locale.*`aria-describedby`.*never inside it.*`help`.*its error, then its help text, then the value line/u, "DESIGN.md Inputs states the rule");

  // No raw native date or time <input> anywhere in app/: each one goes through NativeDateField.
  const nativeTypes = new Set(["date", "datetime-local", "time"]);
  const violations = [];
  const users = new Set();
  const files = (await appEntries()).filter((path) => path.endsWith(".tsx"));
  assert.ok(files.length > 50, "scans every app/ component");
  for (const path of files) {
    const source = await readFile(new URL(`app/${path}`, root), "utf8");
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node) => {
      if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node))) {
        const tag = node.tagName.getText(file);
        const type = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(file) === "type");
        const literals = [];
        const collect = (child) => { if (ts.isStringLiteralLike(child)) literals.push(child.text); ts.forEachChild(child, collect); };
        if (type?.initializer) collect(type.initializer);
        if (tag === "NativeDateField") users.add(`app/${path}`);
        else if (tag === "input" && literals.some((literal) => nativeTypes.has(literal))) {
          violations.push(`app/${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  assert.deepEqual(violations, [], "a native date or time field uses NativeDateField so its value shows in the page locale");
  for (const site of ["app/MetaCostUsage.tsx", "app/Audit.tsx", "app/settings/Privacy.tsx", "app/platform/PlatformConsole.tsx"]) {
    assert.ok(users.has(site), `${site} uses NativeDateField`);
  }
});
