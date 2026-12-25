import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { readTenantPortalSource } from "./helpers/tenant-portal-source.mjs";
import { readCustomersSource } from "./helpers/customers-source.mjs";

const root = new URL("../", import.meta.url);
const source = (path) => readFile(new URL(path, root), "utf8");

test("automation and routing use bounded catalogs with on-demand details", async () => {
  const [automation, routing] = await Promise.all([
    source("app/BotAutomation.tsx"),
    readCustomersSource(),
  ]);
  assert.match(automation, /\/api\/bot-flows\/catalog\?limit=25/);
  assert.match(automation, /\/api\/bot-flows\/actions\/catalog\?limit=50/);
  assert.match(automation, /\/api\/bot-flows\/\$\{encodeURIComponent\(selectedId\)\}/);
  assert.match(automation, /\/api\/bot-flows\/actions\/\$\{encodeURIComponent\(String\(row\.action_key\)\)\}/);
  assert.doesNotMatch(automation, /fetch\("\/api\/bot-flows", \{ cache: "no-store", signal \}\)/);
  assert.match(routing, /\/api\/client-routing\/catalog\$\{query\}/);
  assert.match(routing, /\/api\/client-routing\/\$\{encodeURIComponent\(selectedId\)\}/);
  assert.doesNotMatch(routing, /fetch\("\/api\/client-routing", \{ cache: "no-store" \}\)/);
});

test("workflow action choices include the next catalog page", async () => {
  const automation = await source("app/BotAutomation.tsx");
  const parsed = ts.createSourceFile("BotAutomation.tsx", automation, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = new Set(["botData", "workflowActions", "catalogData"]);
  const functions = parsed.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text));
  const compiled = ts.transpileModule(functions.map(node => node.getText(parsed)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const first = Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1) }));
  const last = { id: "101" };
  const cursors = [];
  const signal = new AbortController().signal;
  const fetch = async (path, init) => {
    assert.equal(init.signal, signal);
    const url = new URL(path, "https://portal.example.test");
    if (url.pathname.endsWith("/assignments")) return Response.json([]);
    if (url.pathname.endsWith("/actions/catalog")) {
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      return Response.json(cursor === null
        ? { items: first, next_cursor: "catalog/100" }
        : { items: [last], next_cursor: null });
    }
    return Response.json({ items: [], next_cursor: null });
  };
  const botData = new Function("fetch", "fetchBotConversationPage", compiled + ";return botData;")(
    fetch, async () => ({ items: [], next_cursor: null }),
  );

  const [, actions] = await botData(() => "Catalog unavailable", signal);
  assert.deepEqual(actions, { items: [...first, last], next_cursor: null });
  assert.deepEqual(cursors, [null, "catalog/100"]);
});

test("direct assignment attribution is revision fenced", async () => {
  const automation = await source("app/BotAutomation.tsx");
  assert.match(automation, /assignments\/\$\{encodeURIComponent\(String\(attributionTarget\.id\)\)\}\/attribution/);
  assert.match(automation, /agentPrefix: agentPrefix\.trim\(\)/);
  assert.match(automation, /agentIdentityPlacement/);
  assert.match(automation, /expectedRevision: Number\(attributionTarget\.revision\)/);
});

test("delivery rows and details render only projected hold metadata", async () => {
  const [portal, english, arabic] = await Promise.all([
    readTenantPortalSource(),
    source("lib/i18n/messages/en/tenant.ts"),
    source("lib/i18n/messages/ar/tenant.ts"),
  ]);
  assert.match(portal, /row\.hold_reason \? <DeliveryHoldSummary/);
  assert.match(portal, /detail\.hold_reason/);
  assert.match(portal, /row\.available_at\?\?row\.delivery_next_attempt_at/);
  assert.match(portal, /row\.hold_expires_at\?\?row\.delivery_hold_expires_at/);
  for (const messages of [english, arabic]) {
    assert.match(messages, /tenant\.deliveries\.hold\.reason\.waiting_for_inbound/);
    assert.match(messages, /tenant\.deliveries\.hold\.nextAttempt/);
    assert.match(messages, /tenant\.deliveries\.hold\.expires/);
  }
});

test("each delivery note shares its badge's tone (#819)", async () => {
  const [ui, deliveries, css] = await Promise.all([
    source("app/tenant-ui.tsx"),
    source("app/Deliveries.tsx"),
    source("app/globals.css"),
  ]);
  const parsed = ts.createSourceFile("tenant-ui.tsx", ui, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const helpers = ["statusPresentation", "deliveryNoteClass"].map((name) =>
    parsed.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name));
  assert.ok(helpers.every(Boolean), "the note tone comes from the badge's statusPresentation");
  const compiled = ts.transpileModule(helpers.map((node) => node.getText(parsed)).join("\n").replace(/^export /gmu, ""), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const [statusPresentation, deliveryNoteClass] = new Function(`${compiled};return [statusPresentation, deliveryNoteClass];`)();
  const colour = (selector) => css.match(new RegExp(`\\${selector}\\{color:(var\\(--[a-z-]+\\))`, "u"))?.[1];
  for (const state of ["QUEUED", "HELD", "SENDING", "SENT", "DELIVERED", "READ", "FAILED_RETRYABLE", "FAILED_TERMINAL", "OUTCOME_UNKNOWN", "UNRECOGNIZED"]) {
    const tone = statusPresentation(state)[1];
    assert.equal(deliveryNoteClass(state), `delivery-note delivery-note-${tone}`, state);
    assert.equal(colour(`.delivery-note-${tone}`), colour(`.status-${tone}`), `${state} note and badge share the ${tone} colour`);
  }
  // Rows and the drawer give the note and the badge the same state.
  assert.match(ui, /<small className=\{deliveryNoteClass\(row\.state\)\}>[\s\S]*?<Status value=\{row\.state\} \/>/u);
  assert.match(deliveries, /<Status value=\{detail\.state\}\/>[\s\S]*?className=\{`connection-detail-operation-error \$\{deliveryNoteClass\(detail\.state\)\}`\}/u);
});
