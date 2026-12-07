import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  buildQuickJumpCommands,
  canAccessReviewQueue,
  canAccessTenantView,
  filterQuickJumpCommands,
  hasOpenModalDialog,
  isEditableShortcutTarget,
} from "../app/quick-jump-commands.ts";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";
import { translateMessage } from "../lib/i18n/translate.ts";
import { can, tenantRoles } from "../packages/core/src/tenant-permissions.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");
const translatorFor = (dictionary) => (key, values) =>
  translateMessage(dictionary, key, values);

const ALL_NAV = [
  ["overview", "tenant.navigation.overview", "group"],
  ["inbox", "inbox.title", "chat"],
  ["connections", "tenant.navigation.connections", "link"],
  ["groups", "tenant.navigation.groups", "groups"],
  ["rules", "tenant.navigation.rules", "filter"],
  ["automation", "tenant.navigation.automation", "bot"],
  ["plugins", "tenant.navigation.plugins", "plugin"],
  ["routing", "tenant.navigation.routing", "route"],
  ["cases", "tenant.navigation.cases", "ticket"],
  ["deliveries", "tenant.navigation.deliveries", "send"],
  ["team", "tenant.navigation.team", "person"],
  ["support", "tenant.navigation.support", "support"],
  ["audit", "tenant.navigation.audit", "clock"],
  ["settings", "tenant.navigation.settings", "settings"],
];

const ADVERSARIAL_NAV = [
  ...ALL_NAV,
  ["privacy", "tenant.navigation.privacy", "settings"],
  ["support-access", "tenant.navigation.support", "support"],
  ["platform", "tenant.navigation.overview", "group"],
  ["/platform", "tenant.navigation.overview", "group"],
  ["/platform/tenants", "tenant.navigation.overview", "group"],
  ["../platform", "tenant.navigation.overview", "group"],
  ["admin", "tenant.navigation.settings", "settings"],
];

const EXPECTED_LIVE_VIEWS = {
  tenant_owner: [
    "overview",
    "inbox",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "cases",
    "deliveries",
    "team",
    "support",
    "audit",
    "settings",
  ],
  tenant_admin: [
    "overview",
    "inbox",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "cases",
    "deliveries",
    "team",
    "support",
    "audit",
    "settings",
  ],
  supervisor: [
    "overview",
    "inbox",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "cases",
    "deliveries",
    "team",
    "audit",
    "settings",
  ],
  agent: [
    "overview",
    "inbox",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "deliveries",
  ],
  auditor: [
    "overview",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "cases",
    "deliveries",
    "team",
    "support",
    "audit",
    "settings",
  ],
};

const EXPECTED_DEMO_VIEWS = {
  tenant_owner: [
    "overview",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "deliveries",
    "audit",
    "settings",
  ],
  tenant_admin: [
    "overview",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "deliveries",
    "audit",
    "settings",
  ],
  supervisor: [
    "overview",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "deliveries",
    "audit",
    "settings",
  ],
  agent: [
    "overview",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "deliveries",
  ],
  auditor: [
    "overview",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "deliveries",
    "audit",
    "settings",
  ],
};

test("quick-jump role matrix fails closed for every tenant role and blocks unauthorized or platform routes", () => {
  const t = translatorFor(englishMessages);

  for (const role of tenantRoles) {
    const liveCommands = buildQuickJumpCommands({
      role,
      isPrivateDemo: false,
      currentView: "overview",
      navigation: ADVERSARIAL_NAV,
      attentionDeliveryCount: 3,
      openReviewCount: 2,
      t,
    });
    assert.deepEqual(
      liveCommands.filter((c) => c.group === "views").map((c) => c.viewId),
      EXPECTED_LIVE_VIEWS[role],
      `live views for ${role} must match exact permitted role set`,
    );
    for (const command of liveCommands) {
      assert.doesNotMatch(
        command.id,
        /platform|privacy|support-access|admin/iu,
      );
      if (command.group === "views") {
        assert.equal(canAccessTenantView(command.viewId, role, false), true);
      }
    }
    assert.equal(
      liveCommands.some((c) => c.id === "triage:review-queue"),
      can(role, "review:read") && can(role, "delivery:read"),
      `review queue triage visibility for ${role}`,
    );

    const demoCommands = buildQuickJumpCommands({
      role,
      isPrivateDemo: true,
      currentView: "overview",
      navigation: ADVERSARIAL_NAV,
      attentionDeliveryCount: 1,
      openReviewCount: 4,
      t,
    });
    assert.deepEqual(
      demoCommands.filter((c) => c.group === "views").map((c) => c.viewId),
      EXPECTED_DEMO_VIEWS[role],
      `private-demo views for ${role} must omit live-only views`,
    );
    assert.equal(
      demoCommands.some((c) => c.id === "triage:review-queue"),
      false,
    );
  }

  for (const forbidden of ["cases", "team", "support", "audit", "settings"]) {
    assert.equal(
      canAccessTenantView(forbidden, "agent", false),
      false,
      `agent must not access ${forbidden}`,
    );
  }
  assert.equal(canAccessReviewQueue("agent", false), false);
  assert.equal(canAccessTenantView("support", "supervisor", false), false);
  assert.equal(canAccessTenantView("inbox", "auditor", false), false);

  const invalidRoles = [
    null,
    undefined,
    "",
    "platform_admin",
    "superadmin",
    "owner",
    "root",
  ];
  for (const invalidRole of invalidRoles) {
    assert.equal(canAccessTenantView("overview", invalidRole, false), false);
    assert.equal(canAccessReviewQueue(invalidRole, false), false);
    assert.deepEqual(
      buildQuickJumpCommands({
        role: invalidRole,
        isPrivateDemo: false,
        currentView: "overview",
        navigation: ADVERSARIAL_NAV,
        workspaces: [
          {
            id: "ws-2",
            name: "Second Workspace",
            role: "tenant_owner",
            current: false,
          },
        ],
        attentionDeliveryCount: 5,
        openReviewCount: 5,
        t,
      }),
      [],
      `invalid role ${String(invalidRole)} must produce zero commands`,
    );
  }
});

test("quick-jump search filters EN and AR commands, handles workspaces safely, and returns empty state when unmatched", () => {
  const workspaces = [
    { id: "ws-1", name: "Current Org", role: "tenant_owner", current: true },
    { id: "ws-2", name: "Acme Support", role: "tenant_admin", current: false },
    { id: "ws-2", name: "Duplicate Org", role: "tenant_admin", current: false },
    {
      id: "ws-3",
      name: "دعم الشرق الأوسط",
      role: "supervisor",
      current: false,
    },
    {
      id: "ws-bad",
      name: "Invalid Role Org",
      role: "platform_admin",
      current: false,
    },
    { id: "", name: "Empty ID Org", role: "tenant_owner", current: false },
  ];

  const enCommands = buildQuickJumpCommands({
    role: "tenant_owner",
    isPrivateDemo: false,
    currentView: "inbox",
    navigation: ALL_NAV,
    workspaces,
    canSwitchWorkspace: true,
    attentionDeliveryCount: 2,
    openReviewCount: 3,
    t: translatorFor(englishMessages),
  });
  const currentInbox = enCommands.find((c) => c.id === "view:inbox");
  assert.equal(currentInbox?.group === "views" && currentInbox.current, true);

  const workspaceEntries = enCommands.filter((c) => c.group === "workspaces");
  assert.deepEqual(
    workspaceEntries.map((e) => e.workspaceId),
    ["ws-2", "ws-3"],
  );
  for (const entry of workspaceEntries) {
    assert.equal(entry.isolatedLabel, true);
  }

  assert.equal(
    filterQuickJumpCommands(enCommands, "review queue").some(
      (c) => c.id === "triage:review-queue",
    ),
    true,
  );
  assert.equal(
    filterQuickJumpCommands(enCommands, "acme").some(
      (c) => c.id === "workspace:ws-2",
    ),
    true,
  );
  assert.deepEqual(
    filterQuickJumpCommands(enCommands, "nonexistent-destination-xyz"),
    [],
  );

  const noSwitch = buildQuickJumpCommands({
    role: "tenant_owner",
    isPrivateDemo: false,
    currentView: "overview",
    navigation: ALL_NAV,
    workspaces,
    canSwitchWorkspace: false,
    t: translatorFor(englishMessages),
  });
  assert.equal(noSwitch.some((c) => c.group === "workspaces"), false);

  const arCommands = buildQuickJumpCommands({
    role: "tenant_owner",
    isPrivateDemo: false,
    currentView: "overview",
    navigation: ALL_NAV,
    workspaces,
    canSwitchWorkspace: true,
    attentionDeliveryCount: 4,
    openReviewCount: 1,
    t: translatorFor(arabicMessages),
  });
  assert.equal(
    filterQuickJumpCommands(arCommands, "اعدادات").some(
      (c) => c.id === "view:settings",
    ),
    true,
  );
  assert.equal(
    filterQuickJumpCommands(arCommands, "قائمة مراجعة").some(
      (c) => c.id === "triage:review-queue",
    ),
    true,
  );
  assert.equal(
    filterQuickJumpCommands(arCommands, "الشرق").some(
      (c) => c.id === "workspace:ws-3",
    ),
    true,
  );
  assert.deepEqual(filterQuickJumpCommands(arCommands, "وجهة-غير-موجودة"), []);
});

test("shortcut target and open-modal guards protect editable inputs and active dialogs", () => {
  assert.equal(isEditableShortcutTarget(null), false);
  assert.equal(isEditableShortcutTarget({ tagName: "BODY" }), false);
  assert.equal(isEditableShortcutTarget({ tagName: "BUTTON" }), false);
  for (const tagName of ["INPUT", "textarea", "SELECT"]) {
    assert.equal(isEditableShortcutTarget({ tagName }), true);
  }
  assert.equal(
    isEditableShortcutTarget({ tagName: "DIV", isContentEditable: true }),
    true,
  );
  assert.equal(
    isEditableShortcutTarget({
      tagName: "DIV",
      getAttribute: (n) => (n === "role" ? "combobox" : null),
    }),
    true,
  );
  assert.equal(
    isEditableShortcutTarget({
      tagName: "SPAN",
      closest: () => ({ tagName: "INPUT" }),
    }),
    true,
  );
  assert.equal(hasOpenModalDialog(null), false);
  assert.equal(hasOpenModalDialog({ querySelector: () => null }), false);
  assert.equal(
    hasOpenModalDialog({ querySelector: () => ({ tagName: "DIALOG" }) }),
    true,
  );
});

test("QuickJumpDialog reuses ModalDialog and MarketingIcon with <= 520 px width, ARIA combobox keyboard nav, RTL isolation, and lazy loading", async () => {
  const [dialog, dialogCss, triggerCss, app, tenantUi] = await Promise.all([
    read("app/QuickJumpDialog.tsx"),
    read("app/QuickJumpDialog.module.css"),
    read("app/QuickJumpTrigger.module.css"),
    read("app/WasalXApp.tsx"),
    read("app/tenant-ui.tsx"),
  ]);

  assert.match(dialog, /import \{ ModalDialog \} from "\.\/ModalDialog";/u);
  assert.match(dialog, /import \{ MarketingIcon \} from "\.\/MarketingIcon";/u);
  assert.match(dialog, /<ModalDialog[\s\S]*close=\{close\}/u);
  assert.match(dialog, /data-modal-initial-focus=""/u);
  assert.match(dialog, /role="combobox"/u);
  assert.match(dialog, /role="listbox"/u);
  assert.match(dialog, /role="option"/u);
  assert.match(dialog, /aria-activedescendant=/u);
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "Enter"]) {
    assert.match(dialog, new RegExp(`"${key}"`, "u"));
  }
  assert.match(dialog, /<bdi dir="auto">\{command\.label\}<\/bdi>/u);
  assert.match(dialog, /dir="auto"/u);
  assert.doesNotMatch(dialog, /\baria-busy\b/u);
  for (const match of dialog.matchAll(/<button\b[^>]*>/gu)) {
    assert.match(match[0], /type="button"/u);
  }

  assert.match(dialogCss, /\.dialog\s*\{[^}]*width:\s*min\(520px,\s*100%\);/u);
  assert.match(dialogCss, /border-radius:\s*var\(--wx-radius-dialog\);/u);
  const mediaQueries = [
    "forced-colors: active",
    "prefers-reduced-motion: reduce",
    "any-pointer: coarse",
  ];
  for (const media of mediaQueries) {
    assert.match(dialogCss, new RegExp(`@media \\(${media}\\)`, "u"));
    assert.match(triggerCss, new RegExp(`@media \\(${media}\\)`, "u"));
  }
  assert.doesNotMatch(dialogCss, /letter-spacing/u);
  assert.match(
    triggerCss,
    /@media \(width <= 760px\)\s*\{\s*\.trigger\s*\{\s*display:\s*none;/u,
  );

  assert.match(
    app,
    /const QuickJumpDialog = lazy\(async \(\) => \(\{ default: \(await import\("\.\/QuickJumpDialog"\)\)\.QuickJumpDialog \}\)\);/u,
  );
  assert.doesNotMatch(app, /^import [^;]* from "\.\/QuickJumpDialog";/mu);
  assert.match(
    app,
    /const visibleNavigation = NAV\.filter\(\(\[id\]\) => canAccessTenantView\(id, role, isPrivateDemo\)\);/u,
  );
  assert.match(app, /event\.key\.toLocaleLowerCase\("en"\) !== "k"/u);
  assert.match(app, /hasOpenModalDialog\(document\)/u);
  assert.match(app, /aria-keyshortcuts="Control\+K Meta\+K"/u);

  assert.match(tenantUi, /event\.key !== "\/"/u);
  assert.match(tenantUi, /isEditableShortcutTarget\(event\.target\)/u);
  assert.match(tenantUi, /hasOpenModalDialog\(document\)/u);
  assert.match(tenantUi, /t\("common\.shortcut\.filter"\)/u);
});
