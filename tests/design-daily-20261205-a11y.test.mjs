import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

test("live regions are not wrapped in aria-busy", async () => {
  const [routingSync, transitionOperator] = await Promise.all([
    read("app/NativeRoutingSync.tsx"),
    read("app/platform/MetaTransitionOperator.tsx"),
  ]);
  assert.doesNotMatch(
    routingSync,
    /aria-busy/u,
    "NativeRoutingSync must not wrap role=status in aria-busy",
  );
  assert.match(
    routingSync,
    /<section className=\{`panel \$\{styles\.panel\}`\} aria-labelledby=\{titleId\}>/u,
  );
  assert.doesNotMatch(
    transitionOperator,
    /aria-busy/u,
    "MetaTransitionOperator must not wrap live regions in aria-busy",
  );
});

test("MetaTransitionOperator uses gap and control tokens", async () => {
  const [source, css] = await Promise.all([
    read("app/platform/MetaTransitionOperator.tsx"),
    read("app/platform/PlatformConsole.module.css"),
  ]);
  assert.match(
    source,
    /<div className=\{styles\.transitionActions\}>\s*<button className=\{styles\.secondaryButton\}[^\n]*>\{t\(`\$\{prefix\}refreshList`\)\}<\/button>\s*\{cursor \? <button className=\{styles\.secondaryButton\}[^\n]*>\{t\(`\$\{prefix\}more`\)\}<\/button> : null\}\s*<\/div>/u,
  );
  assert.match(
    css,
    /\.transitionFields :is\(input:not\(\[type="checkbox"\]\), select\), \.transitionSelect select \{[^}]*block-size: var\(--wx-control-height\);[^}]*padding: 0 var\(--wx-space-3\);/u,
  );
  assert.match(
    css,
    /\.transitionFields input:not\(\[type="checkbox"\]\), \.transitionFields select, \.transitionFields textarea, \.transitionSelect select \{[^}]*border-radius: var\(--wx-radius-control\);/u,
  );
  assert.match(
    css,
    /\.transitionFields input:focus-visible, \.transitionFields select:focus-visible, \.transitionFields textarea:focus-visible, \.transitionSelect select:focus-visible \{[^}]*outline: 2px solid var\(--wx-color-accent\);/u,
  );
  assert.doesNotMatch(css, /outline:\s*2px solid currentColor/u);
  assert.match(
    css,
    /@media \(forced-colors: active\) \{\s*\.transitionFields input:focus-visible, \.transitionFields select:focus-visible, \.transitionFields textarea:focus-visible, \.transitionSelect select:focus-visible \{ outline-color: Highlight; \}\s*\}/u,
  );
});

test("deletionForm scopes touch height to coarse pointers", async () => {
  const css = await read("app/platform/PlatformConsole.module.css");
  assert.match(
    css,
    /\.deletionForm :is\(select, input, button\) \{[^}]*min-block-size: var\(--wx-control-height\);/u,
  );
  assert.match(
    css,
    /\.deletionForm :is\(input:not\(\[type="file"\]\), select\) \{[^}]*block-size: var\(--wx-control-height\);[^}]*padding-block: 0;/u,
  );
  assert.match(
    css,
    /@media \(any-pointer: coarse\) \{\s*\.deletionForm :is\(select, input, button\) \{ min-block-size: 2\.75rem; \}\s*\}/u,
  );
});

test("TicketEventEditor uses desktop and coarse sizing", async () => {
  const css = await read("app/TicketEventEditor.css");
  assert.doesNotMatch(css, /min-block-size:\s*3rem/u);
  assert.doesNotMatch(css, /font-size:\s*var\(--wx-font-size-4\)/u);
  assert.match(
    css,
    /\.ticket-event-editor :is\(input, select, textarea\) \{[^}]*font-size: var\(--wx-font-size-3\);/u,
  );
  assert.match(
    css,
    /\.ticket-event-editor :is\(input:not\(\[type="checkbox"\], \[type="radio"\], \[type="file"\]\), select\) \{[^}]*block-size: var\(--wx-control-height\);[^}]*padding-block: 0;/u,
  );
  assert.match(
    css,
    /\.ticket-event-editor :is\(button, summary\) \{[^}]*min-block-size: var\(--wx-control-height\);/u,
  );
  assert.match(
    css,
    /\.ticket-event-editor label\.ticket-event-check \{[^}]*min-block-size: var\(--wx-control-height\);/u,
  );
  assert.match(
    css,
    /@media \(any-pointer: coarse\) \{[\s\S]*min-block-size: 44px;[\s\S]*\}/u,
  );
});

test("TenantSettings hides decorative privacy table icons", async () => {
  const settings = await read("app/TenantSettings.tsx");
  assert.match(
    settings,
    /<span className=\{`privacy-request-icon mirror-rtl \$\{request\.request_type\.toLowerCase\(\)\}`\} aria-hidden="true">/u,
  );
  assert.match(
    settings,
    /<span className="privacy-scope-icon" aria-hidden="true">/u,
  );
});

test("BotAutomation formats template parameter numbers by locale", async () => {
  const bot = await read("app/BotAutomation.tsx");
  assert.doesNotMatch(bot, /String\(index \+ 1\)/u);
  assert.match(
    bot,
    /t\("bot\.node\.templateParameter", \{ number: formatNumber\(index \+ 1, locale\) \}\)/u,
  );
});
