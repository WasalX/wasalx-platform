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

// Home and its notifications are rendered and checked for every role in home-overview.test.mjs.
test("only roles that may set up or review get those parts of Home (#1311)", async () => {
  const [app, connections, tenantUi, dashboard] = await Promise.all(
    ["app/WasalXApp.tsx", "app/Connections.tsx", "app/tenant-ui.tsx", "app/dashboard-data.ts"].map(read),
  );
  assert.deepEqual(
    tenantRoles.filter((role) => can(role, "connection:write")),
    ["tenant_owner", "tenant_admin"],
  );
  assert.deepEqual(
    tenantRoles.filter((role) => can(role, "review:read")),
    ["tenant_owner", "tenant_admin", "supervisor", "auditor"],
  );
  const home = app.match(/<HomeOverview[\s\S]*?\/>/u)?.[0] ?? "";
  assert.match(home, /onConnect=\{canConfigure \? \(\) => setConnectionModal\(true\) : undefined\}/u);
  assert.match(home, /canConfigure=\{canConfigure\}/u);
  assert.match(home, /canReadCases=\{can\(role, "ticket:read"\)\}/u);
  assert.match(home, /canReadReview=\{canReadReview\}/u);
  assert.match(home, /canManageTeam=\{canReadTeam && canManageTeam\}/u);
  assert.match(
    app,
    /<NotificationCenter [^>]*data=\{dashboardData\} navigate=\{navigate\} canReadReview=\{canReadReview\}/u,
  );

  // Working-but-not-ready connections reuse one reason helper on Home and in the list.
  assert.match(
    tenantUi,
    /const connectionNotReadyReasonKey = \(row: RecordRow\) =>[\s\S]*?"tenant\.connection\.guidance\.metaRoutingRequired\.title"[\s\S]*?"tenant\.connection\.guidance\.metaRoutingHeld\.title"[\s\S]*?"tenant\.connections\.inboundNotVerified"/u,
  );
  assert.match(
    connections,
    /: state\.id === "notReady"\s*\? t\(connectionNotReadyReasonKey\(row\)\)/u,
  );
  assert.match(
    connections,
    /\{note \? \(\s*<p className=\{styles\.note\} data-tone=\{state\.tone\}>\s*\{note\}\s*<\/p>/u,
  );
  assert.match(
    dashboard,
    /state === "WORKING"\s*\? t\(connectionNotReadyReasonKey\(row\)\)/u,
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

test("Home actions stay distinct from the setup dialog in both languages (#1311, #1343)", () => {
  const en = createTranslator(englishMessages);
  const ar = createTranslator(arabicMessages);
  assert.equal(en("tenant.actions.openTeamAccess"), "Open People");
  assert.equal(ar("tenant.actions.openTeamAccess"), "فتح الأشخاص");

  // Setup can open over Home, so an accessible name there must not match one on Home.
  const homeActions = [
    "home.need.reconnect",
    "home.need.openNumber",
    "home.need.openNumbers",
    "home.need.openMessage",
    "home.need.openReview",
    "home.need.openReviews",
    "tenant.actions.openTeamAccess",
  ];
  const setupActions = [
    "tenant.setup.actions.view",
    "tenant.setup.actions.start",
    "tenant.setup.actions.continue",
    "tenant.setup.actions.back",
    "tenant.setup.actions.cancel",
    "tenant.setup.actions.close",
    "tenant.metaSignup.view",
  ];
  for (const translate of [en, ar])
    for (const home of homeActions)
      for (const setup of setupActions) {
        const [one, other] = [home, setup].map((key) => translate(key).toLowerCase());
        assert.equal(one.includes(other) || other.includes(one), false, `${home} must not collide with ${setup}`);
      }

  const homeKeys = Object.keys(englishMessages).filter((key) => key.startsWith("home."));
  assert.ok(homeKeys.length > 50);
  for (const key of [...homeKeys, "tenant.actions.openTeamAccess"]) {
    assert.ok(englishMessages[key], `Missing EN key: ${key}`);
    assert.ok(arabicMessages[key], `Missing AR key: ${key}`);
    assert.doesNotMatch(arabicMessages[key], /وصل إكس/u, `Arabic copy uses the WasalX brand (${key})`);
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
      Promise.all(
        ["GroupDetails", "GroupSummary"].map((name) => read(`app/conversation/${name}.tsx`)),
      ).then((sources) => sources.join("\n")),
    ]);

  assert.match(row, /<b className=\{styles\.name\} dir="auto">\s*\{item\.name\}\s*<\/b>/u);
  assert.match(row, /<bdi>#\{item\.ticket_number\}<\/bdi>/u);
  assert.match(privateThread, /<bdi dir="auto">\{detail\.title\}<\/bdi>/u);
  assert.match(
    inbox,
    /<ConversationHeader\s[\s\S]*?name=\{detail \? name : ticketName \|\| `#\$\{selectedNumber\}`\}/u,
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
  const deliveries = await read("app/Deliveries.tsx");
  const arTenant = createTranslator(arabicTenantMessages);
  const arCases = createTranslator(arabicCaseMessages);
  const enCases = createTranslator(englishCaseMessages);

  assert.equal(
    arTenant("tenant.deliveries.table.openCase", { reference: "#32003" }),
    "فتح الحالة \u2068#32003\u2069",
  );
  assert.equal(
    arCases("groups.ticketSaved", { number: "32003" }),
    "فُتحت الحالة \u2066#32003\u2069",
  );

  assert.match(
    deliveries,
    /<dt>\{t\("tenant\.deliveries\.detail\.channel"\)\}<\/dt><dd>\{t\("inbox\.channel\.whatsapp"\)\}<\/dd>/u,
  );
  assert.doesNotMatch(deliveries, /<dd>WhatsApp<\/dd>/u);
  assert.equal(enCases("inbox.channel.whatsapp"), "WhatsApp");
  assert.equal(arCases("inbox.channel.whatsapp"), "واتساب");
});

test("Team view keeps its URL-synced screens, attention count, member search, and RBAC (#1380)", async () => {
  const [app, team, supportTeams, teamCss, tenantUi] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("app/TeamAccess.tsx"),
    read("app/SupportTeams.tsx"),
    read("app/TeamAccess.css"),
    read("app/tenant-ui.tsx"),
  ]);

  // URL round-trip and unknown/restricted tab fallbacks.
  const allTeamTabs = ["members", "teams", "accounts", "roles"];
  const readOnlyTeamTabs = ["members", "accounts", "roles"];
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

  // Settings lists People and Teams; the address picks the screen and the attention count sits on its button.
  assert.match(
    team,
    /const TEAM_TABS = \["members", "teams", "accounts", "roles"\] as const;/u,
  );
  assert.match(
    team,
    /const PEOPLE_TABS: readonly TeamTab\[\] = \["members", "accounts", "roles"\];/u,
  );
  assert.doesNotMatch(team, /role="tab(?:list|panel)?"/u);
  assert.match(team, /<nav aria-label=\{t\("people\.more"\)\}/u);
  assert.match(
    team,
    /className="team-account-attention"\s+filled\s+hue=\{accountDanger \? "coral" : "amber"\}\s+icon="alert"/u,
  );
  assert.match(
    team,
    /<span className="sr-only">[\s\S]{0,60}t\("people\.accountsAttention"\)/u,
  );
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
    /if \(nextView !== "automation" && nextView !== "rules" && nextView !== "groups"\) url\.searchParams\.delete\("tab"\);[\s\S]*nextView === "team" \|\| nextView === "automation" \|\| nextView === "rules"\) && target\.tab\) url\.searchParams\.set\("tab", target\.tab\)/u,
  );
  assert.match(
    app,
    /if \(nextView !== "groups" && nextView !== "cases" && nextView !== "audit" && nextView !== "team"\) url\.searchParams\.delete\("q"\);/u,
  );

  // In-page / Toolbar member search filter + Empty no-matches state with one-click clear.
  assert.match(
    team,
    /<Toolbar\s+query=\{memberQuery\}\s+setQuery=\{updateMemberQuery\}\s+placeholder=\{t\("tenant\.team\.search\.placeholder"\)\}\s*>/u,
  );
  assert.match(
    team,
    /<EmptyNote\s+action=\{\s*searchNeedle \? \(\s*<Button onClick=\{clearMemberQuery\}>\s*\{t\("tenant\.team\.search\.clear"\)\}[\s\S]{0,180}title=\{t\(\s*searchNeedle \? "people\.noMatches" : "people\.empty",?\s*\)\}/u,
  );
  assert.match(tenantUi, /export function Empty\(\{\s*title,\s*body,\s*action,/u);

  // Phone cards live in TeamAccess.css.
  assert.match(teamCss, /\.team-members-table tbody tr/u);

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
    /const allowed = hasSupportTeams \? TEAM_TABS : PEOPLE_TABS;/u,
  );
  assert.match(team, /data\.capabilities\.can_invite/u);
  assert.match(
    team,
    /role === "tenant_admin" && personRole === "tenant_owner"/u,
  );
  assert.match(
    team,
    /data\.capabilities\.can_manage_members\s*\? ownerOnly\(member\.role\)\s*\? "owner"/u,
  );
  assert.match(team, /owner=\{role === "tenant_owner"\}/u);

  // EN and AR copy parity for all new Team tab & search keys.
  const en = createTranslator(englishTenantMessages);
  const ar = createTranslator(arabicTenantMessages);
  const teamKeys = [
    "tenant.team.search.placeholder",
    "tenant.team.search.count",
    "tenant.team.search.clear",
  ];
  const peopleKeys = [
    "people.more",
    "people.accounts",
    "people.accountsAttention",
    "people.roles.change",
    "people.noMatches",
    "people.past",
  ];
  for (const key of [...teamKeys, ...peopleKeys]) {
    assert.ok(englishMessages[key], `Missing EN key: ${key}`);
    assert.ok(arabicMessages[key], `Missing AR key: ${key}`);
    assert.notEqual(englishMessages[key], arabicMessages[key]);
  }
  assert.equal(englishMessages["people.accounts"], "Case accounts");
  assert.equal(arabicMessages["people.accounts"], "حسابات الحالات");
  assert.equal(
    en("tenant.team.search.count", { visible: "1", total: "4" }),
    "1 of 4",
  );
  assert.equal(
    ar("tenant.team.search.count", { visible: "١", total: "٤" }),
    "١ من ٤",
  );
});

test("SupportTeams reports paginated hasMore count and clears on 401/403 denial (#1380)", async () => {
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
});

test("Team copy avoids control API leaks and matches E.164 validation (#1377)", async () => {
  const team = await read("app/people/MemberPanel.tsx");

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
    arabicMessages["people.member.self"],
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

test("People, Teams and Email each show one primary action beside the page title (#1377)", async () => {
  const [team, supportTeams, mailbox] = await Promise.all([
    read("app/TeamAccess.tsx"),
    read("app/SupportTeams.tsx"),
    read("app/MailboxSettings.tsx"),
  ]);

  assert.match(
    team,
    /<PageActions>\s*<Button\s+className=\{styles\.invite\}\s+disabled=\{!data\}\s+onClick=\{\(\) => setInviteOpen\(true\)\}\s+variant="primary"\s*>\s*<MarketingIcon name="plus" \/>\s*\{t\("tenant\.team\.actions\.invite"\)\}\s*<\/Button>/u,
  );
  assert.match(
    supportTeams,
    /<button type="button" className=\{`wx-button wx-button-primary \$\{styles\.create\}`\} disabled=\{blocked \|\| teams === null && !denied\} onClick=\{\(\) => void open\("new"\)\}><MarketingIcon name="plus" \/><span>\{t\("teamsAdmin\.createTeam"\)\}<\/span><\/button>/u,
  );
  assert.match(
    mailbox,
    /<button type="button" className=\{`wx-button wx-button-primary \$\{styles\.create\}`\} disabled=\{disabled \|\| !canCreate\} onClick=\{\(\) => void open\(null\)\}><MarketingIcon name="plus" \/><span>\{t\("mailboxes\.create"\)\}<\/span><\/button>/u,
  );
  // Teams replaces People, and the open record's Save replaces Create, so two primary actions never meet.
  assert.match(
    team,
    /if \(showsTeams\) return <div className="team-layout">\{supportTeams\}<\/div>;/u,
  );
  assert.match(
    supportTeams,
    /<PageActions>\{selected !== null\s*\? editing \? <Button form="team-form" [^>]*variant="primary"/u,
  );
  assert.match(
    mailbox,
    /<PageActions>\{editing\s*\? selected\?\.active \? null : <Button form="mailbox-form" [^>]*variant="primary"/u,
  );
  for (const source of [team, supportTeams, mailbox])
    assert.equal(source.match(/<PageActions>/gu)?.length, 1);
});

test("Decorative status glyphs and avatars in TeamAccess and WorkspaceAccess are aria-hidden (#1377)", async () => {
  const [kit, workspaceAccess, ...people] = await Promise.all([
    read("app/design-system/kit.tsx"),
    read("app/WorkspaceAccess.tsx"),
    read("app/TeamAccess.tsx"),
    read("app/people/InvitationPanel.tsx"),
    read("app/people/InviteDialog.tsx"),
    read("app/people/MemberPanel.tsx"),
    read("app/people/PanelFeedback.tsx"),
    read("app/people/RolesTable.tsx"),
    read("app/people/SupportAccess.tsx"),
  ]);
  const team = people.join("\n");

  // Initials come only from the shared Avatar, which hides itself.
  assert.match(
    kit.slice(kit.indexOf("export function Avatar(")),
    /^[\s\S]{0,900}?<span\s+aria-hidden="true"/u,
  );
  assert.match(
    team,
    /<Avatar\s+initials=\{formatInitials\(request\.operator_display_name, locale\) \|\| "OP"\}/u,
  );
  assert.doesNotMatch(
    team,
    /<span(?:\s+className="warning-box")?>[!✓◉i]<\/span>/u,
    "TeamAccess decorative status glyphs must set aria-hidden=true",
  );
  assert.doesNotMatch(
    team,
    /className="avatar/u,
    "People and support access use the shared Avatar",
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
  const [globals, shellCss, metaCostCss, platformCss] = await Promise.all([
    read("app/globals.css"),
    read("app/Shell.module.css"),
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
  expectPositionedRule(shellCss, /\.tabs\s*\{([^}]*)\}/u, "Shell .tabs");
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
