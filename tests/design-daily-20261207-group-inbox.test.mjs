import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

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
