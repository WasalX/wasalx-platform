import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { sourceText } from "./helpers/css-source.mjs";
import { runInNewContext } from "node:vm";

import {
  arabicMessages,
  englishMessages,
} from "../lib/i18n/messages/index.ts";
import { arabicCaseMessages } from "../lib/i18n/messages/ar/cases.ts";
import { arabicTenantMessages } from "../lib/i18n/messages/ar/tenant.ts";
import { englishCaseMessages } from "../lib/i18n/messages/en/cases.ts";
import { englishTenantMessages } from "../lib/i18n/messages/en/tenant.ts";
import { createTranslator } from "../lib/i18n/translate.ts";
import { can, tenantRoles } from "../lib/tenant-permissions.ts";
import {
  buildUpdatedViewUrl,
  isCurrentUrlView,
  readUrlEnumParam,
  readUrlQueryParam,
} from "../app/url-view-state.ts";

const root = new URL("../", import.meta.url);
const read = async (path) => sourceText(path, await readFile(new URL(path, root), "utf8"));

test("Overview empty deliveries and 0/0 connections (#1311)", async () => {
  const app = await read("app/WasalXApp.tsx");
  const overviewStart = app.indexOf("function Overview(");
  const healthStart = app.indexOf("function Health(", overviewStart);
  assert.ok(overviewStart > 0 && healthStart > overviewStart);
  const overview = app.slice(overviewStart, healthStart);

  // Recent deliveries shows Empty when there are no deliveries.
  assert.match(
    overview,
    /\{data\.deliveries\.length \? \(\s*<DeliveryTable rows=\{data\.deliveries\.slice\(0, 4\)\} compact openCase=\{canReadCases \? \(ticket\) => navigate\("inbox", \{ ticket \}\) : undefined\} \/>\s*\) : \(\s*<Empty\s+title=\{t\("tenant\.deliveries\.empty\.title"\)\}\s+body=\{t\("tenant\.deliveries\.empty\.body"\)\}\s*\/>\s*\)\}/u,
  );

  // Only owners and admins have connection:write for connection setup CTAs.
  assert.deepEqual(
    tenantRoles.filter((role) => can(role, "connection:write")),
    ["tenant_owner", "tenant_admin"],
  );
  assert.match(app, /<Overview[\s\S]*?canConfigure=\{canConfigure\}/u);

  // 0/0 connections uses a neutral setup state with a role-gated CTA.
  assert.match(
    overview,
    /const noConnections = data\.connections\.length === 0;/u,
  );
  assert.match(
    overview,
    /<b className=\{noConnections \? "" : connectionIssues \|\| noneWorking \? "warning-text" : "positive"\}>/u,
  );
  assert.match(
    overview,
    /noConnections\s*\?\s*t\("tenant\.overview\.noNumbersConnected"\)/u,
  );
  assert.match(
    overview,
    /\{t\(noConnections && canConfigure \? "tenant\.overview\.openConnections" : "tenant\.actions\.viewAll"\)\}/u,
  );
  assert.match(
    overview,
    /\{noConnections \? \(\s*<div className="health-row">[\s\S]*?<span className="status status-neutral">[\s\S]*?\{t\("tenant\.overview\.noNumbersConnected"\)\}[\s\S]*?<button type="button" className="text-button" onClick=\{\(\) => navigate\("connections"\)\}>[\s\S]*?\{t\(canConfigure \? "tenant\.overview\.openConnections" : "tenant\.actions\.viewAll"\)\}/u,
  );
  assert.match(
    overview,
    /\{noConnections && canConfigure && onConnect \? \(\s*<section\s+className="panel recent connections-panel overview-setup-panel"[\s\S]*?t\("tenant\.connections\.connect"\)[\s\S]*?\) : null\}/u,
    "Overview renders Connect number only in the 0/0 setup panel for configurators",
  );
  const systemHealthSection = overview.slice(
    overview.indexOf('<section className="panel" id="system-health">'),
  );
  assert.doesNotMatch(
    systemHealthSection,
    /tenant\.connections\.connect/u,
    "Overview system health keeps Open connections/View all without duplicating Connect number",
  );
  // Existing warning tones for length > 0 && working === 0 remain intact.
  assert.match(
    overview,
    /const noneWorking = data\.connections\.length > 0 && working === 0;/u,
  );
  assert.match(overview, /warn=\{connectionIssues>0\|\|noneWorking\}/u);

  // Sidebar health subtitle stays consistent when coreHealthy is false.
  assert.match(
    app,
    /zammadState !== "WORKING"\s*\?\s*t\("tenant\.notifications\.caseAttentionBody"\)[\s\S]*?:\s*coreHealthy\s*\?\s*t\("tenant\.health\.allServicesReady"\)\s*:\s*t\("tenant\.health\.reviewSystemHealth"\)/u,
  );
});

test("Overview pending delivery dedupe and attention (#1311)", async () => {
  const [app, connectionsView, tenantUi] = await Promise.all(["app/WasalXApp.tsx", "app/Connections.tsx", "app/tenant-ui.tsx"].map(read));
  const notificationsStart = app.indexOf("function NotificationCenter(");
  const overviewStart = app.indexOf("function Overview(");
  const healthStart = app.indexOf("function Health(", overviewStart);
  const connectionsStart = connectionsView.indexOf("export function Connections(");
  assert.ok(
    notificationsStart > 0 &&
      overviewStart > notificationsStart &&
      healthStart > overviewStart &&
      connectionsStart > 0,
  );
  const notifications = app.slice(notificationsStart, overviewStart);
  const overview = app.slice(overviewStart, healthStart);
  const connections = connectionsView.slice(connectionsStart);

  // Oldest pending delivery appears once in System health only.
  assert.equal(
    app.match(/tenant\.overview\.oldestPendingDelivery/gu)?.length,
    1,
    "Oldest pending delivery must appear once on Overview",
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

  // Review workspace targets and review-queue items are gated on review:read.
  assert.equal(can("agent", "review:read"), false);
  assert.deepEqual(
    tenantRoles.filter((role) => can(role, "review:read")),
    ["tenant_owner", "tenant_admin", "supervisor", "auditor"],
  );
  assert.match(
    app,
    /<NotificationCenter data=\{dashboardData\} navigate=\{navigate\} canReadReview=\{canReadReview\} \/>/u,
  );
  assert.match(app, /<Overview[\s\S]*?canReadReview=\{canReadReview\}/u);
  assert.match(
    notifications,
    /target:\s*canReadReview && String\(delivery\.state\) === "OUTCOME_UNKNOWN"/u,
  );
  assert.match(
    notifications,
    /\.\.\.\(canReadReview\s*\?\s*\[\s*\.\.\.unmatchedReviews\(data\)\.map/u,
  );
  assert.match(
    notifications,
    /\.\.\.\(canReadReview && data\.reviewQueueAvailable === false/u,
  );

  // Working-but-not-ready connections reuse one reason helper in both views.
  assert.match(
    tenantUi,
    /const connectionNotReadyReasonKey = \(row: RecordRow\) =>[\s\S]*?"tenant\.connection\.guidance\.metaRoutingRequired\.title"[\s\S]*?"tenant\.connection\.guidance\.metaRoutingHeld\.title"[\s\S]*?"tenant\.connections\.inboundNotVerified"/u,
  );
  assert.match(
    overview,
    /const notReadyWorking = state === "WORKING" && !connectionIsReady\(connection\);[\s\S]*?detail: t\(notReadyWorking \? connectionNotReadyReasonKey\(connection\) : statusKey\)/u,
  );
  assert.match(
    connections,
    /<small className="warning-text">\s*\{t\(connectionNotReadyReasonKey\(row\)\)\}\s*<\/small>/u,
  );

  // Inline attention breakdown links directly to affected views.
  assert.match(
    overview,
    /<section className="panel recent" aria-labelledby="overview-attention-title">/u,
  );
  assert.match(
    overview,
    /onOpen: \(\) => navigate\("connections", \{ connection: String\(connection\.id\) \}\)/u,
  );
  assert.match(
    overview,
    /navigate\(\s*"deliveries",\s*canReadReview && review \? \{ workspace: "review", review \} : \{ delivery: String\(delivery\.id\) \},\s*\)/u,
  );
  assert.match(
    overview,
    /canReadReview && openUnmatchedReviews\.length > 0[\s\S]*?navigate\("deliveries", \{ workspace: "review", review: String\(review\.id\) \}\)/u,
  );
  assert.match(
    overview,
    /else if \(canReadReview && reviewIssues\) navigate\("deliveries", \{ workspace: "review" \}\);/u,
  );
  assert.match(overview, /if \(canManageTeam\) navigate\("team"\);/u);
  assert.match(
    overview,
    /<div className="health-row" key=\{item\.id\}>[\s\S]*?<small className=\{item\.tone === "danger" \? "danger-text" : "warning-text"\}>[\s\S]*?<button type="button" className="text-button" onClick=\{item\.onOpen\}>/u,
  );
  const attentionStart = overview.indexOf("const attentionItems:");
  const attentionEnd = overview.indexOf(
    "const visibleAttentionItems =",
    attentionStart,
  );
  assert.ok(attentionStart > 0 && attentionEnd > attentionStart);
  const attentionBlock = overview.slice(attentionStart, attentionEnd);
  assert.match(
    attentionBlock,
    /actionLabel:\s*t\("tenant\.overview\.attention\.viewConnection"\)/u,
  );
  assert.doesNotMatch(
    attentionBlock,
    /tenant\.setup\.actions\.view|tenant\.metaSignup\.view|tenant\.overview\.openConnections/u,
    "Overview attention actions must not reuse setup or connections CTA keys",
  );
});

test("Inbox recovery action and New conversation note (#1311)", async () => {
  const [app, workspace, inbox, list] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("app/InboxWorkspace.tsx"),
    read("app/Inbox.tsx"),
    read("app/conversation/ConversationList.tsx"),
  ]);

  // Only tenant_owner and tenant_admin have both team:read and team:write.
  assert.deepEqual(
    tenantRoles.filter(
      (role) => can(role, "team:read") && can(role, "team:write"),
    ),
    ["tenant_owner", "tenant_admin"],
  );
  assert.match(
    app,
    /onOpenTeamAccess=\{canReadTeam && canManageTeam \? \(\) => navigate\("team"\) : undefined\}/u,
  );
  assert.match(app, /canManageTeam=\{canReadTeam && canManageTeam\}/u);
  assert.match(workspace, /onOpenTeamAccess\?: \(\) => void;/u);
  assert.equal(
    workspace.match(/onOpenTeamAccess=\{onOpenTeamAccess\}/gu)?.length,
    2,
    "Both the list and the open conversation receive it",
  );

  // Secondary Open Team & access button renders only when denied and allowed.
  assert.match(
    inbox,
    /\{denied && onOpenTeamAccess \? \(\s*<Button onClick=\{onOpenTeamAccess\}>\s*\{t\("tenant\.actions\.openTeamAccess"\)\}\s*<\/Button>\s*\) : null\}/u,
  );
  assert.match(
    list,
    /\{problem === "denied" && onOpenTeamAccess \? \(\s*<button\s+className="wx-button wx-button-secondary"\s+onClick=\{onOpenTeamAccess\}\s+type="button"\s*>\s*\{t\("inboxList\.openAccess"\)\}\s*<\/button>\s*\) : null\}/u,
  );

  // Disabled New conversation is described by the denied alert.
  assert.match(
    list,
    /aria-describedby=\{\s*problem === "denied" \? "inbox-list-problem" : undefined\s*\}[\s\S]*?disabled=\{problem === "denied"\}/u,
  );
  assert.match(list, /role="alert">\s*<p id="inbox-list-problem">/u);
});

test("Overview and Inbox i18n plural and Arabic parity (#1311)", async () => {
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

  assert.equal(
    en("tenant.overview.requireAction.one", { count: "1" }),
    "1 requires action",
  );
  assert.equal(
    en("tenant.overview.requireAction", { count: "2" }),
    "2 require action",
  );
  assert.equal(
    en("tenant.health.requireRecovery.one", { count: "1" }),
    "1 requires recovery",
  );
  assert.equal(
    en("tenant.health.requireRecovery", { count: "3" }),
    "3 require recovery",
  );
  assert.equal(
    en("tenant.overview.noNumbersConnected"),
    "No numbers connected",
  );
  assert.equal(ar("tenant.overview.noNumbersConnected"), "لا توجد أرقام متصلة");
  assert.equal(en("tenant.overview.openConnections"), "Open connections");
  assert.equal(ar("tenant.overview.openConnections"), "فتح الاتصالات");
  assert.equal(
    en("tenant.health.reviewSystemHealth"),
    "Review connection and delivery health",
  );
  assert.equal(
    ar("tenant.health.reviewSystemHealth"),
    "راجع سلامة الاتصالات وعمليات التسليم",
  );
  assert.equal(en("tenant.actions.openTeamAccess"), "Open Team & access");
  assert.equal(ar("tenant.actions.openTeamAccess"), "فتح الفريق والصلاحيات");
  assert.equal(
    en("tenant.overview.attention.viewConnection"),
    "Inspect connection",
  );
  assert.equal(ar("tenant.overview.attention.viewConnection"), "فحص الاتصال");
  assert.equal(
    en("tenant.overview.attention.viewDelivery"),
    "Inspect delivery",
  );
  assert.equal(ar("tenant.overview.attention.viewDelivery"), "فحص التسليم");

  // Overview attention CTAs must stay distinct from setup-dialog and
  // connections-navigation labels in both locales to avoid accessible-name
  // collisions when onboarding opens over Overview (#1343).
  const attentionActionKeys = [
    "tenant.overview.attention.viewConnection",
    "tenant.overview.attention.viewDelivery",
    "tenant.overview.attention.openReviews",
    "tenant.actions.openTeamAccess",
    "tenant.actions.viewDetails",
  ];
  const conflictingOverviewKeys = [
    "tenant.setup.actions.view",
    "tenant.setup.actions.start",
    "tenant.setup.actions.continue",
    "tenant.setup.actions.back",
    "tenant.setup.actions.cancel",
    "tenant.setup.actions.close",
    "tenant.metaSignup.view",
    "tenant.overview.openConnections",
  ];
  const locales = [
    { locale: "en", translate: en },
    { locale: "ar", translate: ar },
  ];
  for (const { locale, translate } of locales) {
    for (const attentionKey of attentionActionKeys) {
      const attentionLabel = translate(attentionKey).toLowerCase();
      for (const otherKey of conflictingOverviewKeys) {
        const otherLabel = translate(otherKey).toLowerCase();
        assert.equal(
          attentionLabel.includes(otherLabel) ||
            otherLabel.includes(attentionLabel),
          false,
          `${locale} ${attentionKey} must not collide with ${otherKey}`,
        );
      }
    }
  }

  const addedKeys = [
    "tenant.actions.openTeamAccess",
    "tenant.overview.requireAction.one",
    "tenant.overview.noNumbersConnected",
    "tenant.overview.openConnections",
    "tenant.overview.inProgressDeliveries",
    "tenant.overview.attention.title",
    "tenant.overview.attention.description",
    "tenant.overview.attention.viewConnection",
    "tenant.overview.attention.viewDelivery",
    "tenant.overview.attention.openReviews",
    "tenant.overview.attention.more",
    "tenant.overview.attention.more.one",
    "tenant.health.allServicesReady",
    "tenant.health.reviewSystemHealth",
    "tenant.health.requireRecovery.one",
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

test("Inbox and GroupInbox guard deep-link loading before unavailable (#1347)", async () => {
  const [inbox, groupInbox] = await Promise.all([
    read("app/Inbox.tsx"),
    read("app/GroupInbox.tsx"),
  ]);

  assert.match(
    inbox,
    /const conversationLoading =\s*opening \|\|\s*\(loading && Boolean\(selectedNumber\) && !detail\) \|\|\s*Boolean\(active && selectedId && !detail && settledDetailId !== selectedId\);/u,
  );
  assert.match(
    inbox,
    /<div\s+aria-busy=\{conversationLoading\}\s+className=\{styles\.conversation\}/u,
  );
  assert.match(
    inbox,
    /\{conversationLoading \? \(\s*<p className=\{styles\.empty\}>\{t\("conversation\.loading"\)\}<\/p>\s*\) : detail \? \(\s*<>/u,
  );
  assert.match(
    inbox,
    /if \(!selectedId\) \{\s*setSettledDetailId\(null\);\s*setOpening\(false\);\s*return;\s*\}/u,
  );
  assert.match(
    inbox,
    /setSettledDetailId\(selectedId\);\s*setOpening\(false\);/u,
  );

  assert.match(
    groupInbox,
    /const \[loading, setLoading\] = useState\(\(\) => Boolean\(selectedGroup\)\)/u,
  );
  assert.match(
    groupInbox,
    /const groupLoading = \(loading && Boolean\(selectedGroup\) && group\?\.id !== selectedGroup\) \|\| Boolean\(active && selectedGroup && group\?\.id !== selectedGroup && settledGroupId !== selectedGroup && !denied\);/u,
  );
  assert.match(
    groupInbox,
    /<div className="wx-group-conversation" aria-busy=\{groupLoading\}>/u,
  );
  assert.match(
    groupInbox,
    /\{groupLoading \|\| !group \? <>[\s\S]*?\{groupLoading \? <p className="wx-group-state" role="status">\{t\("groups\.loading"\)\}<\/p>\s*: <EmptyNote icon="chat" title=\{t\(selectedGroup \? "groups\.unavailable" : "groups\.choose"\)\} \/>\}\s*<\/> : <>/u,
  );
});

test("Inbox and GroupInbox keep loaded detail mounted during list refresh (#1383)", async () => {
  const [inbox, groupInbox] = await Promise.all([
    read("app/Inbox.tsx"),
    read("app/GroupInbox.tsx"),
  ]);

  const conversationExpr = inbox.match(
    /const conversationLoading =\s*([^;]+);/u,
  )?.[1];
  assert.ok(conversationExpr, "Missing conversationLoading in app/Inbox.tsx");
  const evalConversationLoading = (context) =>
    runInNewContext(`Boolean(${conversationExpr})`, context);

  // Background sidebar LIST refresh while detail is loaded must not unmount detail or FullTicketArticle.
  assert.equal(
    evalConversationLoading({
      opening: false,
      loading: true,
      selectedNumber: "1042",
      active: true,
      selectedId: "42",
      detail: { id: "42", number: "1042" },
      settledDetailId: "42",
    }),
    false,
    "Background LIST refresh must keep already-loaded Inbox detail mounted",
  );
  // Initial deep-link LIST load before detail resolves must still show loading (#1347).
  assert.equal(
    evalConversationLoading({
      opening: false,
      loading: true,
      selectedNumber: "1042",
      active: true,
      selectedId: undefined,
      detail: null,
      settledDetailId: null,
    }),
    true,
    "Initial deep-link LIST load must keep showing loading before detail arrives",
  );
  // Switching to a different ticket clears detail and shows loading until SHOW settles.
  assert.equal(
    evalConversationLoading({
      opening: false,
      loading: false,
      selectedNumber: "1043",
      active: true,
      selectedId: "43",
      detail: null,
      settledDetailId: "42",
    }),
    true,
  );
  // Settled missing deep-link stops loading so unavailable copy renders.
  assert.equal(
    evalConversationLoading({
      opening: false,
      loading: false,
      selectedNumber: "9999",
      active: true,
      selectedId: undefined,
      detail: null,
      settledDetailId: null,
    }),
    false,
  );

  const groupExpr = groupInbox.match(/const groupLoading = ([^;]+);/u)?.[1];
  assert.ok(groupExpr, "Missing groupLoading in app/GroupInbox.tsx");
  const evalGroupLoading = (context) =>
    runInNewContext(`Boolean(${groupExpr})`, context);

  // Background refresh while selected group detail is loaded must keep group detail mounted.
  assert.equal(
    evalGroupLoading({
      loading: true,
      active: true,
      selectedGroup: "g1",
      group: { id: "g1" },
      settledGroupId: "g1",
      denied: false,
    }),
    false,
    "Background refresh must keep already-loaded GroupInbox detail mounted",
  );
  // Initial deep-link load before group detail arrives must still show loading (#1347).
  assert.equal(
    evalGroupLoading({
      loading: true,
      active: true,
      selectedGroup: "g1",
      group: null,
      settledGroupId: null,
      denied: false,
    }),
    true,
    "Initial deep-link load must keep showing loading before group detail arrives",
  );
  // Switching to another group shows loading immediately even before the prior group clears.
  assert.equal(
    evalGroupLoading({
      loading: false,
      active: true,
      selectedGroup: "g2",
      group: { id: "g1" },
      settledGroupId: "g1",
      denied: false,
    }),
    true,
  );
  // Settled unavailable deep-link stops loading so unavailable copy renders.
  assert.equal(
    evalGroupLoading({
      loading: false,
      active: true,
      selectedGroup: "g9",
      group: null,
      settledGroupId: "g9",
      denied: false,
    }),
    false,
  );
});

test("Inbox and GroupInbox isolate mixed-script card text with inline bdi (#1347)", async () => {
  const [inbox, row, privateThread, groupInbox, header, thread, composerParts, details] =
    await Promise.all([
      read("app/Inbox.tsx"),
      read("app/conversation/ConversationRow.tsx"),
      read("app/conversation/Thread.tsx"),
      read("app/GroupInbox.tsx"),
      read("app/conversation/ConversationHeader.tsx"),
      read("app/conversation/GroupThread.tsx"),
      read("app/conversation/GroupComposerParts.tsx"),
      read("app/conversation/GroupDetails.tsx"),
    ]);

  assert.match(row, /<b className=\{styles\.name\} dir="auto">\s*\{item\.name\}\s*<\/b>/u);
  assert.match(row, /<bdi>#\{item\.ticket_number\}<\/bdi>/u);
  assert.match(privateThread, /<bdi dir="auto">\{detail\.title\}<\/bdi>/u);
  assert.match(
    inbox,
    /<ConversationHeader\s[\s\S]*?name=\{detail \? name : `#\$\{selectedNumber\}`\}/u,
  );
  assert.match(inbox, /<bdi>#\{detail\.number\}<\/bdi>/u);
  assert.doesNotMatch(
    `${inbox}${row}${privateThread}`,
    /<(?:strong|small|h2)\b[^>]*\bdir="auto"/u,
    "Inbox block titles and metadata inherit document direction and wrap dynamic text in bdi",
  );

  // The group name goes to the shared header; people, quotes and files isolate theirs.
  assert.match(
    groupInbox,
    /<ConversationHeader name=\{group\.name\} group headingRef=\{heading\}/u,
  );
  assert.match(header, /<h2[^>]*>\s*<bdi>\{name\}<\/bdi>\s*<\/h2>/u);
  assert.match(composerParts, /<bdi>\{person\.name\}<\/bdi>/u);
  assert.match(composerParts, /<bdi>\{file\.filename\}<\/bdi>/u);
  assert.match(details, /<bdi dir="auto">\{name\}<\/bdi>/u);
  for (const source of [groupInbox, header, thread, composerParts, details])
    assert.doesNotMatch(
      source,
      /<(?:b|h2)\b[^>]*\bdir="auto"/u,
      "Group titles inherit document direction and wrap dynamic text in bdi",
    );
});

test("Arabic BiDi isolation, singular grammar, and Delivery channel copy (#1347)", async () => {
  const [deliveries, app] = await Promise.all([
    read("app/Deliveries.tsx"),
    read("app/WasalXApp.tsx"),
  ]);
  const arTenant = createTranslator(arabicTenantMessages);
  const arCases = createTranslator(arabicCaseMessages);
  const enCases = createTranslator(englishCaseMessages);

  assert.equal(
    arTenant("tenant.notifications.deliveryReview", { reference: "#32003" }),
    "يحتاج التسليم \u2068#32003\u2069 إلى الانتباه",
  );
  assert.equal(
    arTenant("tenant.deliveries.table.openCase", { reference: "#32003" }),
    "فتح الحالة \u2068#32003\u2069",
  );
  assert.equal(
    arCases("groups.ticketSaved", { number: "32003" }),
    "فُتحت الحالة \u2066#32003\u2069",
  );
  assert.equal(
    arTenant("tenant.notifications.deliveryReview", {
      reference: arTenant("tenant.deliveries.table.noCase"),
    }),
    "يحتاج التسليم \u2068لا توجد حالة دعم\u2069 إلى الانتباه",
  );
  assert.equal(
    app.match(/t\("tenant\.notifications\.deliveryReview"/gu)?.length,
    2,
    "Overview Attention and NotificationCenter both use deliveryReview",
  );

  assert.equal(
    arTenant("tenant.notifications.needReview.one", { count: "١" }),
    "يحتاج عنصر واحد إلى المراجعة",
  );
  assert.doesNotMatch(
    arabicTenantMessages["tenant.notifications.needReview.one"],
    /عناصر/u,
  );
  assert.equal(arTenant("tenant.deliveries.detail.receipts.one"), "تأكيد");
  assert.notEqual(
    arabicTenantMessages["tenant.deliveries.detail.receipts.one"],
    arabicTenantMessages["tenant.deliveries.detail.receipts"],
  );

  assert.match(
    deliveries,
    /<dt>\{t\("tenant\.deliveries\.detail\.channel"\)\}<\/dt><dd>\{t\("inbox\.channel\.whatsapp"\)\}<\/dd>/u,
  );
  assert.doesNotMatch(deliveries, /<dd>WhatsApp<\/dd>/u);
  assert.equal(enCases("inbox.channel.whatsapp"), "WhatsApp");
  assert.equal(arCases("inbox.channel.whatsapp"), "واتساب");
});

test("Team view organizes 3 URL-synced tabs, count badges, member search, and RBAC (#1380)", async () => {
  const [app, team, supportTeams, teamCss, tenantUi] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("app/TeamAccess.tsx"),
    read("app/SupportTeams.tsx"),
    read("app/TeamAccess.css"),
    read("app/tenant-ui.tsx"),
  ]);

  // URL round-trip and unknown/restricted tab fallbacks.
  const allTeamTabs = ["members", "teams", "accounts"];
  const readOnlyTeamTabs = ["members", "accounts"];
  assert.equal(
    readUrlEnumParam("?view=team&tab=teams", "tab", allTeamTabs, "members"),
    "teams",
  );
  assert.equal(
    readUrlEnumParam("?view=team&tab=accounts", "tab", allTeamTabs, "members"),
    "accounts",
  );
  assert.equal(
    readUrlEnumParam("?view=team&tab=unknown", "tab", allTeamTabs, "members"),
    "members",
  );
  assert.equal(
    readUrlEnumParam("?view=team", "tab", allTeamTabs, "members"),
    "members",
  );
  assert.equal(
    readUrlEnumParam(
      "?view=team&tab=teams",
      "tab",
      readOnlyTeamTabs,
      "members",
    ),
    "members",
  );
  assert.equal(readUrlQueryParam("?view=team&q=%20amal%20"), "amal");
  assert.equal(
    readUrlQueryParam("?view=team&q=%20%D8%A3%D9%85%D9%84%20"),
    "أمل",
  );
  assert.equal(isCurrentUrlView("?view=team&tab=accounts", "team"), true);
  assert.equal(isCurrentUrlView("?view=cases&q=vip", "team"), false);

  const origin = "https://portal.example.test";
  assert.equal(
    buildUpdatedViewUrl(`${origin}/app?view=team`, {
      tab: "accounts",
      q: "amal",
    }).href,
    `${origin}/app?view=team&tab=accounts&q=amal`,
  );
  assert.equal(
    buildUpdatedViewUrl(`${origin}/app?view=team&tab=teams&q=amal`, {
      tab: null,
      q: null,
    }).href,
    `${origin}/app?view=team`,
  );

  // 3-tab .tabs workspace with ARIA roles, RTL-aware arrow keyboarding, and count/attention badges.
  assert.match(
    team,
    /const TEAM_TABS = \["members", "teams", "accounts"\] as const;/u,
  );
  assert.match(
    team,
    /className="tabs team-tabs"\s+role="tablist"\s+aria-label=\{t\("tenant\.team\.tabs\.label"\)\}/u,
  );
  assert.match(
    team,
    /role="tab"\s+aria-selected=\{activeTab === item\}\s+aria-controls=\{`team-panel-\$\{item\}`\}/u,
  );
  assert.match(
    team,
    /id=\{`team-panel-\$\{activeTab\}`\}\s+role="tabpanel"\s+aria-labelledby=\{`team-tab-\$\{activeTab\}`\}/u,
  );
  assert.match(
    team,
    /event\.key === "ArrowRight"\s*\?\s*\(direction === "rtl" \? -1 : 1\)\s*:\s*\(direction === "rtl" \? 1 : -1\)/u,
  );
  assert.match(team, /tenant\.team\.tabs\.pendingBadge/u);
  assert.match(team, /tenant\.team\.tabs\.attentionLabel/u);
  assert.match(team, /team-tab-badge-warning/u);
  assert.match(team, /team-tab-badge-danger/u);
  assert.match(
    supportTeams,
    /onCountChange\?\.\(\{ count: teams\.length, hasMore: cursor !== null \}\)/u,
  );
  assert.match(
    app,
    /supportTeamCount=\{supportTeamCount\?\.scope === inboxScope \? supportTeamCount : null\}/u,
  );
  assert.match(
    app,
    /if \(nextView !== "automation" && nextView !== "settings" && nextView !== "team"\) url\.searchParams\.delete\("tab"\);/u,
  );
  assert.match(
    app,
    /if \(nextView !== "groups" && nextView !== "cases" && nextView !== "audit" && nextView !== "team"\) url\.searchParams\.delete\("q"\);/u,
  );

  // In-page / Toolbar member search filter + Empty no-matches state with one-click clear.
  assert.match(
    team,
    /<Toolbar query=\{memberQuery\} setQuery=\{updateMemberQuery\} placeholder=\{t\("tenant\.team\.search\.placeholder"\)\}>/u,
  );
  assert.match(team, /tenant\.team\.search\.noMembersTitle/u);
  assert.match(team, /tenant\.team\.search\.noInvitationsTitle/u);
  assert.match(team, /tenant\.team\.search\.clear/u);
  assert.match(tenantUi, /export function Empty\(\{\s*title,\s*body,\s*action,/u);

  // Forced-colors and mobile parity rules live in TeamAccess.css.
  assert.match(teamCss, /@media \(forced-colors: active\)/u);
  assert.match(teamCss, /\.team-tab-panel > \.panel/u);

  // Existing RBAC boundaries remain fail-closed and untouched.
  assert.deepEqual(
    tenantRoles.filter((role) => can(role, "team:read")),
    ["tenant_owner", "tenant_admin", "supervisor", "auditor"],
  );
  assert.deepEqual(
    tenantRoles.filter((role) => can(role, "team:write")),
    ["tenant_owner", "tenant_admin"],
  );
  assert.match(app, /const canReadTeam = !isPrivateDemo && can\(role, "team:read"\);/u);
  assert.match(app, /const canManageTeam = can\(role, "team:write"\);/u);
  assert.match(
    team,
    /const activeTab: TeamTab = tab === "teams" && !hasSupportTeams \? "members" : tab;/u,
  );
  assert.match(team, /data\.capabilities\.can_invite/u);
  assert.match(
    team,
    /data\.capabilities\.can_manage_members && !\(role === "tenant_admin" && member\.role === "tenant_owner"\)/u,
  );
  assert.match(team, /owner=\{role==="tenant_owner"\}/u);

  // EN and AR copy parity for all new Team tab & search keys.
  const en = createTranslator(englishTenantMessages);
  const ar = createTranslator(arabicTenantMessages);
  const teamKeys = [
    "tenant.team.tabs.label",
    "tenant.team.tabs.members",
    "tenant.team.tabs.teams",
    "tenant.team.tabs.accounts",
    "tenant.team.tabs.pendingBadge",
    "tenant.team.tabs.attentionLabel",
    "tenant.team.search.placeholder",
    "tenant.team.search.count",
    "tenant.team.search.clear",
    "tenant.team.search.noMembersTitle",
    "tenant.team.search.noMembersBody",
    "tenant.team.search.noInvitationsTitle",
    "tenant.team.search.noInvitationsBody",
  ];
  for (const key of teamKeys) {
    assert.ok(englishTenantMessages[key], `Missing EN key: ${key}`);
    assert.ok(arabicTenantMessages[key], `Missing AR key: ${key}`);
    assert.notEqual(englishTenantMessages[key], arabicTenantMessages[key]);
  }
  assert.equal(en("tenant.team.tabs.members"), "Members & invitations");
  assert.equal(en("tenant.team.tabs.teams"), "Support teams");
  assert.equal(en("tenant.team.tabs.accounts"), "Ticket accounts");
  assert.equal(ar("tenant.team.tabs.members"), "الأعضاء والدعوات");
  assert.equal(ar("tenant.team.tabs.teams"), "فرق الدعم");
  assert.equal(ar("tenant.team.tabs.accounts"), "حسابات التذاكر");
  assert.equal(en("tenant.team.tabs.pendingBadge", { count: "2" }), "2 pending");
  assert.equal(ar("tenant.team.tabs.pendingBadge", { count: "٢" }), "٢ معلّقة");
  assert.equal(
    en("tenant.team.search.count", { visible: "1", total: "4" }),
    "1 of 4",
  );
  assert.equal(
    ar("tenant.team.search.count", { visible: "١", total: "٤" }),
    "١ من ٤",
  );
});

test("Team tab badge resets nested span cascade for tone and forced-colors parity (#1380)", async () => {
  const teamCss = await read("app/TeamAccess.css");

  // Nested spans inside .team-tab-badge (such as the ! glyph) reset globals.css .tabs button span margin and inherit badge tone + forced-colors text.
  assert.match(
    teamCss,
    /\.team-tabs button \.team-tab-badge span \{\s*margin-inline-start: 0;\s*color: inherit;\s*\}/u,
  );
  const dangerBadgeIndex = teamCss.indexOf(
    ".team-tabs button .team-tab-badge-danger",
  );
  const nestedSpanIndex = teamCss.indexOf(
    ".team-tabs button .team-tab-badge span",
  );
  assert.ok(
    dangerBadgeIndex > 0 && nestedSpanIndex > dangerBadgeIndex,
    "Nested badge span rule follows badge variant rules in non-descending specificity order",
  );
});

test("Team active-tab scrollIntoView depends on boolean hasData, not data identity (#1380)", async () => {
  const team = await read("app/TeamAccess.tsx");

  assert.match(team, /const hasData = Boolean\(data\);/u);
  assert.match(
    team,
    /useLayoutEffect\(\(\) => \{\s*if \(hasData\) tabsRef\.current\?\.querySelector<HTMLElement>\(`#team-tab-\$\{activeTab\}`\)\?\.scrollIntoView\(\{ block: "nearest", inline: "nearest" \}\);\s*\}, \[activeTab, hasData\]\);/u,
  );
  assert.doesNotMatch(team, /scrollIntoView[\s\S]{0,80}\[activeTab,\s*data\]/u);
});

test("SupportTeams reports paginated hasMore count, renders partial badge, and clears on 401/403 denial (#1380)", async () => {
  const [app, team, supportTeams] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("app/TeamAccess.tsx"),
    read("app/SupportTeams.tsx"),
  ]);

  assert.match(
    supportTeams,
    /onCountChange\?: \(summary: \{ count: number; hasMore: boolean \} \| null\) => void/u,
  );
  assert.match(
    supportTeams,
    /useEffect\(\(\) => \{\s*if \(denied\) onCountChange\?\.\(null\);\s*else if \(teams !== null\) onCountChange\?\.\(\{ count: teams\.length, hasMore: cursor !== null \}\);\s*\}, \[cursor, denied, onCountChange, teams\]\);/u,
  );
  assert.match(
    app,
    /const reportSupportTeamCount = useCallback\(\(summary: \{ count: number; hasMore: boolean \} \| null\) => \{\s*setSupportTeamCount\(summary === null \? null : \{ scope: inboxScope, \.\.\.summary \}\);\s*\}, \[inboxScope\]\);/u,
  );
  assert.match(
    team,
    /supportTeamCount\?: \{ count: number; hasMore: boolean \} \| null/u,
  );
  assert.match(
    team,
    /supportTeamCount\.hasMore\s*\?\s*\(\s*<span title=\{t\("tenant\.list\.loadedRecords"\)\}>\s*<bdi dir="ltr" aria-hidden="true">\{formatNumber\(supportTeamCount\.count, locale\)\}\+<\/bdi>\s*<span className="sr-only">[\s\S]{0,160}tenant\.team\.tabs\.moreCountLabel[\s\S]{0,160}<\/span>\s*<\/span>\s*\)\s*:\s*\(\s*<span>\{formatNumber\(supportTeamCount\.count, locale\)\}<\/span>\s*\)/u,
  );

  const en = createTranslator(englishTenantMessages);
  const ar = createTranslator(arabicTenantMessages);
  assert.equal(
    en("tenant.team.tabs.moreCountLabel", { count: "50" }),
    "50 or more loaded",
  );
  assert.equal(
    ar("tenant.team.tabs.moreCountLabel", { count: "٥٠" }),
    "٥٠ أو أكثر محمّلة",
  );
});

test("Team copy avoids control API leaks and matches E.164 validation (#1377)", async () => {
  const team = await read("app/TeamAccess.tsx");

  for (const [key, value] of Object.entries(englishMessages)) {
    assert.doesNotMatch(
      value,
      /control[- ]api/iu,
      `English catalog key ${key} must not expose internal control API copy`,
    );
  }
  for (const [key, value] of Object.entries(arabicMessages)) {
    assert.doesNotMatch(
      value,
      /control[- ]api|واجهة التحكم/iu,
      `Arabic catalog key ${key} must not expose internal control API copy`,
    );
  }
  assert.doesNotMatch(
    arabicTenantMessages["tenant.team.member.protection"],
    /وصل إكس/u,
  );

  const enHelp = englishTenantMessages["tenant.team.member.whatsappHelp"];
  const arHelp = arabicTenantMessages["tenant.team.member.whatsappHelp"];
  assert.match(enHelp, /\+12025550102/u);
  assert.doesNotMatch(enHelp, /(?<!\+)12025550102/u);
  assert.ok(
    arHelp.includes("\u2066+12025550102\u2069"),
    "Arabic WhatsApp help must wrap the E.164 example in LTR isolate",
  );
  assert.doesNotMatch(arHelp, /(?<!\+)12025550102/u);

  assert.match(team, /\/\^\\\+\[1-9\]\[0-9\]\{1,14\}\$\//u);
  assert.ok(
    /^\+[1-9][0-9]{1,14}$/u.test("+12025550102"),
    "Documented WhatsApp example must pass the E.164 validation pattern",
  );
  assert.match(
    team,
    /<textarea\s+id="member-whatsapp"\s+rows=\{3\}\s+dir="ltr"/u,
    "WhatsApp numbers textarea keeps dir=ltr for international numbers",
  );
});

test("ServiceAccess uses defined panel inset classes and BiDi legacy-account isolation (#1377)", async () => {
  const [serviceAccess, globals] = await Promise.all([
    read("app/ServiceAccess.tsx"),
    read("app/globals.css"),
  ]);

  assert.doesNotMatch(
    serviceAccess,
    /\bsettings-section\b/u,
    "ServiceAccess must not use undefined settings-section class",
  );
  assert.match(
    serviceAccess,
    /<section\s+className="team-members-panel"\s+aria-labelledby="service-access-title">/u,
  );
  assert.match(globals, /\.team-members-panel\s*>\s*\.panel-heading\b/u);
  assert.match(globals, /\.workspace-access-state\{/u);
  assert.match(
    serviceAccess,
    /<div className="workspace-access-state">\s*<p role="status">\{t\(/u,
  );
  assert.match(
    serviceAccess,
    /teamId \? <p className="workspace-access-state">\{t\("serviceAccess\.teamUnavailable"\)\}<\/p> : <p className="workspace-access-state">\{t\("serviceAccess\.chooseTeam"\)\}<\/p>/u,
  );
  assert.match(
    serviceAccess,
    /<p className="workspace-access-state" role="status">\{t\("teamsAdmin\.loading"\)\}<\/p>/u,
  );
  assert.match(
    serviceAccess,
    /<bdi dir="auto">\{status\.legacy_member\.name\}<\/bdi> · <bdi dir="ltr">\{status\.legacy_member\.email\}<\/bdi>/u,
  );
});

test("Team and Mailbox secondary section CTAs stay secondary while Invite remains primary (#1377)", async () => {
  const [team, supportTeams, mailbox] = await Promise.all([
    read("app/TeamAccess.tsx"),
    read("app/SupportTeams.tsx"),
    read("app/MailboxSettings.tsx"),
  ]);

  assert.match(
    team,
    /<button className="button primary icon-action" onClick=\{\(\) => setInviteOpen\(true\)\}><MarketingIcon name="plus" \/>\{t\("tenant\.team\.actions\.invite"\)\}<\/button>/u,
  );
  assert.match(
    supportTeams,
    /<button type="button" className="button secondary icon-action" disabled=\{blocked\} onClick=\{\(\) => void open\("new"\)\}><MarketingIcon name="plus" \/>\{t\("teamsAdmin\.createTeam"\)\}<\/button>/u,
  );
  assert.match(
    mailbox,
    /<button type="button" className="button secondary icon-action" disabled=\{disabled \|\| !canCreate\} onClick=\{\(\) => void open\(null\)\}><MarketingIcon name="plus" \/>\{t\("mailboxes\.create"\)\}<\/button>/u,
  );
});

test("Decorative status glyphs and avatars in TeamAccess and WorkspaceAccess are aria-hidden (#1377)", async () => {
  const [team, workspaceAccess] = await Promise.all([
    read("app/TeamAccess.tsx"),
    read("app/WorkspaceAccess.tsx"),
  ]);

  assert.match(
    team,
    /<span className="avatar small" aria-hidden="true">\{formatInitials\(item\.operator_display_name, locale\) \|\| "OP"\}<\/span>/u,
  );
  assert.doesNotMatch(
    team,
    /<span(?:\s+className="warning-box")?>[!✓◉i]<\/span>/u,
    "TeamAccess decorative status glyphs must set aria-hidden=true",
  );
  assert.doesNotMatch(
    team,
    /<span className="avatar small">/u,
    "SupportAccess avatar.small must set aria-hidden=true",
  );
  assert.match(
    team,
    /<p className="support-origin-note"><span aria-hidden="true">i<\/span>\{t\("tenant\.support\.originNote"\)\}<\/p>/u,
  );

  assert.doesNotMatch(
    workspaceAccess,
    /<span>[!✓i]<\/span>/u,
    "WorkspaceAccess decorative status glyphs must set aria-hidden=true",
  );
  assert.match(
    workspaceAccess,
    /<div className="team-access-note"><span aria-hidden="true">i<\/span>/u,
  );
});

test("Horizontally scrollable nav, tab, and table containers establish a positioned containing block (#1410)", async () => {
  const [globals, metaCostCss, platformCss] = await Promise.all([
    read("app/globals.css"),
    read("app/MetaCostUsage.module.css"),
    read("app/platform/PlatformConsole.module.css"),
  ]);

  const expectPositionedRule = (source, selectorPattern, label) => {
    const match = source.match(selectorPattern);
    assert.ok(match, `${label} rule must exist`);
    assert.match(
      match[1],
      /\bposition\s*:\s*relative\b/u,
      `${label} must set position: relative so absolute descendants (such as .sr-only) stay inside its scrollport`,
    );
  };

  expectPositionedRule(globals, /\.tabs\{([^}]*)\}/u, ".tabs");
  expectPositionedRule(globals, /\.settings-nav\{([^}]*)\}/u, ".settings-nav");
  expectPositionedRule(
    globals,
    /\.delivery-workspace-switch\{([^}]*)\}/u,
    ".delivery-workspace-switch",
  );
  expectPositionedRule(
    globals,
    /\.workflow-palette\{([^}]*)\}/u,
    ".workflow-palette",
  );
  expectPositionedRule(globals, /\.table-scroll\{([^}]*)\}/u, ".table-scroll");
  expectPositionedRule(
    metaCostCss,
    /\.tableWrap\{([^}]*)\}/u,
    "MetaCostUsage .tableWrap",
  );
  expectPositionedRule(
    platformCss,
    /\.tableScroll\s*\{([^}]*)\}/u,
    "PlatformConsole .tableScroll",
  );
});
