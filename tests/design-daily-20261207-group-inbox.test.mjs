import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { sourceText } from "./helpers/css-source.mjs";

const root = new URL("../", import.meta.url);
const read = async (path) => sourceText(path, await readFile(new URL(path, root), "utf8"));

test("GroupInbox empty states, selects, and modal use DESIGN.md tokens (#1310)", async () => {
  const css = await read("app/GroupInbox.css");

  assert.match(
    css,
    /\.wx-group-list > label \{\s*padding: var\(--wx-space-4\);\s*border-block-end: 1px solid var\(--wx-color-border\);\s*\}/u,
  );
  assert.match(
    css,
    /\.wx-group-list > p,\s*\.wx-group-conversation > p \{\s*margin: 0;\s*padding: var\(--wx-space-4\);\s*color: var\(--wx-color-text-muted\);\s*\}/u,
  );
  assert.match(
    css,
    /\.wx-group select,\s*\.wx-group-modal select \{\s*block-size: var\(--wx-control-height\);\s*padding-inline: var\(--wx-space-3\);\s*padding-block: 0;\s*\}/u,
  );
  assert.match(
    css,
    /\.wx-group-inline-feedback \{\s*flex-direction: column;\s*align-items: flex-start;\s*gap: var\(--wx-space-3\);\s*margin: var\(--wx-space-4\);\s*\}/u,
  );
  assert.match(
    css,
    /\.wx-group-modal \{[^}]*inline-size: min\(32rem, calc\(100% - 2rem\)\);[^}]*border-radius: var\(--wx-radius-dialog\);[^}]*box-shadow: var\(--wx-shadow-dialog\);/u,
  );

  const forcedBlock =
    css.match(/@media \(forced-colors: active\) \{([\s\S]*?)\n\}/u)?.[1] ?? "";
  assert.match(
    forcedBlock,
    /\.wx-group-modal \{\s*border-color: CanvasText;\s*box-shadow: none;\s*\}/u,
  );
});

test("GroupInbox renders list-load errors inline with owner-aware copy (#1310)", async () => {
  const [groupInbox, workspace, enCases, arCases] = await Promise.all([
    read("app/GroupInbox.tsx"),
    read("app/InboxWorkspace.tsx"),
    read("lib/i18n/messages/en/cases.ts"),
    read("lib/i18n/messages/ar/cases.ts"),
  ]);

  assert.match(workspace, /<GroupInbox[\s\S]*isOwner=\{owner\}/u);
  assert.match(
    groupInbox,
    /function groupFailureKey\(status: number \| undefined, owner: boolean\)/u,
  );
  assert.match(
    groupInbox,
    /if \(status === 401 \|\| status === 403\) return owner \? "groups\.deniedOwner" : "groups\.denied";/u,
  );
  assert.match(
    groupInbox,
    /return status === 503 \? "groups\.serviceUnavailable" : "groups\.failed";/u,
  );
  assert.match(
    groupInbox,
    /const inlineListError = Boolean\(error && !activeRecovery\.length && !groups\.length && !selectedGroup\);/u,
  );
  assert.match(
    groupInbox,
    /\{error && !inlineListError \? <div className="wx-group-feedback" role="alert">/u,
  );

  const listStart = groupInbox.indexOf('<aside className="wx-group-list"');
  const listEnd = groupInbox.indexOf("</aside>", listStart);
  assert.ok(listStart > 0 && listEnd > listStart);
  const listPane = groupInbox.slice(listStart, listEnd);
  assert.match(
    listPane,
    /\{inlineListError \? <div className="wx-group-feedback wx-group-inline-feedback" role="alert"><p>\{error\}<\/p><button type="button" className=\{button\} disabled=\{busy\} onClick=\{reloadGroups\}>\{t\("groups\.reload"\)\}<\/button><\/div> :\s*!groups\.length \? <p>\{t\(isOwner \? "groups\.emptyOwner" : "groups\.empty"\)\}<\/p>/u,
  );

  for (const key of [
    "groups.emptyOwner",
    "groups.deniedOwner",
    "groups.serviceUnavailable",
  ]) {
    assert.match(enCases, new RegExp(`"${key.replace(".", "\\.")}":`, "u"));
    assert.match(arCases, new RegExp(`"${key.replace(".", "\\.")}":`, "u"));
  }
  assert.doesNotMatch(
    enCases,
    /"groups\.(?:emptyOwner|deniedOwner)": "[^"]*ask your workspace owner/iu,
  );
  assert.doesNotMatch(
    arCases,
    /"groups\.(?:emptyOwner|deniedOwner)": "[^"]*اطلب من مالك مساحة العمل/u,
  );
});

test("Managed Groups hides select-all controls when no groups are visible (#1310)", async () => {
  const groups = await read("app/Groups.tsx");

  assert.match(
    groups,
    /const showSelectColumn = canToggle && visibleIds\.length > 0;/u,
  );
  assert.match(groups, /\{showSelectColumn \? <th className="select-column">/u);
  assert.match(groups, /\{showSelectColumn \? <td className="select-column">/u);
  assert.equal(
    (groups.match(/colSpan=\{showSelectColumn \? 8 : 7\}/gu) ?? []).length,
    2,
  );
});

test("Managed Groups checkboxes keep >= 24 px fine and >= 44 px coarse targets with forced-colors support (#1346)", async () => {
  const globals = await read("app/globals.css");

  assert.match(
    globals,
    /\.select-column label\{display:grid;min-inline-size:24px;min-block-size:24px;place-items:center;cursor:pointer\}/u,
  );
  assert.match(
    globals,
    /\.select-column input\{[^}]*inline-size:24px;block-size:24px;min-inline-size:24px;min-block-size:24px;[^}]*appearance:none;cursor:pointer\}/u,
  );
  assert.match(
    globals,
    /\.select-column input::before\{inline-size:16px;block-size:16px;border:1px solid var\(--subtle\);/u,
  );
  assert.match(
    globals,
    /@media\(any-pointer:coarse\)\{\.select-column\{padding-inline:0\}\.select-column label\{min-inline-size:44px;min-block-size:44px\}\}/u,
  );

  const coarseBlock =
    globals.match(
      /@media\(any-pointer:coarse\)\{:is\(button:not\(\.switch\),.*?\}\}/u,
    )?.[0] ?? "";
  assert.match(
    coarseBlock,
    /\.select-column input\{inline-size:44px;block-size:44px;min-inline-size:44px;min-block-size:44px\}/u,
  );

  const forcedGlobals =
    [...globals.matchAll(/^@media\(forced-colors:active\)\{(.*)\}$/gmu)].at(-1)?.[1] ??
    "";
  assert.match(
    forcedGlobals,
    /\.select-column input\{forced-color-adjust:none\}/u,
  );
  assert.match(
    forcedGlobals,
    /\.select-column input:checked::before\{border-color:Highlight;background:Highlight\}/u,
  );
  assert.match(
    forcedGlobals,
    /\.select-column input:focus-visible\{outline:2px solid Highlight;outline-offset:2px\}/u,
  );
});

test("Deliveries tab strip applies logical scroll padding and mobile breathing room (#1346)", async () => {
  const globals = await read("app/globals.css");

  assert.match(
    globals,
    /\.tabs\{position:relative;height:50px;display:flex;flex-direction:row;align-items:end;gap:var\(--wx-space-4\);padding-block:0;padding-inline:var\(--wx-space-4\) var\(--wx-space-6\);border-bottom:1px solid var\(--border\);overflow-x:auto;overflow-y:hidden;overscroll-behavior-inline:contain;scroll-padding-inline:var\(--wx-space-4\);scrollbar-width:thin;scrollbar-color:var\(--border-strong\) transparent\}/u,
  );
  assert.match(
    globals,
    /\.tabs button\{height:50px;min-inline-size:24px;flex-shrink:0;/u,
  );

  const mobileTabsBlock =
    globals.match(/@media\(max-width:760px\)\{\.operational-drawer[^\n]*\}/u)?.[0] ??
    "";
  assert.match(
    mobileTabsBlock,
    /\.tabs\{gap:var\(--wx-space-3\);padding-inline:var\(--wx-space-3\) var\(--wx-space-6\);scroll-padding-inline:var\(--wx-space-3\)\}/u,
  );
});

test("Groups filter select stacks full-width on mobile and keeps logical RTL chevron inset (#1346)", async () => {
  const [globals, casesCss] = await Promise.all([
    read("app/globals.css"),
    read("app/CaseLifecycle.module.css"),
  ]);

  assert.match(
    globals,
    /\.filter-select\{position:relative;display:inline-flex;align-items:center\}/u,
  );
  assert.match(
    globals,
    /\.filter-select::after\{[^}]*inset-inline-end:var\(--wx-space-3\);[^}]*pointer-events:none\}/u,
  );
  assert.match(
    globals,
    /\.filter-select select\{block-size:var\(--wx-control-height\);[^}]*padding-block:0;padding-inline:var\(--wx-space-3\) var\(--wx-space-8\);[^}]*appearance:none\}/u,
  );
  assert.match(
    globals,
    /\.tester select\{block-size:var\(--wx-control-height\);padding-block:0;padding-inline:var\(--wx-space-3\) var\(--wx-space-6\)\}/u,
  );
  // The Cases filter is a row of buttons: it wraps under the search on a phone and has no select left to inset.
  assert.doesNotMatch(casesCss, /\bselect\b/u);
  assert.match(
    casesCss,
    /@media \(max-width: 760px\) \{\s*\.toolbar \{\s*align-items: stretch;\s*flex-direction: column;/u,
  );

  const mobileShellBlock =
    globals.match(/@media\(max-width:760px\)\{\.table-scroll-cue\{[^\n]*\}/u)?.[0] ??
    "";
  assert.match(
    mobileShellBlock,
    /\.toolbar \.filter-select\{flex:1 1 100%;inline-size:100%;min-inline-size:0\}\.toolbar \.filter-select select\{inline-size:100%\}/u,
  );

  const forcedGlobals =
    [...globals.matchAll(/^@media\(forced-colors:active\)\{(.*)\}$/gmu)].at(-1)?.[1] ??
    "";
  assert.match(forcedGlobals, /\.filter-select::after\{display:none\}/u);
  assert.match(forcedGlobals, /\.filter-select select\{appearance:auto\}/u);
});

test("Settings Security MFA checkboxes meet fine/coarse targets and forced-colors (#1376)", async () => {
  const globals = await read("app/globals.css");

  assert.match(
    globals,
    /\.settings-role-grid label\{[^}]*min-inline-size:24px;min-block-size:var\(--wx-control-height\);[^}]*cursor:pointer\}/u,
  );
  assert.match(
    globals,
    /\.settings-role-grid input\{[^}]*inline-size:24px;block-size:24px;min-inline-size:24px;min-block-size:24px;[^}]*appearance:none;cursor:pointer\}/u,
  );
  assert.match(
    globals,
    /\.settings-role-grid input:focus\{border-color:transparent;box-shadow:none\}/u,
  );
  assert.match(
    globals,
    /\.settings-role-grid input::before\{inline-size:16px;block-size:16px;border:1px solid var\(--subtle\);/u,
  );
  assert.match(
    globals,
    /\.settings-role-grid input:checked::before\{border-color:var\(--wx-color-accent-solid\);background:var\(--wx-color-accent-solid\)\}/u,
  );

  const coarseBlock =
    globals.match(
      /@media\(any-pointer:coarse\)\{:is\(button:not\(\.switch\),.*?\}\}/u,
    )?.[0] ?? "";
  assert.match(
    coarseBlock,
    /\.settings-role-grid label,\.workspace-access-dialog \.workspace-access-confirm\{min-block-size:44px\}/u,
  );

  const forcedGlobals =
    [...globals.matchAll(/^@media\(forced-colors:active\)\{(.*)\}$/gmu)].at(-1)?.[1] ??
    "";
  assert.match(
    forcedGlobals,
    /\.settings-role-grid input\{forced-color-adjust:none\}/u,
  );
  assert.match(
    forcedGlobals,
    /\.settings-role-grid input:checked::before\{border-color:Highlight;background:Highlight\}/u,
  );
  assert.match(
    forcedGlobals,
    /\.settings-role-grid input:focus-visible\{outline:2px solid Highlight;outline-offset:2px\}/u,
  );
});

test("Form selects use logical RTL chevron inset with forced-colors fallback (#1376)", async () => {
  const globals = await read("app/globals.css");

  assert.match(
    globals,
    /\.theme-light\{--wx-select-chevron:url\("data:image\/svg\+xml,/u,
  );
  assert.match(
    globals,
    /\.theme-dark\{--wx-select-chevron:url\("data:image\/svg\+xml,/u,
  );
  assert.match(
    globals,
    /\.settings-fields select,\.privacy-policy-fields select,\.privacy-dialog-fields select,\.team-dialog-grid select,\.audit-export-fields select,\.settings-form>fieldset>label>select:not\(\[multiple\]\):not\(\[size\]\)\{padding-block:0;padding-inline:var\(--wx-space-3\) var\(--wx-space-8\);appearance:none;background-image:var\(--wx-select-chevron,/u,
  );
  assert.match(
    globals,
    /background-position:calc\(100% - var\(--wx-space-3\)\) 50%;background-size:10px 6px\}/u,
  );
  assert.match(
    globals,
    /\[dir="rtl"\] :is\(\.settings-fields select,\.privacy-policy-fields select,\.privacy-dialog-fields select,\.team-dialog-grid select,\.audit-export-fields select,\.settings-form>fieldset>label>select:not\(\[multiple\]\):not\(\[size\]\)\)\{background-position:var\(--wx-space-3\) 50%\}/u,
  );

  const forcedGlobals =
    [...globals.matchAll(/^@media\(forced-colors:active\)\{(.*)\}$/gmu)].at(-1)?.[1] ??
    "";
  assert.match(
    forcedGlobals,
    /\.settings-fields select,\.privacy-policy-fields select,\.privacy-dialog-fields select,\.team-dialog-grid select,\.audit-export-fields select,\.settings-form>fieldset>label>select:not\(\[multiple\]\):not\(\[size\]\)\{appearance:auto;background-image:none;padding-inline:var\(--wx-space-3\)\}/u,
  );
});

test("Settings tablist arrow keys are RTL-aware, Privacy inputs set dir=ltr, eyebrow is uppercase, glyphs hidden, and close guard wired (#1376)", async () => {
  const [settings, globals] = await Promise.all([
    read("app/TenantSettings.tsx"),
    read("app/globals.css"),
  ]);

  assert.match(
    settings,
    /const isRtl=window\.getComputedStyle\(event\.currentTarget\)\.direction==="rtl"\|\|document\.documentElement\.dir==="rtl";/u,
  );
  assert.match(
    settings,
    /const step=event\.key==="ArrowDown"\?1:event\.key==="ArrowUp"\?-1:event\.key==="ArrowRight"\?\(isRtl\?-1:1\):\(isRtl\?1:-1\);/u,
  );

  const confirmInputs = settings.match(
    /<label className="privacy-confirm-input">[\s\S]*?<input dir="ltr"/gu,
  );
  assert.equal(confirmInputs?.length, 2);

  assert.match(
    globals,
    /\.eyebrow\{font:600 var\(--wx-font-size-1\) var\(--font-sans\);color:var\(--accent\);letter-spacing:\.08em;text-transform:uppercase\}\n\[lang="ar"\] \.eyebrow,\[dir="rtl"\] \.eyebrow\{letter-spacing:normal\}/u,
  );

  assert.match(
    settings,
    /canManageHolds\?<button className="button secondary icon-action"[\s\S]*?t\("tenant\.privacy\.action\.createHold"\)/u,
  );
  assert.doesNotMatch(
    settings,
    /canManageHolds\?<button className="button primary icon-action"/u,
  );

  assert.doesNotMatch(
    settings,
    /<span(?![^>]*aria-hidden="true")[^>]*>(?:[!✓…i◉↻◇×↗]|\{[^}]*["'][!✓…i◉↻◇×↗]["'][^}]*\})<\/span>/u,
  );

  const holdStart = settings.indexOf("export function PrivacyHoldDialog");
  const requestStart = settings.indexOf("export function PrivacyRequestDialog");
  const retryStart = settings.indexOf("function PrivacyRetryDialog");
  assert.ok(
    holdStart > 0 && requestStart > holdStart && retryStart > requestStart,
  );

  const holdDialog = settings.slice(holdStart, requestStart);
  const requestDialog = settings.slice(requestStart, retryStart);
  for (const dialogSource of [holdDialog, requestDialog]) {
    assert.match(
      dialogSource,
      /const closeGuard=useDialogCloseGuard\(close,saving,draftDirty,/u,
    );
    assert.match(
      dialogSource,
      /<ModalDialog close=\{closeGuard\.requestClose\}/u,
    );
    assert.match(
      dialogSource,
      /data-unsaved=\{closeGuard\.dirty\|\|undefined\}/u,
    );
    assert.match(
      dialogSource,
      /<DirtyCloseConfirmation guard=\{closeGuard\}\/>/u,
    );
    const closeTriggers =
      dialogSource.match(/onClick=\{closeGuard\.requestClose\}/gu) ?? [];
    assert.equal(closeTriggers.length, 2);
  }
});
