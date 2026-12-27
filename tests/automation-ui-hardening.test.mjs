import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readBotsSource } from "./helpers/bots-source.mjs";
import { sourceText } from "./helpers/css-source.mjs";
import { readCustomersSource } from "./helpers/customers-source.mjs";

const read = async (path) => sourceText(path, await readFile(new URL(`../${path}`, import.meta.url), "utf8"));

test("workflow editing protects recovery drafts and manages operator focus", async () => {
  const [bot, canvas] = await Promise.all([
    readBotsSource(),
    read("app/WorkflowCanvas.tsx"),
  ]);

  assert.match(bot, /initialSnapshot: serializeWorkflowDraftRecovery|const initialSnapshot = serializeWorkflowDraftRecovery/u);
  assert.match(bot, /const dirty = serializedValue !== initialSnapshot;[\s\S]*dirty \? setConfirmDiscard\(true\) : cancel\(\)/u);
  assert.match(bot, /aria-labelledby="bot-discard-draft-title"/u);
  assert.match(bot, /id="bot-flow-editor-title" tabIndex=\{-1\}/u);
  assert.match(bot, /rememberEditorFocus = useEditorReturnFocus\(editor !== null\)/u);
  assert.match(bot, /rememberEditorFocus\(\s*sourceId \? `bot-flow-version-/u);
  assert.match(bot, /target\.closest\("\.workflow-graph"\)/u);
  assert.match(bot, /<small aria-hidden="true">/u);
  assert.match(bot, /className="sr-only" role="status" aria-live="polite">\s*\{savedSnapshot === serializedValue\s*\? t\("bot\.editor\.draftSaved"\)\s*: ""\}/u);
  // New steps come from one labelled dialog, opened above the canvas or on a path.
  assert.match(bot, /<ModalDialog\s+aria-labelledby="bot-step-picker-title"/u);
  assert.match(canvas, /<button\s+aria-label=\{data\.addLabel\}/u);
  assert.match(canvas, /change\.dragging !== true/u);
  assert.match(canvas, /onNodeDragStop=\{finishNodeDrag\}/u);
  assert.match(bot, /setPresentation\(\(current\) => \{[\s\S]*\.\.\.current\.nodePositions, \[nodeId\]: position/u);
  assert.match(bot, /scrollIntoView\(\{ behavior: "auto", block: "nearest" \}\)/u);
  assert.match(bot, /<FlowSimulator\s+key=\{String\(selected\.flow_version_id\)\}/u);
  assert.match(bot, /<textarea\s+id="bot-simulator-variables"\s+dir="ltr"/u, "simulator JSON keeps left-to-right order on RTL pages");
  assert.match(bot, /<pre dir="ltr" aria-label=\{t\("bot\.flow\.schema\.label"\)\}>/u, "flow schema JSON keeps left-to-right order on RTL pages");
  assert.doesNotMatch(bot, /<code>\{node\.id\}<\/code>/u);
  assert.doesNotMatch(bot, /\{nodeTitle\(node\.type, t\)\} · \{node\.id\}/u);
  assert.match(canvas, /ariaLabel: t\("bot\.canvas\.edge", \{\s*from: stepLabel\(node\.id\),\s*to: stepLabel\(transition\.target\)/u);
});

test("automation validation and assignment blockers stay actionable and field-associated", async () => {
  const bot = await readBotsSource();

  assert.match(bot, /aria-errormessage=\{\s*valuesError \? "bot-simulator-variables-error" : undefined\s*\}/u);
  assert.match(bot, /id="bot-simulator-variables-error"[\s\S]*role="alert"/u);
  assert.match(bot, /t\("bot\.simulator\.valuesInvalid"\)/u);
  assert.doesNotMatch(bot, /problem instanceof Error \? problem\.message : t\("bot\.errors\.simulation"\)/u);
  for (const key of ["noConnection", "noActiveFlow", "noSupportTeam"]) {
    assert.match(bot, new RegExp(`t\\("bot\\.assignments\\.${key}"\\)`, "u"));
  }
  assert.match(bot, /disabled\s*=\s*\{\s*saving\s+\|\|\s+Boolean\(\s*assignmentBlocker\s*,?\s*\)/u);
  const flowEditorValidation = bot.match(/function FlowEditor\([\s\S]*?let error = "";([\s\S]*?)\n {2}\/\/ Functional update/u)?.[1];
  assert.ok(flowEditorValidation, "FlowEditor validation block must be covered");
  assert.match(flowEditorValidation, /operatorFailureMessage\(problem, t\("bot\.errors\.flowInvalid"\)\)/u);
  assert.doesNotMatch(flowEditorValidation, /problem instanceof Error \? problem\.message/u);
  assert.doesNotMatch(bot, /\{String\(row\.current_node_id\)\}/u);
  assert.doesNotMatch(bot, /\{String\(row\.handoff_safe_error\)\}/u);
  assert.doesNotMatch(bot, /row\.action_safe_error \?\?/u);
  assert.doesNotMatch(bot, /\?\.name \?\? String\(row\.zammad_group_id\)/u);
  assert.match(bot, /t\([^;]*"bot\.conversations\.handoffFailed",?\s*\)/u);
  assert.match(bot, /t\("bot\.assignments\.teamUnavailable"\)/u);
  assert.match(bot, /activeExecutionId\.current !== conversationId/u);
  assert.match(bot, /activeExecutionId\s*\.current\s+===\s+conversationId\s+&&\s+!isAbortError\(\s*problem\s*,?\s*\)/u);
  assert.match(bot, /activeExecutionId\.current = ""/u);
  assert.match(bot, /comparisonSettingValue\(\s*setting\.field,\s*setting\.before,\s*baseDefinition/u);
  assert.doesNotMatch(bot, /<bdi>\{String\(setting\.before\)\}<\/bdi>/u);
  assert.match(bot, /workflowEventLabel\(event\.kind, t\)/u);
  assert.match(bot, /workflowStepLabel\(\s*event\s*\.from,\s+executionDefinition/u);
});

test("routing editor focus and sync errors are operator-safe", async () => {
  const routing = await readCustomersSource();

  assert.match(routing, /id="routing-editor-title" tabIndex=\{-1\}/u);
  assert.match(routing, /rememberEditorFocus = useEditorReturnFocus\(editor !== null\)/u);
  assert.match(routing, /rememberEditorFocus\(\s*selected \? `routing-version-[^;]+;\s*setBusy\(true\)/u);
  assert.match(routing, /useEditorEscape\(form, requestClose, \{ disabled: busy \}\)/u);
  assert.match(routing, /t\("routing\.sources\.syncFailed"\)/u);
  assert.doesNotMatch(routing, /String\(state\.safe_error \?\? state\.latest_job_safe_error\)/u);
  assert.match(routing, /const canonicalRaw = useMemo\(\(\) => JSON\.stringify\(value, null, 2\), \[value\]\)/u);
  assert.match(routing, /const updateValue = \(next: ClientRoutingDefinition\) =>/u);
  assert.match(routing, /rawDraft\.base !== canonicalRaw/u);
  assert.match(routing, /routing\.errors\.rawConflict/u);
  assert.match(routing, /aria-errormessage=\{rawError \? "routing-definition-error" : undefined\}/u);
  assert.match(routing, /window\.addEventListener\("beforeunload", protectDraft\)/u);
  assert.match(routing, /aria-labelledby="routing-discard-title"/u);
  assert.match(routing, /data-modal-initial-focus/u);
  assert.match(routing, /key=\{`\$\{String\(selected\.id\)\}:\$\{String\(selected\.revision\)\}:\$\{String\(selected\.snapshot_sha256\)\}`\}/u);
  assert.match(routing, /onChange=\{invalidateSimulation\}/u);
  assert.match(routing, /activeRequest\.current\?\.abort\(\)/u);
  assert.match(routing, /requestFence\.current\.isCurrent\(request\)/u);
  assert.match(routing, /error\.code === "REAUTHENTICATION_REQUIRED"/u);
  assert.doesNotMatch(routing, /requiresRoutingStepUp|reauthenticate\|أعد التحقق/u);
  // The version date sits on its own line, so no visible separator precedes it (#599).
  assert.doesNotMatch(routing, /<span aria-hidden="true"> · <\/span>\s*<small>\s*<span className="sr-only">\{t\("routing\.versions\.createdAt"\)\}/u);
  assert.match(routing, /<span className="sr-only">\s*\{t\("routing\.versions\.createdAt"\)\}(?: |\{" "\})\s*<\/span>\s*<bdi>/u);
});

test("inline editors share the dialog focus origin and restore a usable target", async () => {
  const [modal, ticket, choices] = await Promise.all([
    read("app/ModalDialog.tsx"),
    read("app/TicketEventWorkflows.tsx"),
    read("app/event-rules/Choices.tsx"),
  ]);
  assert.match(ticket, /rememberEditorFocus = useEditorReturnFocus\(draft !== null\)/u);
  assert.match(ticket, /rememberEditorFocus\(\s*sourceId \? `ticket-event-version-/u);
  assert.match(ticket, /useEditorEscape\(draftRef, requestClose,\s*\{[\s\S]*active: draft !== null,\s*disabled: saving,?\s*\}\)/u);
  assert.match(choices, /event\.stopPropagation\(\)/u);
  assert.match(choices, /document\.addEventListener\("keydown", escape, true\)/u);
  assert.match(modal, /active !== document\.body &&\s*active !== document\.documentElement/u);
  const hook = modal.slice(
    modal.indexOf("export function useEditorReturnFocus"),
    modal.indexOf("export function useEditorEscape"),
  );
  assert.match(hook, /const origin = focusOrigin\(\)/u);
  assert.match(hook, /document\.querySelector<HTMLElement>\("#page-record h2\[tabindex\]"\)/u);
  assert.match(hook, /document\.querySelector<HTMLElement>\("main h1"\)/u);
  assert.match(hook, /for \(const target of \[liveOrigin, row, heading\]\)/u);
  assert.match(hook, /target\.focus\(\{ preventScroll: true \}\);\s*if \(document\.activeElement === target\)/u);
});

test("new automation hardening copy is complete in English and Arabic", async () => {
  const [english, arabic] = await Promise.all([
    read("lib/i18n/messages/en/automation.ts"),
    read("lib/i18n/messages/ar/automation.ts"),
  ]);
  for (const key of [
    "bot.simulator.valuesInvalid",
    "bot.assignments.noConnection",
    "bot.assignments.noActiveFlow",
    "bot.assignments.noSupportTeam",
    "bot.assignments.teamUnavailable",
    "bot.conversations.handoffFailed",
    "bot.conversations.stepUnavailable",
    "bot.events.actionSucceeded",
    "bot.events.actionFailed",
    "bot.events.actionRetryRequested",
    "bot.events.handoffCompleted",
    "bot.events.unavailable",
    "bot.editor.draftSaved",
    "bot.editor.close",
    "bot.editor.discardTitle",
    "bot.editor.discardHelp",
    "bot.editor.keepEditing",
    "bot.editor.discard",
    "routing.sources.syncFailed",
    "routing.errors.rawConflict",
    "routing.errors.rawUnapplied",
    "routing.editor.discardTitle",
    "routing.editor.discardHelp",
    "routing.editor.keepEditing",
    "routing.editor.discard",
    "routing.versions.createdAt",
  ]) {
    const pattern = new RegExp(`"${key.replaceAll(".", "\\.")}":`, "u");
    assert.match(english, pattern);
    assert.match(arabic, pattern);
  }
});

test("plugin retries preserve the logical operation key", async () => {
  const bot = await readBotsSource();

  assert.match(bot, /saveIntent = useRef<\{\s*fingerprint: string;\s*credentialKey: string;\s*actionKey: string;?\s*\} \| null>/u);
  assert.match(bot, /"idempotency-key": intent\.credentialKey/u);
  assert.match(bot, /"idempotency-key": intent\.actionKey/u);
  assert.match(bot, /qualificationKey\.current \?\?= crypto\.randomUUID\(\)/u);
  assert.match(bot, /"idempotency-key": qualificationKey\.current/u);
});

test("workflow editor isolates tenant text and formats hint numbers for the locale (#821)", async () => {
  const [bot, canvas, styles, editorStyles, { arabicMessages, englishMessages }] = await Promise.all([
    readBotsSource(),
    read("app/WorkflowCanvas.tsx"),
    read("app/globals.css"),
    read("app/bots/editor/editor.module.css"),
    import("../lib/i18n/messages/index.ts"),
  ]);
  // Tenant-written prompts, captions and labels keep their own direction inside step summaries.
  assert.match(bot, /if \(node\.type === "send_text"\) return isolate\(node\.text\);/u);
  assert.match(bot, /\{\s*prompt: isolate\(node\.prompt\),\s*count:/u);
  assert.match(bot, /if \(node\.type === "request_location"\) return isolate\(node\.prompt\);/u);
  assert.match(bot, /\$\{isolate\(node\.mainMenuReturn\.label\)\}/u);
  assert.match(bot, /key=\{option\.id\}>\s*<button\s+dir="auto"/u, "simulator option labels resolve their own direction");
  assert.match(canvas, /<bdi title=\{data\.label\}>\{data\.label\}<\/bdi>/u, "canvas option labels resolve their own direction");
  // The canvas mirrors in right-to-left: the first branch leaves on the right, and cards read from the right.
  assert.match(canvas, /left: `\$\{data\.rtl \? 100 - share : share\}%`/u);
  assert.match(canvas, /workflowCanvasPosition\(positions\[nodeId\] \?\? layout\[nodeId\]!, direction\)/u);
  assert.match(editorStyles, /\[dir="rtl"\] \.canvas :is\(\.card, \.path\) \{\s*direction: rtl;\s*\}/u);
  // Phones get the readable list of steps; the canvas never zooms past its real size.
  assert.match(bot, /\{phone \? \(\s*<FlowOutline /u);
  assert.match(canvas, /fitViewOptions=\{\{ maxZoom: 1, padding: 0\.12 \}\}/u);
  // The minimap takes its colours from tokens in both themes.
  for (const name of ["mask-background", "mask-stroke", "node-background", "node-stroke"])
    assert.match(styles, new RegExp(`--xy-minimap-${name}-color:(?:var|color-mix)\\(`, "u"), name);
  // Hint numbers come from the shared formatter, so Arabic never mixes digit styles.
  const hints = ["bot.entry.invalid", "bot.welcome.minutesError", "bot.mainMenu.labelError", "bot.keepOpen.minutesHelp", "bot.keepOpen.minutesError", "bot.node.listButtonLabelHelp"];
  for (const key of hints) {
    assert.doesNotMatch(arabicMessages[key], /[0-9٠-٩]/u, `${key} takes its numbers from formatNumber`);
    assert.deepEqual(arabicMessages[key].match(/\{\w+\}/gu)?.sort(), englishMessages[key].match(/\{\w+\}/gu)?.sort(), key);
    assert.match(bot, new RegExp(`t\\("${key.replaceAll(".", "\\.")}", \\{\\s*(?:min|max): formatNumber\\(`, "u"), `${key} passes formatted numbers`);
  }
  // The entry commands help uses the shared hint style.
  assert.match(bot, /<small id="bot-entry-help">\{t\("bot\.entry\.help"\)\}<\/small>/u);
  assert.match(styles, /\.bot-action-inputs>small,\.bot-flow-settings>small\{display:block;/u);
});

