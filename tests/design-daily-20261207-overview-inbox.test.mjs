import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { arabicTenantMessages } from "../lib/i18n/messages/ar/tenant.ts";
import { englishTenantMessages } from "../lib/i18n/messages/en/tenant.ts";
import { createTranslator } from "../lib/i18n/translate.ts";
import { can, tenantRoles } from "../lib/tenant-permissions.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

test("Overview renders Empty state for 0 recent deliveries and neutral setup state for 0/0 connections (#1311)", async () => {
  const app = await read("app/WasalXApp.tsx");
  const overviewStart = app.indexOf("function Overview(");
  const healthStart = app.indexOf("function Health(", overviewStart);
  assert.ok(overviewStart > 0 && healthStart > overviewStart, "Overview function exists in WasalXApp.tsx");
  const overview = app.slice(overviewStart, healthStart);

  // Recent deliveries shows Empty when there are no deliveries instead of a bare table header.
  assert.match(
    overview,
    /\{data\.deliveries\.length \? \(\s*<DeliveryTable rows=\{data\.deliveries\.slice\(0, 4\)\} compact openCase=\{canReadCases \? \(ticket\) => navigate\("inbox", \{ ticket \}\) : undefined\} \/>\s*\) : \(\s*<Empty\s+title=\{t\("tenant\.deliveries\.empty\.title"\)\}\s+body=\{t\("tenant\.deliveries\.empty\.body"\)\}\s*\/>\s*\)\}/u,
  );

  // 0/0 connections uses a neutral setup state with a direct Connect number link rather than green Healthy.
  assert.match(overview, /const noConnections = data\.connections\.length === 0;/u);
  assert.match(
    overview,
    /<b className=\{noConnections \? "" : connectionIssues \|\| noneWorking \? "warning-text" : "positive"\}>/u,
  );
  assert.match(overview, /noConnections\s*\?\s*t\("tenant\.overview\.noNumbersConnected"\)/u);
  assert.match(
    overview,
    /\{t\(noConnections \? "tenant\.connections\.connect" : "tenant\.actions\.viewAll"\)\}/u,
  );
  assert.match(
    overview,
    /\{noConnections \? \(\s*<div className="health-row">[\s\S]*?<span className="status status-neutral">[\s\S]*?\{t\("tenant\.overview\.noNumbersConnected"\)\}[\s\S]*?<button type="button" className="text-button" onClick=\{\(\) => navigate\("connections"\)\}>[\s\S]*?\{t\("tenant\.connections\.connect"\)\}/u,
  );
  // Existing warning tones for length > 0 && working === 0 or degraded connections remain intact.
  assert.match(overview, /const noneWorking = data\.connections\.length > 0 && working === 0;/u);
  assert.match(overview, /warn=\{connectionIssues>0\|\|noneWorking\}/u);
});

test("Overview deduplicates Oldest pending delivery and surfaces inline actionable attention links (#1311)", async () => {
  const app = await read("app/WasalXApp.tsx");
  const overviewStart = app.indexOf("function Overview(");
  const healthStart = app.indexOf("function Health(", overviewStart);
  assert.ok(overviewStart > 0 && healthStart > overviewStart);
  const overview = app.slice(overviewStart, healthStart);

  // Oldest pending delivery appears once in System health, not in Current delivery window or sidebar footer.
  assert.equal(
    app.match(/tenant\.overview\.oldestPendingDelivery/gu)?.length,
    1,
    "Oldest pending delivery must appear once on Overview (in System health)",
  );
  assert.doesNotMatch(
    app,
    /tenant\.health\.oldestPending/u,
    "Sidebar health footer must not repeat Oldest pending delivery",
  );
  assert.match(
    overview,
    /<Health name=\{t\("tenant\.overview\.inProgressDeliveries"\)\} value=\{formatNumber\(inProgressDeliveries, locale\)\} detail=\{t\("tenant\.status\.pendingSendingRetrying"\)\}\/>/u,
  );
  assert.match(
    overview,
    /<Health name=\{t\("tenant\.health\.pendingDeliveries"\)\} value=\{duration\(deliveryHealth\.queue_age_seconds, locale\)\} detail=\{t\("tenant\.overview\.oldestPendingDelivery"\)\} warn=\{Number\(deliveryHealth\.queue_age_seconds\?\?0\)>60\}\/>/u,
  );

  // Inline attention breakdown lists affected connections, deliveries, reviews, and case health with direct links.
  assert.match(
    overview,
    /<section className="panel recent" aria-labelledby="overview-attention-title">/u,
  );
  assert.match(overview, /onOpen: \(\) => navigate\("connections", \{ connection: String\(connection\.id\) \}\)/u);
  assert.match(
    overview,
    /navigate\(\s*"deliveries",\s*review \? \{ workspace: "review", review \} : \{ delivery: String\(delivery\.id\) \},\s*\)/u,
  );
  assert.match(overview, /navigate\("deliveries", \{ workspace: "review", review: String\(review\.id\) \}\)/u);
  assert.match(overview, /if \(canManageTeam\) navigate\("team"\);/u);
  assert.match(
    overview,
    /<div className="health-row" key=\{item\.id\}>[\s\S]*?<small className=\{item\.tone === "danger" \? "danger-text" : "warning-text"\}>[\s\S]*?<button type="button" className="text-button" onClick=\{item\.onOpen\}>/u,
  );
});

test("Inbox access-not-ready recovery button fails closed for non-admins and explains disabled New ticket (#1311)", async () => {
  const [app, workspace, inbox] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("app/InboxWorkspace.tsx"),
    read("app/Inbox.tsx"),
  ]);

  // Only tenant_owner and tenant_admin have both team:read and team:write.
  assert.deepEqual(
    tenantRoles.filter((role) => can(role, "team:read") && can(role, "team:write")),
    ["tenant_owner", "tenant_admin"],
  );
  assert.match(
    app,
    /onOpenTeamAccess=\{canReadTeam && canManageTeam \? \(\) => navigate\("team"\) : undefined\}/u,
  );
  assert.match(app, /canManageTeam=\{canReadTeam && canManageTeam\}/u);
  assert.match(workspace, /onOpenTeamAccess\?: \(\) => void;/u);
  assert.match(workspace, /onOpenTeamAccess=\{onOpenTeamAccess\}/u);

  // Inbox shows the secondary Open Team & access button only when access is denied and callback is provided.
  assert.equal(
    inbox.match(
      /\{denied && onOpenTeamAccess \? <button type="button" className="wx-button wx-button-secondary" onClick=\{onOpenTeamAccess\}>\{t\("tenant\.actions\.openTeamAccess"\)\}<\/button> : null\}/gu,
    )?.length,
    2,
    "Both top and inline Inbox access alerts offer Open Team & access for permitted users",
  );

  // Disabled New ticket button exposes accessible context when conversation access is not ready.
  assert.match(
    inbox,
    /disabled=\{!createReady \|\| denied\} aria-describedby=\{denied \? "inbox-new-ticket-unavailable" : undefined\} title=\{newTicketAccessNote\}/u,
  );
  assert.match(
    inbox,
    /\{canWrite && denied \? <small id="inbox-new-ticket-unavailable" className=\{styles\.notice\}>\{newTicketAccessNote\}<\/small> : null\}/u,
  );
});

test("Singular English pluralization and Arabic MSA parity hold for Overview and Inbox recovery keys (#1311)", async () => {
  const app = await read("app/WasalXApp.tsx");
  assert.match(
    app,
    /connectionIssues === 1\s*\?\s*"tenant\.overview\.requireAction\.one"\s*:\s*"tenant\.overview\.requireAction"/u,
  );
  assert.match(
    app,
    /connectionIssues === 1\s*\?\s*"tenant\.health\.requireRecovery\.one"\s*:\s*"tenant\.health\.requireRecovery"/u,
  );

  const en = createTranslator(englishTenantMessages);
  const ar = createTranslator(arabicTenantMessages);

  assert.equal(en("tenant.overview.requireAction.one", { count: "1" }), "1 requires action");
  assert.equal(en("tenant.overview.requireAction", { count: "2" }), "2 require action");
  assert.equal(en("tenant.health.requireRecovery.one", { count: "1" }), "1 requires recovery");
  assert.equal(en("tenant.health.requireRecovery", { count: "3" }), "3 require recovery");
  assert.equal(en("tenant.overview.noNumbersConnected"), "No numbers connected");
  assert.equal(ar("tenant.overview.noNumbersConnected"), "لا توجد أرقام متصلة");
  assert.equal(en("tenant.actions.openTeamAccess"), "Open Team & access");
  assert.equal(ar("tenant.actions.openTeamAccess"), "فتح الفريق والصلاحيات");

  const addedKeys = [
    "tenant.actions.openTeamAccess",
    "tenant.overview.requireAction.one",
    "tenant.overview.noNumbersConnected",
    "tenant.overview.inProgressDeliveries",
    "tenant.overview.attention.title",
    "tenant.overview.attention.description",
    "tenant.overview.attention.viewConnection",
    "tenant.overview.attention.viewDelivery",
    "tenant.overview.attention.openReviews",
    "tenant.overview.attention.more",
    "tenant.overview.attention.more.one",
    "tenant.health.allServicesReady",
    "tenant.health.requireRecovery.one",
    "tenant.inbox.newTicketAccessRequired",
  ];
  for (const key of addedKeys) {
    assert.ok(englishTenantMessages[key], `Missing EN key: ${key}`);
    assert.ok(arabicTenantMessages[key], `Missing AR key: ${key}`);
    assert.doesNotMatch(
      arabicTenantMessages[key],
      /وصل إكس/u,
      `Arabic product copy must use WasalX brand consistently (${key})`,
    );
  }
});
