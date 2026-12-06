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

test("TeamAccess keeps WorkspaceAccess below primary panels and SupportTeams while preserving the 16 px section gap (#183)", async () => {
  const [app, team, workspaceAccess, css] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("app/TeamAccess.tsx"),
    read("app/WorkspaceAccess.tsx"),
    read("app/TeamAccess.css"),
  ]);
  assert.match(team, /import "\.\/TeamAccess\.css";/u);
  assert.match(app, /supportTeams=\{canManageTeam \? <Suspense fallback=\{<SectionLoading \/>\}>\s*<SupportTeams/u);
  const summaryIndex = team.indexOf('<section className="team-summary"');
  const invitationsIndex = team.indexOf('t("tenant.team.invitations.title")');
  const supportTeamsIndex = team.indexOf("{supportTeams}");
  const workspaceIndex = team.indexOf("<Suspense fallback={<SectionLoading />}><WorkspaceAccess");
  assert.ok(summaryIndex > 0 && invitationsIndex > summaryIndex, "TeamAccess renders summary before invitations");
  assert.ok(
    supportTeamsIndex > invitationsIndex,
    "SupportTeams must sit directly after Invitations to preserve the 16 px section gap",
  );
  assert.ok(
    workspaceIndex > supportTeamsIndex,
    "WorkspaceAccess must render below team-summary, primary team panels, and SupportTeams so async expansion cannot shift them",
  );
  assert.match(
    workspaceAccess,
    /<p className="workspace-access-state workspace-access-loading" role="status">\{t\("tenant\.team\.loading"\)\}<\/p>/u,
  );
  assert.match(css, /\.team-layout > \.panel \{\s*margin-block-start: 0;\s*\}/u);
  assert.match(css, /\.team-skeleton \{\s*min-block-size: 46rem;\s*\}/u);
  assert.match(css, /\.workspace-access-loading \{\s*min-block-size: 5\.5rem;\s*\}/u);
  assert.match(
    css,
    /@media \(width <= 760px\) \{\s*\.team-skeleton \{\s*min-block-size: 54rem;\s*\}\s*\.workspace-access-loading \{\s*min-block-size: 7\.5rem;\s*\}\s*\}/u,
  );
});

test("Inbox renders empty-list access/load alerts inside the list pane without shifting layout (#183)", async () => {
  const [inbox, css] = await Promise.all([
    read("app/Inbox.tsx"),
    read("app/Inbox.module.css"),
  ]);
  assert.match(
    inbox,
    /const inlineListError = Boolean\(error && !unknown && !rows\.length && !selectedNumber\);/u,
  );
  assert.match(
    inbox,
    /\{\(error \|\| unknown\) && !inlineListError \? <div className=\{styles\.feedback\} role="alert">/u,
  );
  const listStart = inbox.indexOf("<aside className={styles.list}>");
  const listEnd = inbox.indexOf("</aside>", listStart);
  assert.ok(listStart > 0 && listEnd > listStart);
  const listPane = inbox.slice(listStart, listEnd);
  assert.match(
    listPane,
    /inlineListError \? <div className=\{`\$\{styles\.feedback\} \$\{styles\.inlineFeedback\}`\} role="alert"><p>\{error\}<\/p><button type="button" className="wx-button wx-button-secondary"/u,
  );
  assert.match(
    css,
    /\.inlineFeedback \{ flex-direction: column; align-items: flex-start; gap: var\(--wx-space-3\); margin: var\(--wx-space-4\); \}/u,
  );
  assert.match(css, /\.inlineFeedback p \{ margin: 0; \}/u);
});

test("TicketEventEditor localizes step-index dropdown labels with formatNumber (#214)", async () => {
  const editor = await read("app/TicketEventEditor.tsx");
  assert.match(editor, /import \{ formatNumber \} from "\.\.\/lib\/i18n\/format\.ts";/u);
  assert.doesNotMatch(editor, /t\("ticketEvent\.stepLabel", \{ number: index \+ 1,/u);
  assert.match(
    editor,
    /t\("ticketEvent\.stepLabel", \{ number: formatNumber\(index \+ 1, locale\), type: t\(`ticketEvent\.node\.\$\{node\.type\}`\) \}\)/u,
  );
});
