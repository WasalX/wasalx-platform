import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readBotsSource } from "./helpers/bots-source.mjs";
import ts from "typescript";
import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";
import { readTenantPortalSource } from "./helpers/tenant-portal-source.mjs";
import { readCustomersSource } from "./helpers/customers-source.mjs";

const root = new URL("../", import.meta.url);
function evaluateStatusViews(text) {
  const parsed = ts.createSourceFile("MessageStatus.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const end = parsed.statements.findIndex((node) => ts.isFunctionDeclaration(node) && node.name?.text === "messageStatusView");
  const body = parsed.statements.slice(0, end + 1).filter((node) => !ts.isImportDeclaration(node)).map((node) => node.getText(parsed)).join("\n");
  const compiled = ts.transpileModule(body.replace(/^export /gmu, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(`${compiled};return messageStatusView;`)();
}

const source = (path) => readFile(new URL(path, root), "utf8");

test("automation and routing use bounded catalogs with on-demand details", async () => {
  const [automation, routing] = await Promise.all([
    readBotsSource(),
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
  const automation = await readBotsSource();
  const parsed = ts.createSourceFile("BotAutomation.tsx", automation, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const names = new Set(["botData", "workflowActions", "catalogData"]);
  const functions = parsed.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text));
  const compiled = ts.transpileModule(functions.map(node => node.getText(parsed).replace(/^export /u, "")).join("\n"), {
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
  const automation = await readBotsSource();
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
  assert.match(portal, /row\.available_at\s*\?\?\s*row\.delivery_next_attempt_at/);
  assert.match(portal, /row\.hold_expires_at\s*\?\?\s*row\.delivery_hold_expires_at/);
  for (const messages of [english, arabic]) {
    assert.match(messages, /tenant\.deliveries\.hold\.reason\.waiting_for_inbound/);
    assert.match(messages, /tenant\.deliveries\.hold\.nextAttempt/);
    assert.match(messages, /tenant\.deliveries\.hold\.expires/);
  }
});

test("each delivery note shares its status tag's color (#819)", async () => {
  const [ui, status, css] = await Promise.all([
    source("app/DeliveryTable.tsx"),
    source("app/MessageStatus.tsx"),
    source("app/Deliveries.module.css"),
  ]);
  const views = evaluateStatusViews(status);
  const expected = {
    QUEUED: ["waiting", "amber"], HELD: ["waiting", "amber"], BLOCKED: ["waiting", "amber"],
    CLAIMED: ["sending", "amber"], SENDING: ["sending", "amber"],
    SENT: ["sent", "gray"], DELIVERED: ["delivered", "teal"], READ: ["read", "teal"],
    FAILED_RETRYABLE: ["notSent", "coral"], FAILED_TERMINAL: ["notSent", "coral"],
    OUTCOME_UNKNOWN: ["notConfirmed", "amber"], PRIVACY_CANCELLED: ["canceled", "gray"], UNRECOGNIZED: ["unknown", "gray"],
  };
  for (const [state, [label, hue]] of Object.entries(expected)) {
    const view = views(state);
    assert.deepEqual([view.label, view.hue], [`activity.status.${label}`, hue], state);
    assert.equal(typeof englishMessages[view.label], "string", state);
    assert.equal(typeof arabicMessages[view.label], "string", state);
  }
  // The tag and the note read their color from the same view of the same state.
  assert.match(status, /const \{ filled, hue, icon, label \} = messageStatusView\(state\);[\s\S]*?hue=\{hue\}/u);
  assert.match(ui, /function DeliveryNote[\s\S]*?data-hue=\{messageStatusView\(state\)\.hue\}/u);
  assert.match(css, /\.note \{[^}]*color: var\(--hue-text\)/u);
  assert.match(ui, /<DeliveryNote state=\{row\.state\}>[\s\S]*?<MessageStatus state=\{row\.state\} \/>/u);
});

test("an unconfirmed message is never listed or announced as not sent", async () => {
  const [deliveries, status] = await Promise.all([source("app/Deliveries.tsx"), source("app/MessageStatus.tsx")]);
  const notSent = deliveries.match(/const NOT_SENT = new Set\((\[[^\]]+\])\)/u);
  const waiting = deliveries.match(/const WAITING = new Set\((\[[^\]]+\])\)/u);
  assert.ok(notSent && waiting);
  assert.ok(!JSON.parse(notSent[1]).includes("OUTCOME_UNKNOWN"));
  assert.ok(JSON.parse(waiting[1]).includes("OUTCOME_UNKNOWN"), "it stays in a filter every role can open");
  assert.notEqual(evaluateStatusViews(status)("OUTCOME_UNKNOWN").label, evaluateStatusViews(status)("FAILED_TERMINAL").label);
  assert.match(deliveries, /state === "OUTCOME_UNKNOWN" \? "activity\.banner\.notConfirmed"/u);
  // Trying again from the message itself follows the list's rule: never for an unconfirmed or stopped message.
  assert.match(deliveries, /const canTryAgain=Boolean\(detail\)&&canRetry&&!detail\?\.retry_stopped&&\(detail\?\.state==="FAILED_RETRYABLE"\|\|\(detail\?\.state==="FAILED_TERMINAL"&&detail\.manual_retry_allowed===true\)\);/u);
});
