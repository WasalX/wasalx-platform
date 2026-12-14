import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { sourceText } from "./helpers/css-source.mjs";

const root = new URL("../", import.meta.url);
const read = async (path) => sourceText(path, await readFile(new URL(path, root), "utf8"));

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
    /\.transitionFields :is\(input:not\(\[type="checkbox"\]\),select\),\.transitionSelect select\{[^}]*block-size:var\(--wx-control-height\);[^}]*padding:0 var\(--wx-space-3\)[;}]/u,
  );
  assert.match(
    css,
    /\.transitionFields input:not\(\[type="checkbox"\]\),\.transitionFields select,\.transitionFields textarea,\.transitionSelect select\{[^}]*border-radius:var\(--wx-radius-control\)[;}]/u,
  );
  assert.match(
    css,
    /\.transitionFields input:focus-visible,\.transitionFields select:focus-visible,\.transitionFields textarea:focus-visible,\.transitionSelect select:focus-visible\{[^}]*outline:2px solid var\(--wx-color-accent\)[;}]/u,
  );
  assert.doesNotMatch(css, /outline:\s*2px solid currentColor/u);
  assert.match(
    css,
    /@media\(forced-colors:active\)\{\.transitionFields input:focus-visible,\.transitionFields select:focus-visible,\.transitionFields textarea:focus-visible,\.transitionSelect select:focus-visible\{outline-color:Highlight\}\}/u,
  );
});

test("deletionForm scopes touch height to coarse pointers", async () => {
  const css = await read("app/platform/PlatformConsole.module.css");
  assert.match(
    css,
    /\.deletionForm :is\(select,input,button\)\{[^}]*min-block-size:var\(--wx-control-height\)[;}]/u,
  );
  assert.match(
    css,
    /\.deletionForm :is\(input:not\(\[type="file"\]\),select\)\{[^}]*block-size:var\(--wx-control-height\);[^}]*padding-block:0[;}]/u,
  );
  assert.match(
    css,
    /@media\(any-pointer:coarse\)\{\.deletionForm :is\(select,input,button\)\{min-block-size:2\.75rem\}\}/u,
  );
});

test("TicketEventEditor uses desktop and coarse sizing", async () => {
  const css = await read("app/TicketEventEditor.css");
  assert.doesNotMatch(css, /min-block-size:\s*3rem/u);
  assert.doesNotMatch(css, /font-size:\s*var\(--wx-font-size-4\)/u);
  assert.match(
    css,
    /\.ticket-event-editor :is\(input,select,textarea\)\{[^}]*font-size:var\(--wx-font-size-3\)[;}]/u,
  );
  assert.match(
    css,
    /\.ticket-event-editor :is\(input:not\(\[type="checkbox"\],\[type="radio"\],\[type="file"\]\),select\)\{[^}]*block-size:var\(--wx-control-height\);[^}]*padding-block:0[;}]/u,
  );
  assert.match(
    css,
    /\.ticket-event-editor :is\(button,summary\)\{[^}]*min-block-size:var\(--wx-control-height\)[;}]/u,
  );
  assert.match(
    css,
    /\.ticket-event-editor label\.ticket-event-check\{[^}]*min-block-size:var\(--wx-control-height\)[;}]/u,
  );
  assert.match(
    css,
    /@media\(any-pointer:coarse\)\{[\s\S]*min-block-size:44px[;}][\s\S]*\}/u,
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

test("TeamAccess organizes summary, URL-synced tabs, and lazy panels without layout shifts (#183, #1380)", async () => {
  const [app, team, workspaceAccess, css] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("app/TeamAccess.tsx"),
    read("app/WorkspaceAccess.tsx"),
    read("app/TeamAccess.css"),
  ]);
  assert.match(team, /import "\.\/TeamAccess\.css";/u);
  assert.match(app, /supportTeams=\{canManageTeam \? <Suspense fallback=\{<SectionLoading \/>\}>\s*<SupportTeams/u);
  const summaryIndex = team.indexOf('<section className="team-summary"');
  const tabsIndex = team.indexOf('className="tabs team-tabs"');
  const invitationsIndex = team.indexOf('t("tenant.team.invitations.title")');
  const supportTeamsIndex = team.indexOf("supportTeams", invitationsIndex);
  const workspaceIndex = team.indexOf("<Suspense fallback={<SectionLoading />}><WorkspaceAccess");
  assert.ok(summaryIndex > 0 && tabsIndex > summaryIndex, "TeamAccess renders summary before the tabs bar");
  assert.ok(invitationsIndex > tabsIndex, "Members & invitations panel renders inside the tabbed workspace");
  assert.match(
    team,
    /activeTab === "teams" && hasSupportTeams \?\s*\(\s*supportTeams\s*\)/u,
    "TeamAccess renders supportTeams inside the teams tabpanel branch",
  );
  assert.ok(
    supportTeamsIndex > invitationsIndex && workspaceIndex > supportTeamsIndex,
    "SupportTeams and WorkspaceAccess render inside their dedicated lazy tabpanels after Invitations",
  );
  assert.match(
    workspaceAccess,
    /<p className="workspace-access-state workspace-access-loading" role="status">\{t\("tenant\.team\.loading"\)\}<\/p>/u,
  );
  assert.match(css, /\.team-layout > \.panel \{\s*margin-block-start: 0;\s*\}/u);
  assert.match(css, /\.team-tab-panel > \.panel \{\s*margin-block-start: 0;\s*\}/u);
  assert.match(css, /\.team-skeleton \{\s*min-block-size: 46rem;\s*\}/u);
  assert.match(css, /\.workspace-access-loading \{\s*min-block-size: 5\.5rem;\s*\}/u);
  assert.match(
    css,
    /@media \(width <= 760px\) \{\s*\.team-skeleton \{\s*min-block-size: 54rem;\s*\}\s*\.workspace-access-loading \{\s*min-block-size: 7\.5rem;\s*\}/u,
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
    /\.inlineFeedback\{flex-direction:column;align-items:flex-start;gap:var\(--wx-space-3\);margin:var\(--wx-space-4\)\}/u,
  );
  assert.match(css, /\.inlineFeedback p\{margin:0\}/u);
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

test("Platform Console keeps live regions free of aria-busy, omits tenant slugs, hides decorative marks, and declares explicit button types (#214)", async () => {
  const [
    platformConsole,
    deletionReview,
    costManagement,
    costStatements,
    transitionOperator,
    platformLoading,
    platformError,
  ] = await Promise.all([
    read("app/platform/PlatformConsole.tsx"),
    read("app/platform/MetaDeletionReview.tsx"),
    read("app/platform/MetaCostManagement.tsx"),
    read("app/platform/MetaCostStatementManagement.tsx"),
    read("app/platform/MetaTransitionOperator.tsx"),
    read("app/platform/PlatformLoading.tsx"),
    read("app/platform/error.tsx"),
  ]);

  // WCAG 4.1.3: no live-region ancestor in interactive Platform Console surfaces sets aria-busy.
  // The support Review button is the one exception: a button is not a live
  // region, and it keeps its visible label while busy (WCAG 2.5.3, #1508).
  const busyReviewButton =
    /<button type="button" className=\{styles\.textButton\} disabled=\{loadingSupport === request\.id\} aria-busy=\{loadingSupport === request\.id \|\| undefined\}/u;
  assert.match(platformConsole, busyReviewButton);
  for (const [name, source] of [
    ["PlatformConsole.tsx", platformConsole.replace(busyReviewButton, "")],
    ["MetaDeletionReview.tsx", deletionReview],
    ["MetaCostManagement.tsx", costManagement],
    ["MetaCostStatementManagement.tsx", costStatements],
    ["MetaTransitionOperator.tsx", transitionOperator],
  ]) {
    assert.doesNotMatch(source, /\baria-busy\b/u, `${name} must not set aria-busy on live regions or their ancestors`);
  }
  assert.match(platformConsole, /<section className=\{styles\.panel\} id="tenants">/u);

  // DESIGN.md #779: SupportDialog never displays tenant slugs alongside workspace names.
  assert.doesNotMatch(platformConsole, /\{tenant\.name\} · \{tenant\.slug\}/u);
  assert.match(
    platformConsole,
    /<option key=\{tenant\.tenant_id\} value=\{tenant\.tenant_id\}>\{tenant\.name\}<\/option>/u,
  );

  // RTL hygiene: localized fallback strings are never wrapped inside <bdi dir="ltr">.
  assert.doesNotMatch(
    costStatements,
    /<bdi dir="ltr">\{[^}]*t\("cost\.pending"\)/u,
    "MetaCostStatementManagement must not wrap localized pending text in dir=ltr",
  );
  assert.match(
    costStatements,
    /current\.preview\.difference===null\?t\("cost\.pending"\):<bdi dir="ltr">\{String\(current\.preview\.difference\)\}<\/bdi>/u,
  );
  assert.doesNotMatch(
    platformConsole,
    /<bdi dir="ltr">\{data\.accountId \?\? t\("platform\.metaRouting\.none"\)\}<\/bdi>/u,
    "PlatformConsole must not wrap localized none fallback in dir=ltr",
  );
  assert.match(
    platformConsole,
    /\{data\.accountId \? <bdi dir="ltr">\{data\.accountId\}<\/bdi> : t\("platform\.metaRouting\.none"\)\}/u,
  );

  // Decorative glyphs and marks carry aria-hidden="true".
  assert.match(platformConsole, /<span className=\{styles\.operatorMark\} aria-hidden="true">WX<\/span>/u);
  assert.match(platformConsole, /<span className=\{styles\.scopeDot\} aria-hidden="true" \/>/u);
  assert.match(platformConsole, /<span className=\{styles\.avatar\} aria-hidden="true">/u);
  assert.match(platformConsole, /<span className=\{styles\.liveDot\} aria-hidden="true" \/>/u);
  assert.match(platformConsole, /<span className=\{styles\.workerEngine\} aria-hidden="true">/u);
  assert.match(platformConsole, /<section className=\{styles\.boundaryNote\}><span aria-hidden="true">i<\/span>/u);
  assert.match(platformConsole, /<div className=\{styles\.consentNote\}><span aria-hidden="true">✓<\/span>/u);
  assert.match(platformConsole, /<div className=\{styles\.warningBox\}><span aria-hidden="true">!<\/span>/u);
  assert.equal(
    platformConsole.match(/<div className=\{styles\.warningBox\}><span aria-hidden="true">i<\/span>/gu)?.length,
    2,
  );
  assert.match(platformConsole, /<span aria-hidden="true"><i style=\{\{ inlineSize: `\$\{progress\}%` \}\} \/><\/span>/u);
  assert.match(platformConsole, /<i aria-hidden="true" \/>\{label \?\? stateLabel\(value, t\)\}/u);
  assert.match(platformLoading, /<span className=\{styles\.operatorMark\} aria-hidden="true">WX<\/span>/u);

  // Every <button> across Platform Console and boundary TSX declares an explicit type attribute.
  const openingTagEnd = (source, start) => {
    let depth = 0;
    let quote = "";
    for (let index = start; index < source.length; index += 1) {
      const char = source[index];
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === '"' || char === "'" || char === "`") {
        quote = char;
      } else if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
      } else if (char === ">" && depth === 0) {
        return index + 1;
      }
    }
    return source.length;
  };
  for (const [name, source] of [
    ["PlatformConsole.tsx", platformConsole],
    ["MetaDeletionReview.tsx", deletionReview],
    ["MetaCostManagement.tsx", costManagement],
    ["MetaCostStatementManagement.tsx", costStatements],
    ["MetaTransitionOperator.tsx", transitionOperator],
    ["PlatformLoading.tsx", platformLoading],
    ["error.tsx", platformError],
  ]) {
    const missingType = [...source.matchAll(/<button\b/gu)]
      .map((match) => source.slice(match.index, openingTagEnd(source, match.index)))
      .filter((tag) => !/\btype="(?:button|submit|reset)"/u.test(tag));
    assert.deepEqual(
      missingType,
      [],
      `${name}: every <button> must declare an explicit type attribute`,
    );
  }
});

test("Platform Console targets, MetaDeletionReview layout, forced-colors rules, and PlatformBoundary tokens hold (#214)", async () => {
  const [css, deletionReview, boundaryCss] = await Promise.all([
    read("app/platform/PlatformConsole.module.css"),
    read("app/platform/MetaDeletionReview.tsx"),
    read("app/platform/PlatformBoundary.module.css"),
  ]);

  // WCAG 2.5.8 desktop target floor (>= 24x24 px) and coarse-pointer 44 px floor via any-pointer: coarse.
  assert.match(
    css,
    /\.operatorCard button,\.textButton\{[^}]*min-inline-size:24px;[^}]*min-block-size:24px[;}]/u,
  );
  assert.match(css, /\.operatorCard button\{display:inline-grid;place-items:center\}/u);
  assert.match(
    css,
    /\.textButton\{display:inline-flex;align-items:center;justify-content:center;padding-inline:var\(--wx-space-1\)\}/u,
  );
  assert.doesNotMatch(css, /@media\(pointer:coarse\)/u);
  const coarseMatches = [...css.matchAll(/^@media\(any-pointer:coarse\)\{(.*)\}$/gmu)];
  const mainCoarseMatch = coarseMatches.find((match) => /min-block-size:44px[;}]/u.test(match[1]));
  assert.ok(mainCoarseMatch, "PlatformConsole.module.css defines a 44 px @media (any-pointer: coarse) block");
  const coarseBlock = mainCoarseMatch[1];
  assert.match(
    coarseBlock,
    /\.operatorCard button,\.rowActions button,\.textButton,\.themeButton,\.localeSwitcher button,\.dialog header>button,\.drawer header>button\{min-inline-size:44px;min-block-size:44px\}/u,
  );
  for (const selector of [
    ".primaryButton",
    ".secondaryButton",
    ".dangerButton",
    ".navigation a",
    ".toolbar :is(input,select)",
    '.formGrid :is(input:not([type="checkbox"],[type="radio"],[type="file"],[type="hidden"]),select)',
    '.routingFields label:has(input[type="checkbox"])',
    '.transitionFields :is(input:not([type="checkbox"]),select)',
    ".transitionFields .transitionCheck",
    ".transitionSelect select",
  ]) {
    assert.ok(coarseBlock.includes(selector), `PlatformConsole coarse-pointer rule includes ${selector}`);
  }
  assert.match(coarseBlock, /min-block-size:44px[;}]/u);
  const routingCheckboxBaseIndex = css.lastIndexOf(
    '.routingFields label:has(input[type="checkbox"]){flex-direction:row;align-items:center;min-block-size:var(--wx-control-height)}',
  );
  assert.ok(routingCheckboxBaseIndex >= 0, "PlatformConsole defines the base routing checkbox label height rule");
  assert.ok(
    mainCoarseMatch.index > routingCheckboxBaseIndex,
    "PlatformConsole coarse-pointer 44 px block follows base routing checkbox label rule so it is not overwritten",
  );
  const deletionBaseIndex = css.lastIndexOf('.deletionForm :is(input:not([type="file"]),select)');
  assert.ok(deletionBaseIndex >= 0, "PlatformConsole defines base deletionForm control rules");
  assert.ok(
    mainCoarseMatch.index > deletionBaseIndex,
    "PlatformConsole coarse-pointer 44 px block follows all form base rules",
  );

  // MetaDeletionReview wraps form actions in styles.deletionActions and styles feedback/empty/pagination states.
  assert.match(
    deletionReview,
    /\{feedback\?<p className=\{styles\.dialogFeedback\} role="alert">\{feedback\}<\/p>:null\}/u,
  );
  assert.match(
    deletionReview,
    /\{page&&!page\.items\.length\?<p className=\{styles\.empty\}>\{t\("platform\.deletion\.empty"\)\}<\/p>:null\}/u,
  );
  assert.match(
    deletionReview,
    /\{page\?\.nextCursor\?<div className=\{styles\.pagination\}><button className=\{styles\.secondaryButton\}/u,
  );
  assert.equal(
    deletionReview.match(/<div className=\{styles\.deletionActions\}>/gu)?.length,
    2,
    "MetaDeletionReview wraps both lookup and review form buttons in styles.deletionActions",
  );
  assert.match(
    css,
    /\.deletionActions\{display:flex;flex-wrap:wrap;align-items:center;gap:var\(--wx-space-2\)\}/u,
  );
  assert.match(
    css,
    /@media\(max-width:48rem\)\{[\s\S]*\.deletionActions\{flex-direction:column;align-items:stretch\}[\s\S]*\}/u,
  );

  // WCAG 1.4.11 forced-colors visibility for progress bars, status/live/scope dots, and dialogs/drawers.
  const forcedBlocks = [...css.matchAll(/^@media\(forced-colors:active\)\{(.*)\}$/gmu)]
    .map((match) => match[1])
    .join("\n");
  assert.match(
    forcedBlocks,
    /\.progress>span\{forced-color-adjust:none;border:1px solid CanvasText;background:Canvas\}/u,
  );
  assert.match(
    forcedBlocks,
    /\.progress i\{forced-color-adjust:none;background:Highlight\}/u,
  );
  assert.match(
    forcedBlocks,
    /\.scopeDot,\.liveDot,\.status i\{forced-color-adjust:none;border:1px solid CanvasText;background:CanvasText;box-shadow:none\}/u,
  );
  assert.match(forcedBlocks, /\.dialog,\.drawer\{border-color:CanvasText;box-shadow:none\}/u);

  // PlatformBoundary.module.css aligns .primaryButton and .authPage with DESIGN.md tokens and coarse sizing.
  assert.doesNotMatch(boundaryCss, /background:\s*var\(--wx-color-text\)/u);
  assert.match(
    boundaryCss,
    /\.primaryButton \{\s*border-color: var\(--wx-color-accent-solid\);\s*background: var\(--wx-color-accent-solid\);\s*color: var\(--wx-color-on-solid\);\s*\}/u,
  );
  assert.match(
    boundaryCss,
    /\.primaryButton:hover \{\s*border-color: var\(--wx-color-accent-solid-hover\);\s*background: var\(--wx-color-accent-solid-hover\);\s*\}/u,
  );
  assert.match(
    boundaryCss,
    /\.authPage \{[\s\S]*background: var\(--wx-color-page\);\s*color: var\(--wx-color-text\);\s*\}/u,
  );
  assert.match(
    boundaryCss,
    /@media \(any-pointer: coarse\) \{\s*\.primaryButton,\s*\.secondaryButton \{\s*min-block-size: 44px;\s*\}\s*\}/u,
  );
});

test("shell targets, desktop sidebar density, forced-colors inactive tabs, and mobile Settings scroll cue hold (#1309)", async () => {
  const globals = await read("app/globals.css");

  // A1: .switch keeps 31x18 visual track with >= 24px fine-pointer hit target and 44x44 coarse target.
  assert.match(
    globals,
    /\.switch\{position:relative;--switch-thumb-offset:13px;flex:0 0 auto;width:31px;height:18px;/u,
  );
  assert.match(
    globals,
    /\.switch::after\{content:"";position:absolute;inset:50% auto auto 50%;width:max\(100%,24px\);height:24px;min-inline-size:24px;min-block-size:24px;translate:-50% -50%;background:transparent;pointer-events:auto\}/u,
  );

  // A1 + A3: coarse-pointer workspace switcher summary is >= 44x44 px and sidebar nav links stay >= 44 px.
  const coarseBlock = globals.match(
    /@media\(any-pointer:coarse\)\{:is\(button:not\(\.switch\),.*?\}\}/u,
  )?.[0];
  assert.ok(coarseBlock, "app/globals.css defines the primary coarse-pointer block");
  assert.match(
    coarseBlock,
    /\.workspace-select summary\{width:auto;min-inline-size:44px;min-block-size:44px\}/u,
  );
  assert.match(
    coarseBlock,
    /\.sidebar nav :is\(button,a\)\{min-block-size:44px\}/u,
  );

  // A1 + A8d: mobile Settings tabs keep >= 24 px fine-pointer width, >= 44 px coarse width, and scroll affordance.
  const phoneSettings = globals.match(
    /@media\(max-width:760px\)\{\.operational-drawer[^\n]*\}/u,
  )?.[0];
  assert.ok(phoneSettings, "app/globals.css defines the mobile Settings tab strip block");
  assert.match(
    phoneSettings,
    /\.settings-nav\{scroll-padding-inline:var\(--wx-space-4\);overscroll-behavior-inline:contain;scrollbar-width:thin;scrollbar-color:var\(--border-strong\) transparent\}/u,
  );
  assert.match(
    phoneSettings,
    /\.settings-nav:not\(\.settings-skeleton-nav\)\{align-items:end;gap:var\(--wx-space-4\);padding-block:0;padding-inline:var\(--wx-space-4\) var\(--wx-space-6\);overflow-y:hidden\}/u,
  );
  assert.match(
    phoneSettings,
    /\.settings-nav:not\(\.settings-skeleton-nav\) button\{min-inline-size:24px;height:48px;padding:0;border-bottom:2px solid transparent;/u,
  );
  assert.match(
    globals,
    /@media\(any-pointer:coarse\)\{\.settings-nav:not\(\.settings-skeleton-nav\) button\{min-inline-size:44px\}\}/u,
  );

  // A7: .search input fills the full control block size rather than measuring 18 px.
  assert.match(
    globals,
    /\.search input\{flex:1;min-width:0;height:100%;min-block-size:0;border:0;background:transparent;color:var\(--text\);font-size:var\(--wx-font-size-1\)\}/u,
  );

  // A3: desktop sidebar nav uses tighter 32 px rows + 1 px gap and subtle non-gradient scroll styling.
  assert.match(
    globals,
    /\.sidebar>nav\{min-height:0;flex:1;gap:1px;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;scrollbar-width:thin;scrollbar-color:var\(--border-strong\) transparent;padding-block-end:var\(--wx-space-2\);scroll-padding-block:var\(--wx-space-2\)\}/u,
  );
  assert.match(
    globals,
    /\.sidebar nav :is\(button,a\)\{height:32px;flex-shrink:0[;}]/u,
  );

  // A8a: forced-colors removes stray 2 px bottom borders from inactive tabs while preserving active Highlight.
  const forcedGlobals =
    [...globals.matchAll(/^@media\(forced-colors:active\)\{(.*)\}$/gmu)].at(-1)?.[1] ?? "";
  assert.match(
    forcedGlobals,
    /\.tabs button:not\(\.active\):not\(\[aria-selected="true"\]\):not\(\[aria-pressed="true"\]\),\s*\.settings-nav:not\(\.settings-skeleton-nav\) button:not\(\.active\):not\(\[aria-selected="true"\]\)\s*\{border-block-end-width:\s*0\}/u,
  );
});

test("Arabic product copy standardizes on WasalX, Platform search avoids slug jargon, and app TSX removes raw U+2301 glyphs (#1309)", async () => {
  const { readdir } = await import("node:fs/promises");
  const [
    enPlatform,
    arPlatform,
    arTenant,
    arAutomation,
    arCases,
    arCommon,
    arAuth,
    arInvitation,
    settings,
    audit,
    globals,
  ] = await Promise.all([
    read("lib/i18n/messages/en/platform.ts"),
    read("lib/i18n/messages/ar/platform.ts"),
    read("lib/i18n/messages/ar/tenant.ts"),
    read("lib/i18n/messages/ar/automation.ts"),
    read("lib/i18n/messages/ar/cases.ts"),
    read("lib/i18n/messages/ar/common.ts"),
    read("lib/i18n/messages/ar/auth.ts"),
    read("lib/i18n/messages/ar/invitation.ts"),
    read("app/TenantSettings.tsx"),
    read("app/Audit.tsx"),
    read("app/globals.css"),
  ]);

  // A8b: product Arabic catalogues standardize on "WasalX" (marketing.ts excluded).
  for (const [name, catalogue] of [
    ["ar/tenant.ts", arTenant],
    ["ar/platform.ts", arPlatform],
    ["ar/automation.ts", arAutomation],
    ["ar/cases.ts", arCases],
    ["ar/common.ts", arCommon],
    ["ar/auth.ts", arAuth],
    ["ar/invitation.ts", arInvitation],
  ]) {
    assert.doesNotMatch(
      catalogue,
      /و?ا?صل إكس/u,
      `${name}: standardize product Arabic brand copy on WasalX`,
    );
  }

  // A8c: Platform Console search placeholder avoids internal "slug" jargon.
  assert.match(
    enPlatform,
    /"platform\.tenants\.searchPlaceholder": "Search workspaces",/u,
  );
  assert.match(
    arPlatform,
    /"platform\.tenants\.searchPlaceholder": "البحث في مساحات العمل",/u,
  );

  // A8d: no raw U+2301 (⌁) glyphs in app TSX; Identity/Privacy/Audit notices use MarketingIcon at --wx-icon-size-inline.
  const rawElectricArrows = [];
  for (const file of await readdir(new URL("app/", root), { recursive: true })) {
    const path = `app/${file.replaceAll("\\", "/")}`;
    if (path.endsWith(".tsx") && (await read(path)).includes("⌁")) {
      rawElectricArrows.push(path);
    }
  }
  assert.deepEqual(
    rawElectricArrows,
    [],
    'use <MarketingIcon name="shield" /> instead of raw Unicode U+2301 (⌁)',
  );
  assert.match(
    settings,
    /<div className="settings-secret-boundary settings-wide"><span aria-hidden="true"><MarketingIcon name="shield" \/><\/span>/u,
  );
  assert.match(
    settings,
    /<span className="privacy-scope-icon" aria-hidden="true"><MarketingIcon name="shield" \/><\/span>/u,
  );
  assert.match(
    settings,
    /<div className="privacy-export-contract"><span aria-hidden="true"><MarketingIcon name="shield" \/><\/span>/u,
  );
  assert.match(
    audit,
    /<div className="audit-export-note"><span aria-hidden="true"><MarketingIcon name="shield" \/><\/span>/u,
  );
  assert.match(
    globals,
    /:is\(\.settings-secret-boundary>span,\.privacy-scope-icon,\.privacy-export-contract>span,\.audit-export-note>span\)>\.marketing-icon\{inline-size:var\(--wx-icon-size-inline\);block-size:var\(--wx-icon-size-inline\);flex:none\}/u,
  );
});
