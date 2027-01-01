import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { can, tenantRoles } from "../lib/tenant-permissions.ts";
import { canAccessSettingsTab, settingsSectionOf } from "../app/places.ts";
import { canAccessTenantView } from "../app/quick-jump-access.ts";
import { activationChecklist } from "../lib/activation-checklist.ts";

const now = Date.parse("2026-12-07T12:00:00Z");
const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
const uuid = (number) =>
  `16000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const working = {
  id: uuid(1),
  name: "Main line",
  provider: "WAHA",
  state: "WORKING",
  provider_session_state: "WORKING",
  provider_state: "WORKING",
  worker_ready: true,
  last_heartbeat_at: ago(1),
};
const data = (overrides = {}) => ({
  tenant: {},
  connections: [working],
  groups: [{ id: "g", enabled: 1 }],
  rules: [],
  deliveries: [],
  audit: [],
  reviews: [],
  reviewSummary: null,
  reviewQueueAvailable: true,
  health: { zammad: { state: "WORKING" } },
  ...overrides,
});
const totals = {
  conversations: 21,
  answered: 18,
  closed: 0,
  first_reply_median_seconds: 250,
};
const waiting = {
  teams: [
    {
      id: "1",
      name: "Front desk",
      waiting: 1,
      open: 12,
      unassigned: 0,
      longest_wait_since: ago(6),
    },
    {
      id: "2",
      name: "Technical",
      waiting: 2,
      open: 7,
      unassigned: 1,
      longest_wait_since: ago(22),
    },
    {
      id: "3",
      name: "Billing",
      waiting: 0,
      open: 3,
      unassigned: 0,
      longest_wait_since: null,
    },
  ],
  totals: { waiting: 3, open: 22, unassigned: 1, answered_today: 18 },
  longest: [
    {
      id: "1",
      kind: "group",
      name: "Partners",
      ticket_number: "10385",
      waiting_since: ago(22),
      team: "Technical",
      owner: null,
    },
    {
      id: "2",
      kind: "private",
      name: "Huda Nasser",
      ticket_number: "10384",
      waiting_since: ago(9),
      team: "Technical",
      owner: "Sara",
    },
  ],
};
const live = {
  state: "ready",
  waiting,
  today: totals,
  week: totals,
  mine: null,
};
const none = {
  state: "none",
  waiting: null,
  today: null,
  week: null,
  mine: null,
};
const people = [
  { id: "7", name: "Amal Rahman", open: 7, available: true },
  { id: "8", name: "Layla Ahmed", open: 0, available: false },
];
const outage = data({
  connections: [
    working,
    {
      id: uuid(2),
      name: "Billing desk",
      provider: "WAHA",
      state: "ACTION_REQUIRED",
      group_count: 1,
    },
    {
      id: uuid(3),
      name: "Copy",
      state: "ACTION_REQUIRED",
      action_reason: "This WhatsApp account is already connected here",
    },
  ],
  deliveries: [
    {
      id: uuid(4),
      state: "OUTCOME_UNKNOWN",
      ticket_number: "#10381",
      outcome_review_id: uuid(5),
    },
    { id: uuid(6), state: "FAILED_TERMINAL", ticket_number: "#10380" },
    { id: uuid(7), state: "SENT", ticket_number: "#10379" },
  ],
  reviews: [
    { id: uuid(8), state: "OPEN", reason_code: "MEDIA_TOO_LARGE" },
    {
      id: uuid(9),
      state: "OPEN",
      reason_code: "MEDIA_TOO_LARGE",
      ticket_number: "#10381",
    },
  ],
  reviewQueueAvailable: false,
  health: { zammad: { state: "DEGRADED" } },
});

let server, Home, Notices, dashboard, Provider, Panel, HelpDesk, NoticeBanner;
before(async () => {
  server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("..", import.meta.url)),
    logLevel: "error",
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
  });
  [Home, Notices, dashboard, Provider, Panel, HelpDesk, NoticeBanner] = await Promise.all(
    [
      "Home.tsx",
      "NotificationCenter.tsx",
      "dashboard-data.ts",
      "I18nProvider.tsx",
      "NotificationPanel.tsx",
      "HelpDeskCheck.tsx",
      "PlatformNoticeBanner.tsx",
    ].map((file) => server.ssrLoadModule(`/app/${file}`)),
  );
});
after(() => server?.close());

const text = (html) =>
  html
    .replace(/<[^>]+>/gu, " ")
    .replace(/&amp;/gu, "&")
    .replace(/[\u2066-\u2069]/gu, "")
    .replace(/\s+/gu, " ");
function render(locale, element, props) {
  return renderToStaticMarkup(
    createElement(
      Provider.I18nProvider,
      { locale, messages: getMessages(locale), renderedAt: now },
      createElement(element, props),
    ),
  );
}
const access = (role) => ({
  canConfigure: can(role, "connection:write"),
  canReadCases: can(role, "ticket:read"),
  canReadReview: can(role, "review:read"),
  canManageTeam: can(role, "team:read") && can(role, "team:write"),
});
const home = (role, props = {}, locale = "en") =>
  render(locale, Home.HomeScreen, {
    data: data(),
    numbers: none,
    navigate() {},
    onReload() {},
    onConnect: access(role).canConfigure ? () => {} : undefined,
    ...access(role),
    ...props,
  });
const items = (role, source, locale = "en") => {
  const messages = getMessages(locale);
  return dashboard.attentionItems(source, {
    ...access(role),
    locale,
    t: (key, values = {}) =>
      messages[key].replace(/\{(\w+)\}/gu, (_, name) => values[name]),
  });
};

test("each role sees the live numbers it may read", () => {
  for (const role of ["tenant_owner", "tenant_admin", "supervisor"]) {
    const page = text(home(role, { numbers: live }));
    assert.match(page, /Answered today 18 of 21/u, role);
    assert.match(
      page,
      /Waiting now 3 conversations Longest wait 22 min Usual first reply 4 min/u,
    );
    assert.match(page, /Teams now Front desk 12 open 1 waiting, 6 min/u);
    assert.match(page, /Technical 7 open 2 waiting, 22 min/u);
    assert.match(page, /Billing 3 open All answered/u);
    assert.equal(page.includes("Not assigned"), role === "supervisor");
    assert.doesNotMatch(page, /Huda Nasser/u);
  }
  const agent = text(
    home("agent", { numbers: { ...live, today: null, week: null } }),
  );
  assert.match(agent, /Waiting for you 3 Answered today 18 Next/u);
  assert.match(
    agent,
    /Next Open Inbox .*Partners.*22 min.*Huda Nasser.*9 min/u,
  );
  assert.doesNotMatch(
    agent,
    /Teams now|of 21|first reply|Longest wait|Your open cases/u,
  );
  const auditor = text(
    home("auditor", {
      data: data({
        audit: [
          {
            id: "a",
            action: "group.updated",
            actor_type: "USER",
            actor_display_name: "Maya",
            created_at: ago(3),
          },
        ],
      }),
    }),
  );
  assert.match(
    auditor,
    /Conversations are not visible to you\..*Audit log Open.*Maya Groups/u,
  );
  assert.doesNotMatch(auditor, /Waiting now|Teams now|Open Inbox/u);
});

test("a supervisor sees today's share within the reply target when a target applied", () => {
  const today = {
    ...totals,
    first_replies_with_target: 25,
    first_replies_within_target: 23,
  };
  const numbers = { ...live, today };
  assert.match(
    text(home("supervisor", { numbers })),
    /Longest wait 22 min Within target 92%/u,
  );
  assert.doesNotMatch(
    text(home("supervisor", { numbers })),
    /Usual first reply/u,
  );
  assert.match(text(home("supervisor", { numbers }, "ar")), /ضمن الهدف ٩٢٪/u);
  assert.doesNotMatch(
    text(home("tenant_owner", { numbers })),
    /Within target/u,
  );
  const untargeted = { ...today, first_replies_with_target: 0 };
  assert.match(
    text(home("supervisor", { numbers: { ...live, today: untargeted } })),
    /Usual first reply 4 min/u,
  );
});

test("a supervisor sees who can take a conversation, and the teams while the help desk does not say", () => {
  const numbers = {
    ...live,
    waiting: { ...waiting, people, people_total: 31 },
  };
  const page = text(home("supervisor", { numbers }));
  assert.match(
    page,
    /Not assigned .*People now .*Amal Rahman 7 open Available .*Layla Ahmed 0 open Away 2 of 31 shown/u,
  );
  assert.doesNotMatch(page, /Teams now/u);
  assert.match(
    text(home("supervisor", { numbers }, "ar")),
    /الأشخاص الآن .*Amal Rahman ٧ مفتوحة متاح .*Layla Ahmed ٠ مفتوحة غير متاح المعروض ٢ من ٣١/u,
  );
  numbers.waiting.people_total = 2;
  assert.doesNotMatch(text(home("supervisor", { numbers })), /shown/u);
  for (const role of ["tenant_owner", "agent"])
    assert.doesNotMatch(text(home(role, { numbers })), /People now/u, role);
  assert.match(text(home("supervisor", { numbers: live })), /Teams now/u);
});

test("an agent sees what waits, what is theirs and what was answered", () => {
  const page = (mine, locale) =>
    text(home("agent", { numbers: { ...live, mine } }, locale));
  assert.match(
    page(7),
    /Waiting for you 3 Your open cases 7 Answered today 18 Next/u,
  );
  assert.match(page(7, "ar"), /بانتظارك ٣ حالاتك المفتوحة ٧ /u);
  assert.match(page(0), /Your open cases 0 /u);
  assert.doesNotMatch(page(null), /Your open cases/u);
});

test("nothing that a later list would push down shows while the numbers load", () => {
  const numbers = { ...none, state: "loading" };
  for (const role of ["supervisor", "agent"])
    assert.doesNotMatch(
      text(home(role, { data: outage, numbers })),
      /Needs you|Nothing needs you/u,
      role,
    );
  assert.match(
    text(home("tenant_owner", { data: outage, numbers })),
    /Needs you/u,
  );
});

test("missing live numbers are never shown as zeros, as in the private demo", () => {
  for (const role of tenantRoles) {
    const page = text(home(role));
    assert.match(page, /Numbers working 1 of 1 Groups on 1/u, role);
    assert.doesNotMatch(
      page,
      /\b0\b|Waiting now|Answered today|Teams now|Try again/u,
      role,
    );
  }
  const failed = text(
    home("tenant_owner", { numbers: { ...none, state: "failed" } }),
  );
  assert.match(failed, /Waiting times did not load Try again/u);
  assert.doesNotMatch(failed, /\b0\b/u);
  // A day without a report keeps the count that is known and leaves the rest out.
  const partial = text(
    home("tenant_owner", { numbers: { ...live, today: null, week: null } }),
  );
  assert.match(partial, /Answered today 18 Waiting now/u);
  assert.doesNotMatch(partial, /of 21|first reply/u);
});

test("problems open the exact record, and reviews stay with the roles that may read them", () => {
  for (const role of tenantRoles) {
    const review = can(role, "review:read");
    const list = items(role, outage);
    const of = (id) => list.find((item) => item.id === id);
    assert.deepEqual(of(`connection-${uuid(2)}`).action, {
      label: can(role, "connection:write") ? "Reconnect" : "View number",
      view: "connections",
      target: { connection: uuid(2) },
    });
    assert.equal(
      of(`connection-${uuid(3)}`),
      undefined,
      "a rejected duplicate needs nobody",
    );
    assert.deepEqual(
      of(`delivery-${uuid(4)}`).action.target,
      review ? { workspace: "review", review: uuid(5) } : { delivery: uuid(4) },
    );
    assert.deepEqual(of(`delivery-${uuid(6)}`).action.target, {
      delivery: uuid(6),
    });
    assert.equal(of(`delivery-${uuid(7)}`), undefined);
    assert.deepEqual(
      list
        .filter((item) => item.action?.target?.workspace === "review")
        .map((item) => item.id),
      review
        ? [
            `delivery-${uuid(4)}`,
            `review-${uuid(8)}`,
            "review-queue-unavailable",
          ]
        : [],
      "a review of a listed reply is not counted twice",
    );
    assert.equal(
      of("case-health").action?.view,
      ["tenant_owner", "tenant_admin"].includes(role) ? "team" : undefined,
    );
    assert.equal(
      dashboard.attentionCount(outage, review),
      dashboard.attentionTotal(list),
    );
    const page = text(home(role, { data: outage }));
    assert.match(
      page,
      new RegExp(`See all ${dashboard.attentionTotal(list)}\\b`, "u"),
    );
    assert.equal(home(role, { data: outage }).match(/<li>/gu).length, 3);
  }
});

test("every open review counts, also those beyond the first page", () => {
  const reviews = Array.from({ length: 100 }, (_, index) => ({
    id: uuid(100 + index),
    state: "OPEN",
    reason_code: "MEDIA_TOO_LARGE",
  }));
  const source = data({
    reviews,
    reviewSummary: { open: 105, attention: 103 },
  });
  const list = items("supervisor", source);
  assert.equal(dashboard.attentionTotal(list), 103);
  assert.deepEqual(list.at(-1).action.target, { workspace: "review" });
  assert.equal(list.length, 6);
  assert.deepEqual(items("agent", source), []);
  const health = {
    zammad: { state: "WORKING" },
    deliveries: { terminal: 8, outcome_unknown: 1 },
  };
  assert.equal(dashboard.attentionTotal(items("agent", data({ health }))), 9);
});

test("problems beyond the listed messages count once, from the workspace total", () => {
  const source = data({
    deliveries: Array.from({ length: 5 }, (_, index) => ({
      id: uuid(300 + index),
      state: "FAILED_TERMINAL",
    })),
    health: {
      zammad: { state: "WORKING" },
      deliveries: { total: 900, attention: 40, terminal: 30 },
    },
    // This review belongs to a problem message that was not loaded.
    reviews: [
      {
        id: uuid(400),
        state: "OPEN",
        reason_code: "MEDIA_TOO_LARGE",
        ticket_number: "#1",
        delivery_state: "OUTCOME_UNKNOWN",
      },
    ],
    reviewSummary: { open: 1, attention: 0 },
  });
  const list = items("supervisor", source);
  assert.equal(list.length, 6);
  assert.equal(list.at(-1).id, "deliveries-more");
  assert.equal(list.at(-1).count, 35);
  assert.equal(dashboard.attentionTotal(list), 40);
  assert.equal(dashboard.issueDeliveryCount(source), 40);
  const sent = { deliveries: { total: 1, attention: 0 } };
  assert.equal(dashboard.hasSentDeliveries(data({ health: sent })), true);
  assert.equal(dashboard.hasSentDeliveries(data({ health: {} })), false);
});

test("a late queue and a workspace without a working number are never called fine", () => {
  const queue = (seconds) =>
    items(
      "tenant_owner",
      data({
        health: {
          inbox: { queue_age_seconds: seconds },
          deliveries: { queue_age_seconds: seconds },
        },
      }),
    );
  assert.deepEqual(queue(60), []);
  assert.deepEqual(
    queue(180).map((item) => [item.id, item.detail]),
    [
      ["inbox-late", "The oldest has waited 3 min"],
      ["deliveries-late", "The oldest has waited 3 min"],
    ],
  );
  const paused = data({ connections: [{ ...working, state: "PAUSED" }] });
  assert.equal(items("tenant_owner", paused)[0].id, "no-working-number");
  assert.match(text(home("tenant_owner")), /Nothing needs you/u);
  assert.doesNotMatch(
    text(home("tenant_owner", { data: paused })),
    /Nothing needs you/u,
  );
  const notReady = data({
    connections: [
      {
        ...working,
        provider: "META",
        provider_state: "AVAILABLE",
        webhook_state: "ACTIVE",
        meta_routing_configuration_ready: true,
      },
    ],
  });
  assert.equal(
    items("agent", notReady)[0].detail,
    getMessages("en")["tenant.connections.inboundNotVerified"],
  );
});

// A good reading and the age at which this server calls it stale.
const reading = (minutes, overrides = {}) => ({
  zammad: {
    state: "WORKING",
    last_healthy_at: ago(minutes),
    check_interval_seconds: 600,
    stale_after_seconds: 1_800,
    stale: false,
    ...overrides,
  },
});

test("a help desk reading turns stale at the age the server sets, while the page stays open", () => {
  const state = (health, at = now) =>
    dashboard.caseWorkspaceHealth(health, at).state;
  const health = reading(0);
  assert.equal(state(health, now + 1_800_000), "working");
  assert.equal(state(health, now + 1_800_001), "stale");
  const slower = reading(0, { stale_after_seconds: 10_800 });
  assert.equal(state(slower, now + 1_800_001), "working");
  assert.equal(state(slower, now + 10_800_001), "stale");
  // The server's own verdict stands, also when this device's clock is behind.
  assert.equal(state(reading(0, { stale: true }), now - 60_000), "stale");
  const never = reading(0, { last_healthy_at: null, stale: true });
  assert.deepEqual(dashboard.caseWorkspaceHealth(never, now), {
    state: "stale",
    checkedAt: null,
  });
  // A failure is never softened to "not checked".
  for (const failure of ["DEGRADED", "SUSPENDED"])
    assert.equal(
      state(reading(9_000, { state: failure, stale: true })),
      "attention",
    );
  assert.equal(state({ zammad: { state: null, stale: false } }), "none");
  assert.equal(state(undefined), "none");
});

test("an old help desk reading is neutral with its age on every screen, and never counts", () => {
  const old = data({ health: reading(360, { stale: true }) });
  for (const [locale, label, nothing] of [
    ["en", "Help desk not checked recently · 6 hours ago", "Nothing needs you"],
    ["ar", "لم يُفحص نظام الدعم مؤخرًا · قبل ٦ ساعات", "لا شيء يحتاج إليك"],
  ]) {
    const panel = (health) =>
      render(locale, Panel.NotificationPanel, {
        health,
        items: [],
        onClose() {},
        onOpen() {},
      });
    const shell = (health) =>
      render(locale, HelpDesk.HelpDeskNotCheckedTag, { health });
    for (const html of [
      home("tenant_owner", { data: old }, locale),
      panel(old.health),
      shell(old.health),
    ]) {
      assert.ok(text(html).includes(label), html);
      assert.ok(!text(html).includes(nothing), html);
      assert.doesNotMatch(html, /data-hue="teal"/u);
    }
    assert.match(shell(old.health), /data-hue="gray"/u);
    const fresh = reading(5);
    assert.equal(shell(fresh), "");
    assert.ok(text(panel(fresh)).includes(nothing));
    assert.match(
      home("tenant_owner", { data: data({ health: fresh }) }, locale),
      /data-hue="teal"/u,
    );
    const failed = reading(360, { state: "DEGRADED", stale: true });
    assert.equal(shell(failed), "");
  }
  assert.deepEqual(items("tenant_owner", old), []);
  // Beside real problems the old reading is still said once.
  const both = text(
    home("tenant_owner", { data: { ...outage, health: old.health } }),
  );
  assert.match(both, /Needs you/u);
  assert.equal(both.match(/not checked recently/gu).length, 1);
  assert.doesNotMatch(
    text(home("tenant_owner", { data: outage })),
    /not checked/u,
  );
});

test("each activation step opens its own authorized workspace destination", () => {
  assert.deepEqual(
    activationChecklist.map(({ key, view, tab }) => [key, view, tab]),
    [
      ["team", "team", undefined],
      ["routing", "routing", undefined],
      ["hours", "settings", "hours"],
      ["replies", "settings", "replies"],
      ["billing", "billing", undefined],
      ["security", "settings", "security"],
      ["privacy", "settings", "privacy"],
      ["developer", "settings", "developer"],
    ],
  );
  for (const role of tenantRoles) {
    if (!can(role, "connection:write")) continue;
    for (const { view, tab } of activationChecklist) {
      assert.ok(canAccessTenantView(view, role, false), `${role}: ${view}`);
      if (view === "settings") {
        assert.ok(canAccessSettingsTab(tab, role, false), `${role}: ${tab}`);
        assert.notEqual(settingsSectionOf(view, tab, role, false), "general");
      }
    }
  }
});

test("first setup is offered once, only to people who may connect a number", () => {
  const empty = data({ connections: [], groups: [] });
  for (const role of tenantRoles) {
    const markup = home(
      role,
      { data: empty, numbers: { ...none, state: "none" } },
    );
    const page = text(markup);
    const may = can(role, "connection:write");
    assert.equal(
      page.includes("Set up your workspace Connect a number"),
      may,
      role,
    );
    assert.equal(
      markup.match(/<li\b/gu)?.length ?? 0,
      may ? 3 + activationChecklist.length : 0,
      role,
    );
    if (may)
      for (const row of activationChecklist) {
        assert.match(
          page,
          new RegExp(getMessages("en")[`home.setup.${row.key}`], "u"),
        );
        assert.match(
          page,
          new RegExp(getMessages("en")[`home.setup.${row.key}Action`], "u"),
        );
      }
    assert.equal(page.includes("No numbers connected"), !may, role);
  }
});

test("status acknowledgement headers carry the portal CSRF token", () => {
  assert.deepEqual(NoticeBanner.statusAcknowledgementHeaders("synthetic-csrf"), {
    "content-type": "application/json",
    "x-wasalx-csrf": "synthetic-csrf",
  });
});

test("a connected number without a group leads to the groups, once and only for a quiet workspace", () => {
  const quiet = {
    ...live,
    waiting: {
      teams: [],
      totals: { waiting: 0, open: 0, unassigned: 0, answered_today: 0 },
      longest: [],
    },
    today: null,
    week: null,
  };
  const fresh = data({ groups: [{ id: "g", enabled: 0 }] });
  const steps = (role, source, numbers = quiet, locale) =>
    text(home(role, { data: source, numbers }, locale));
  for (const role of tenantRoles)
    assert.equal(
      steps(role, fresh).includes("Two steps left"),
      can(role, "connection:write"),
      role,
    );
  assert.match(
    steps("tenant_owner", fresh),
    /Connect a number Main line Done Pick a group or chats Choose what opens a case Choose Send a test message/u,
  );
  assert.match(
    steps("tenant_owner", fresh, quiet, "ar"),
    /بقيت خطوتان .*Main line تم اختيار مجموعة أو محادثات/u,
  );
  const official = { ...working, provider: "META" };
  for (const [reason, source, numbers] of [
    ["a group is on", data(), quiet],
    ["people write already", fresh, live],
    ["live numbers are missing", fresh, none],
    [
      "an official number needs no group",
      data({ connections: [official], groups: [] }),
      quiet,
    ],
    [
      "a reply was sent",
      data({ groups: [], deliveries: [{ id: uuid(7), state: "SENT" }] }),
      quiet,
    ],
  ])
    assert.doesNotMatch(
      steps("tenant_owner", source, numbers),
      /Set up your workspace/u,
      reason,
    );
});

test("notifications list the same problems, grouped, with their number in the name", async () => {
  for (const [locale, name] of [
    ["en", "6 notifications"],
    ["ar", "الإشعارات: ٦"],
  ]) {
    const bell = render(locale, Notices.NotificationCenter, {
      data: outage,
      navigate() {},
      canReadReview: true,
      canManageTeam: true,
    });
    const total = dashboard.attentionTotal(
      items("tenant_owner", outage, locale),
    );
    assert.equal(total, 6);
    assert.ok(bell.includes(`aria-label="${name}"`), bell);
    assert.match(bell, /aria-expanded="false"/u);
  }
});

test("Arabic Home isolates names and formats its numbers", () => {
  const page = home("tenant_owner", { data: outage, numbers: live }, "ar");
  assert.ok(page.includes("\u2068Billing desk\u2069 غير متصل"));
  assert.match(text(page), /تم الرد اليوم ١٨ من ٢١/u);
  assert.match(text(page), /٢ بالانتظار، ٢٢ د/u);
});

test("report days follow the workspace calendar", async () => {
  const { calendarDay } = await server.ssrLoadModule("/app/home-numbers.ts");
  const late = Date.parse("2026-12-31T22:30:00Z");
  assert.equal(calendarDay(late, "UTC"), "2026-12-31");
  assert.equal(calendarDay(late, "Asia/Riyadh"), "2027-01-01");
  assert.equal(calendarDay(late, "Asia/Riyadh", 6), "2026-12-26");
});
