import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  SETTINGS_QUICK_JUMP_TABS,
  buildQuickJumpCommands,
  canAccessReviewQueue,
  canAccessSettingsTab,
  canAccessTenantView,
  filterQuickJumpCommands,
  hasOpenModalDialog,
  isEditableShortcutTarget,
} from "../app/quick-jump-commands.ts";
import * as messages from "../lib/i18n/messages/index.ts";
import { translateMessage } from "../lib/i18n/translate.ts";
import { can, tenantRoles } from "../lib/tenant-permissions.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

function translatorFor(dictionary) {
  return (key, values) => translateMessage(dictionary, key, values);
}

function ws(id, name, role, current = false) {
  return { id, name, role, current };
}

function viewIdsOf(commands) {
  const views = commands.filter((c) => c.group === "views");
  return views.map((c) => c.viewId);
}

function settingsTabsOf(commands) {
  const sections = commands.filter((c) => c.group === "sections");
  return sections.map((c) => c.tab);
}

function hasMatch(commands, query, id) {
  const matches = filterQuickJumpCommands(commands, query);
  return matches.some((c) => c.id === id);
}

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

const EXPECTED_LIVE_SETTINGS_TABS = {
  tenant_owner: [
    "general",
    "identity",
    "security",
    "groupHistory",
    "privacy",
    "mailboxes",
  ],
  tenant_admin: ["general", "identity", "security", "groupHistory", "privacy"],
  supervisor: ["general", "identity", "security", "groupHistory"],
  agent: [],
  auditor: ["general", "identity", "security", "groupHistory", "privacy"],
};

const EXPECTED_DEMO_SETTINGS_TABS = {
  tenant_owner: ["privacy"],
  tenant_admin: ["privacy"],
  supervisor: [],
  agent: [],
  auditor: ["privacy"],
};

test("quick-jump role matrix fails closed for every role", () => {
  const t = translatorFor(messages.englishMessages);
  const forbiddenRoute = /platform|privacy|support-access|admin/iu;
  const forbiddenCommand = /platform|support-access|admin/iu;
  const reviewId = "triage:review-queue";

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
    const liveIds = viewIdsOf(liveCommands);
    assert.deepEqual(liveIds, EXPECTED_LIVE_VIEWS[role]);
    assert.deepEqual(
      settingsTabsOf(liveCommands),
      EXPECTED_LIVE_SETTINGS_TABS[role],
    );
    for (const command of liveCommands) {
      assert.doesNotMatch(command.id, forbiddenCommand);
      assert.notEqual(command.icon, "arrow");
      if (command.group === "views") {
        assert.doesNotMatch(command.id, forbiddenRoute);
        assert.ok(canAccessTenantView(command.viewId, role, false));
      }
      if (command.group === "sections") {
        assert.equal(command.action.view, "settings");
        assert.ok(canAccessSettingsTab(command.tab, role, false));
      }
    }
    const hasReview = liveCommands.some((c) => c.id === reviewId);
    const canReadReview = can(role, "review:read");
    const canReadDelivery = can(role, "delivery:read");
    assert.equal(hasReview, canReadReview && canReadDelivery);

    const demoCommands = buildQuickJumpCommands({
      role,
      isPrivateDemo: true,
      currentView: "overview",
      navigation: ADVERSARIAL_NAV,
      attentionDeliveryCount: 1,
      openReviewCount: 4,
      t,
    });
    const demoIds = viewIdsOf(demoCommands);
    assert.deepEqual(demoIds, EXPECTED_DEMO_VIEWS[role]);
    assert.deepEqual(
      settingsTabsOf(demoCommands),
      EXPECTED_DEMO_SETTINGS_TABS[role],
    );
    const demoHasReview = demoCommands.some((c) => c.id === reviewId);
    assert.equal(demoHasReview, false);
  }

  const blocked = ["cases", "team", "support", "audit", "settings"];
  for (const forbidden of blocked) {
    assert.equal(canAccessTenantView(forbidden, "agent", false), false);
  }
  assert.equal(canAccessReviewQueue("agent", false), false);
  assert.equal(canAccessTenantView("support", "supervisor", false), false);
  assert.equal(canAccessTenantView("inbox", "auditor", false), false);

  // Settings sub-section RBAC fails closed for unauthorized roles, demo mode, and unknown tabs.
  for (const tab of SETTINGS_QUICK_JUMP_TABS) {
    assert.equal(canAccessSettingsTab(tab, "agent", false), false);
  }
  assert.equal(canAccessSettingsTab("mailboxes", "tenant_owner", false), true);
  assert.equal(canAccessSettingsTab("mailboxes", "tenant_owner", true), false);
  for (const nonOwner of ["tenant_admin", "supervisor", "agent", "auditor"]) {
    assert.equal(canAccessSettingsTab("mailboxes", nonOwner, false), false);
  }
  assert.equal(canAccessSettingsTab("privacy", "supervisor", false), false);
  assert.equal(canAccessSettingsTab("privacy", "supervisor", true), false);
  assert.equal(canAccessSettingsTab("unknown", "tenant_owner", false), false);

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
    const canOverview = canAccessTenantView("overview", invalidRole, false);
    assert.equal(canOverview, false);
    assert.equal(canAccessReviewQueue(invalidRole, false), false);
    assert.equal(canAccessSettingsTab("general", invalidRole, false), false);
    assert.equal(canAccessSettingsTab("mailboxes", invalidRole, false), false);
    const denied = buildQuickJumpCommands({
      role: invalidRole,
      isPrivateDemo: false,
      currentView: "overview",
      navigation: ADVERSARIAL_NAV,
      workspaces: [ws("ws-2", "Second Workspace", "tenant_owner")],
      attentionDeliveryCount: 5,
      openReviewCount: 5,
      t,
    });
    assert.deepEqual(denied, []);
  }
});

test("quick-jump filters EN and AR commands safely", () => {
  const workspaces = [
    ws("ws-1", "Current Org", "tenant_owner", true),
    ws("ws-2", "Acme Support", "tenant_admin"),
    ws("ws-2", "Dup Org", "tenant_admin"),
    ws("ws-3", "دعم الشرق الأوسط", "supervisor"),
    ws("ws-bad", "Invalid Role Org", "platform_admin"),
    ws("", "Empty ID Org", "tenant_owner"),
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
    t: translatorFor(messages.englishMessages),
  });
  const currentInbox = enCommands.find((c) => c.id === "view:inbox");
  assert.equal(currentInbox?.group, "views");
  assert.equal(currentInbox.current, true);

  for (const command of enCommands) {
    assert.notEqual(command.icon, "arrow");
  }
  const wsItems = enCommands.filter((c) => c.group === "workspaces");
  const workspaceIds = wsItems.map((e) => e.workspaceId);
  assert.deepEqual(workspaceIds, ["ws-2", "ws-3"]);
  for (const entry of wsItems) {
    assert.equal(entry.isolatedLabel, true);
    assert.equal(entry.icon, "group");
  }

  assert.ok(hasMatch(enCommands, "review queue", "triage:review-queue"));
  assert.ok(hasMatch(enCommands, "customer email", "settings:mailboxes"));
  assert.ok(hasMatch(enCommands, "privacy", "settings:privacy"));
  assert.ok(hasMatch(enCommands, "security", "settings:security"));
  const mailboxJump = enCommands.find((c) => c.id === "settings:mailboxes");
  assert.deepEqual(mailboxJump?.action, {
    type: "navigate",
    view: "settings",
    target: { tab: "mailboxes" },
  });
  assert.ok(hasMatch(enCommands, "acme", "workspace:ws-2"));
  const missingEn = filterQuickJumpCommands(enCommands, "no-such-route");
  assert.deepEqual(missingEn, []);

  const noSwitch = buildQuickJumpCommands({
    role: "tenant_owner",
    isPrivateDemo: false,
    currentView: "overview",
    navigation: ALL_NAV,
    workspaces,
    canSwitchWorkspace: false,
    t: translatorFor(messages.englishMessages),
  });
  const hasWorkspaces = noSwitch.some((c) => c.group === "workspaces");
  assert.equal(hasWorkspaces, false);

  const arCommands = buildQuickJumpCommands({
    role: "tenant_owner",
    isPrivateDemo: false,
    currentView: "overview",
    navigation: ALL_NAV,
    workspaces,
    canSwitchWorkspace: true,
    attentionDeliveryCount: 4,
    openReviewCount: 1,
    t: translatorFor(messages.arabicMessages),
  });
  assert.ok(hasMatch(arCommands, "اعدادات", "view:settings"));
  assert.ok(
    hasMatch(arCommands, "البريد الالكتروني للعملاء", "settings:mailboxes"),
  );
  assert.ok(hasMatch(arCommands, "الخصوصية", "settings:privacy"));
  assert.ok(hasMatch(arCommands, "الامان", "settings:security"));
  assert.ok(hasMatch(arCommands, "قائمة مراجعة", "triage:review-queue"));
  assert.ok(hasMatch(arCommands, "الشرق", "workspace:ws-3"));
  const missingAr = filterQuickJumpCommands(arCommands, "وجهة-مفقودة");
  assert.deepEqual(missingAr, []);
});

test("shortcut guards protect inputs and open modals", () => {
  assert.equal(isEditableShortcutTarget(null), false);
  assert.equal(isEditableShortcutTarget({ tagName: "BODY" }), false);
  assert.equal(isEditableShortcutTarget({ tagName: "BUTTON" }), false);
  for (const tagName of ["INPUT", "textarea", "SELECT"]) {
    assert.equal(isEditableShortcutTarget({ tagName }), true);
  }
  const editableDiv = { tagName: "DIV", isContentEditable: true };
  assert.equal(isEditableShortcutTarget(editableDiv), true);
  const comboboxTarget = {
    tagName: "DIV",
    getAttribute(name) {
      return name === "role" ? "combobox" : null;
    },
  };
  assert.equal(isEditableShortcutTarget(comboboxTarget), true);
  const nestedInputTarget = {
    tagName: "SPAN",
    closest() {
      return { tagName: "INPUT" };
    },
  };
  assert.equal(isEditableShortcutTarget(nestedInputTarget), true);
  assert.equal(hasOpenModalDialog(null), false);
  const emptyDoc = {
    querySelector() {
      return null;
    },
  };
  assert.equal(hasOpenModalDialog(emptyDoc), false);
  const openDialogDoc = {
    querySelector() {
      return { tagName: "DIALOG" };
    },
  };
  assert.equal(hasOpenModalDialog(openDialogDoc), true);
});

test("QuickJumpDialog reuses shared primitives lazily", async () => {
  const dialog = await read("app/QuickJumpDialog.tsx");
  const dialogCss = await read("app/QuickJumpDialog.module.css");
  const triggerCss = await read("app/QuickJumpTrigger.module.css");
  const app = await read("app/WasalXApp.tsx");
  const tenantUi = await read("app/tenant-ui.tsx");

  assert.match(dialog, /import \{ ModalDialog \} from "\.\/ModalDialog";/u);
  const iconImport = /import \{ MarketingIcon \} from "\.\/MarketingIcon";/u;
  assert.match(dialog, iconImport);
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
  const statusRoles = dialog.match(/role="status"/gu) ?? [];
  assert.equal(statusRoles.length, 1);
  for (const match of dialog.matchAll(/<button\b[^>]*>/gu)) {
    assert.match(match[0], /type="button"/u);
  }

  const widthRule = /\.dialog\s*\{[^}]*width:\s*min\(520px,\s*100%\);/u;
  assert.match(dialogCss, widthRule);
  assert.match(dialogCss, /border-radius:\s*var\(--wx-radius-dialog\);/u);
  assert.match(
    dialogCss,
    /\.option\[aria-selected="true"\] :is\(\.mark, \.badge, \.count\) \{\s*border-color: highlighttext;\s*color: highlighttext;\s*background: highlight;\s*\}/u,
  );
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
  assert.match(app, /aria-expanded=\{quickJumpOpen && canOpenQuickJump\}/u);
  assert.match(app, /disabled=\{!canOpenQuickJump\}/u);

  assert.match(tenantUi, /event\.key !== "\/"/u);
  assert.match(tenantUi, /isEditableShortcutTarget\(event\.target\)/u);
  assert.match(tenantUi, /hasOpenModalDialog\(document\)/u);
  assert.match(tenantUi, /t\("common\.shortcut\.filter"\)/u);
});

test("eager shell keeps quick-jump-commands lazy", async () => {
  const app = await read("app/WasalXApp.tsx");
  const tenantUi = await read("app/tenant-ui.tsx");
  const dialog = await read("app/QuickJumpDialog.tsx");

  const staticCommandsImport =
    /from\s+["']\.\/quick-jump-commands(?:\.ts)?["']/u;
  assert.doesNotMatch(app, staticCommandsImport);
  assert.doesNotMatch(tenantUi, staticCommandsImport);
  assert.match(app, /from\s+"\.\/quick-jump-access\.ts";/u);
  assert.match(tenantUi, /from\s+"\.\/quick-jump-access\.ts";/u);
  assert.match(dialog, /from\s+"\.\/quick-jump-commands\.ts";/u);

  const access = await read("app/quick-jump-access.ts");
  assert.doesNotMatch(access, /quick-jump-commands|tenant-view-titles/u);
  for (const helper of [
    "buildQuickJumpCommands",
    "filterQuickJumpCommands",
    "normalizeQuickJumpText",
    "canAccessReviewQueue",
    "canAccessSettingsTab",
    "SETTINGS_QUICK_JUMP_TABS",
  ]) {
    assert.doesNotMatch(access, new RegExp(`\\b${helper}\\b`, "u"));
  }

  const accessMod = await import("../app/quick-jump-access.ts");
  assert.equal(accessMod.canAccessTenantView, canAccessTenantView);
  assert.equal(accessMod.hasOpenModalDialog, hasOpenModalDialog);
  assert.equal(accessMod.isEditableShortcutTarget, isEditableShortcutTarget);
});
