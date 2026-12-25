import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { canonicalCss, sourceText } from "./helpers/css-source.mjs";
import { arabicShellMessages } from "../lib/i18n/messages/ar/shell.ts";
import { englishShellMessages } from "../lib/i18n/messages/en/shell.ts";
import {
  PLACES,
  SETTINGS_GROUPS,
  SETTINGS_TABS,
  canAccessSettingsTab,
  landingView,
  placeOf,
  settingsSectionOf,
  visiblePlaces,
  visibleSettingsGroups,
} from "../app/places.ts";
import { canAccessTenantView } from "../app/quick-jump-access.ts";
import { arabicTenantMessages } from "../lib/i18n/messages/ar/tenant.ts";
import { englishTenantMessages } from "../lib/i18n/messages/en/tenant.ts";
import { can, tenantRoles } from "../lib/tenant-permissions.ts";

const root = new URL("../", import.meta.url);
const read = async (path) =>
  sourceText(path, await readFile(new URL(path, root), "utf8"));

test("the rail holds five places with EN and AR names, and every view has one place", async () => {
  assert.deepEqual(
    PLACES.map(({ id }) => [
      id,
      englishShellMessages[`shell.place.${id}`],
      arabicShellMessages[`shell.place.${id}`],
    ]),
    [
      ["inbox", "Inbox", "الوارد"],
      ["home", "Home", "الرئيسية"],
      ["channels", "Channels", "القنوات"],
      ["automation", "Automation", "الأتمتة"],
      ["settings", "Settings", "الإعدادات"],
    ],
  );

  const app = await read("app/WasalXApp.tsx");
  const nav = app.match(/const NAV = \[([\s\S]*?)\] as const;/u)?.[1];
  assert.ok(nav, "WasalXApp.tsx declares NAV");
  const navIds = [...nav.matchAll(/\["([^"]+)",\s*"[^"]+",\s*"[^"]+"\]/gu)].map(
    ([, id]) => id,
  );
  const grouped = PLACES.flatMap(({ views }) => views);
  assert.equal(new Set(grouped).size, grouped.length, "no view has two places");
  assert.deepEqual([...grouped].sort(), [...navIds].sort());
  for (const { id, views } of PLACES)
    for (const view of views) assert.equal(placeOf(view), id);
  for (const { views } of PLACES.filter(({ id }) => !["inbox", "settings"].includes(id)))
    for (const view of views) {
      assert.ok(englishShellMessages[`shell.view.${view}`], `${view} tab in English`);
      assert.ok(arabicShellMessages[`shell.view.${view}`], `${view} tab in Arabic`);
    }
});

test("each role sees its own places; agents get Inbox and Home, auditors have no Inbox", () => {
  const ids = (role, demo = false) => visiblePlaces(role, demo).map(({ id }) => id);
  const everything = ["inbox", "home", "channels", "automation", "settings"];
  for (const role of ["tenant_owner", "tenant_admin", "supervisor"])
    assert.deepEqual(ids(role), everything, role);
  assert.deepEqual(ids("agent"), ["inbox", "home"]);
  assert.deepEqual(ids("auditor"), ["home", "channels", "automation", "settings"]);
  assert.deepEqual(ids("platform_admin"), [], "an unknown role sees nothing");

  for (const demo of [false, true])
    for (const role of tenantRoles) {
      for (const { id, views } of visiblePlaces(role, demo)) {
        assert.ok(views.length > 0, `${role} never sees the empty place ${id}`);
        for (const view of views)
          assert.ok(canAccessTenantView(view, role, demo), `${role} may open ${view}`);
      }
      assert.ok(!ids(role, demo).includes("inbox") || !demo, "the preview has no Inbox");
    }

  assert.equal(landingView("agent", false), "inbox");
  assert.equal(landingView("agent", true), "overview", "the preview has no Inbox");
  for (const role of tenantRoles.filter((item) => item !== "agent"))
    assert.equal(landingView(role, false), "overview");
  // What an agent may read stays reachable by link.
  for (const view of ["connections", "groups", "rules", "deliveries"])
    assert.ok(canAccessTenantView(view, "agent", false));
  for (const view of ["cases", "team", "support", "audit", "settings", "reports"])
    assert.equal(canAccessTenantView(view, "agent", false), false);
});

test("Settings shows only the sections a role may open and keeps older links", () => {
  const sections = (role, demo = false) =>
    visibleSettingsGroups(role, demo).flatMap((group) => group.sections.map(({ id }) => id));
  const owner = SETTINGS_GROUPS.flatMap((group) => group.sections.map(({ id }) => id));
  assert.deepEqual(sections("tenant_owner"), owner);
  assert.deepEqual(sections("tenant_admin"), owner.filter((id) => id !== "email"));
  assert.deepEqual(
    sections("supervisor"),
    owner.filter((id) => !["teams", "email", "privacy", "support"].includes(id)),
  );
  assert.deepEqual(sections("agent"), []);
  assert.deepEqual(
    sections("auditor"),
    owner.filter((id) => !["teams", "email"].includes(id)),
  );
  assert.deepEqual(sections("tenant_owner", true), ["privacy", "audit"]);
  assert.deepEqual(sections("agent", true), []);
  for (const tab of SETTINGS_TABS)
    assert.equal(canAccessSettingsTab(tab, "agent", false), false, tab);

  const at = (view, tab, role = "tenant_owner") => settingsSectionOf(view, tab, role, false);
  assert.equal(at("settings", null), "general");
  assert.equal(at("settings", "unknown"), "general");
  assert.equal(at("settings", "identity"), "signIn");
  assert.equal(at("settings", "security"), "signIn");
  assert.equal(at("settings", "groupHistory"), "privacy");
  assert.equal(at("settings", "mailboxes"), "email");
  assert.equal(at("settings", "mailboxes", "tenant_admin"), "general");
  assert.equal(at("team", null), "people");
  assert.equal(at("team", "teams"), "teams");
  assert.equal(at("team", "teams", "supervisor"), "people");
  assert.equal(at("support", null), "support");
  assert.equal(at("audit", null), "audit");
  for (const { id } of SETTINGS_GROUPS) {
    assert.ok(englishShellMessages[`shell.settingsGroup.${id}`]);
    assert.ok(arabicShellMessages[`shell.settingsGroup.${id}`]);
  }
  for (const id of owner) {
    assert.ok(englishShellMessages[`shell.settings.${id}`]);
    assert.ok(arabicShellMessages[`shell.settings.${id}`]);
  }
});

test("navigation is links with one current page, named groups and quiet counts", async () => {
  const navigation = await read("app/ShellNavigation.tsx");
  assert.match(navigation, /id="primary-navigation"/u);
  assert.equal(navigation.match(/aria-current=\{\s*current ===/gu)?.length, 3);
  assert.match(navigation, /role="group"\s+aria-labelledby=\{`settings-group-\$\{group\.id\}`\}/u);
  assert.match(navigation, /<em aria-hidden="true">/u, "the count is read once, in the link's name");
  assert.match(
    navigation,
    /event\.metaKey \|\|\s+event\.ctrlKey \|\|\s+event\.shiftKey \|\|\s+event\.altKey/u,
  );
});

test("the frame uses tokens and logical sides, and keeps its touch and forced-color rules", async () => {
  const css = canonicalCss(
    await readFile(new URL("app/Shell.module.css", root), "utf8"),
  );
  assert.match(css, /\.shell\{[^}]*padding-inline-start:var\(--wx-sidebar-width\)/u);
  assert.doesNotMatch(css, /(?:margin|padding|border)-(?:left|right)|(?:^|[;{])(?:left|right):/u);
  assert.match(css, /\[lang="ar"\] \.heading h1\{letter-spacing:0\}/u);
  assert.match(css, /\[dir="rtl"\] \.back svg\{transform:scaleX\(-1\)\}|\[dir="rtl"\] \.settingsChevron,\[dir="rtl"\] \.back svg\{transform:scaleX\(-1\)\}/u);
  assert.match(css, /\.tabs a\{[^}]*min-block-size:2\.75rem/u, "tabs are 44 px targets");
  assert.match(css, /\.places a\{min-block-size:3\.25rem/u, "bottom bar targets");
  assert.match(css, /env\(safe-area-inset-bottom\)/u);
  assert.match(css, /:has\(:global\(\[data-phone-immersive\]\)\) \.places/u, "an open conversation hides the bar");
  assert.match(
    css,
    /@media\(forced-colors:active\)\{\.places a\[aria-current="page"\],\.tabs a\[aria-current="page"\],\.settingsLinks a\[aria-current="page"\]\{border:1px solid Highlight;background:Highlight;color:HighlightText/u,
  );
});

test("Connect number CTA moves out of the global topbar into Connections and Overview 0/0 setup (#1313)", async () => {
  const [app, design] = await Promise.all([
    read("app/WasalXApp.tsx"),
    read("DESIGN.md"),
  ]);

  assert.equal(
    englishTenantMessages["tenant.connections.connect"],
    "Connect number",
  );
  assert.equal(arabicTenantMessages["tenant.connections.connect"], "ربط رقم");

  const rail = app.match(/<div className=\{styles\.rail\}>([\s\S]*?)<main /u);
  assert.ok(rail, "WasalXApp.tsx renders the rail");
  assert.doesNotMatch(
    rail[1],
    /connect-number-action|tenant\.connections\.connect|setConnectionModal/u,
    "the frame must not render a competing Connect number primary action",
  );

  // Only tenant_owner and tenant_admin hold connection:write, and demo mode fails closed.
  assert.match(
    app,
    /const canConfigure = !isPrivateDemo && can\(role, "connection:write"\);/u,
  );
  assert.deepEqual(
    tenantRoles.filter((role) => can(role, "connection:write")),
    ["tenant_owner", "tenant_admin"],
  );
  assert.match(
    app,
    /<Overview[\s\S]*?onConnect=\{canConfigure \? \(\) => setConnectionModal\(true\) : undefined\}[\s\S]*?canConfigure=\{canConfigure\}/u,
  );
  assert.match(
    app,
    /<Connections[\s\S]*?onConnect=\{canConfigure \? \(\) => setConnectionModal\(true\) : undefined\}[\s\S]*?canConfigure=\{canConfigure\}/u,
  );

  const connectionsView = await read("app/Connections.tsx");
  const overviewStart = app.indexOf("function Overview(");
  const healthStart = app.indexOf("function Health(", overviewStart);
  const connectionsStart = connectionsView.indexOf("export function Connections(");
  assert.ok(
    overviewStart > 0 &&
      healthStart > overviewStart &&
      connectionsStart > 0,
  );
  const overview = app.slice(overviewStart, healthStart);
  const connections = connectionsView.slice(connectionsStart);

  // Connections view header renders Connect number gated on canConfigure && onConnect.
  assert.match(
    connections,
    /<section\s+className="panel table-panel connections-panel"\s+aria-labelledby="messaging-connections-title"\s*>\s*<div className="panel-heading">[\s\S]*?\{canConfigure && onConnect \? \(\s*<button\s+className="button primary icon-action connect-number-action"\s+type="button"\s+aria-label=\{t\("tenant\.connections\.connect"\)\}\s+title=\{t\("tenant\.connections\.connect"\)\}\s+onClick=\{onConnect\}\s*>\s*<MarketingIcon name="plus" \/>\s*<span className="connect-number-action-label">\s*\{t\("tenant\.connections\.connect"\)\}\s*<\/span>\s*<\/button>\s*\) : null\}\s*<\/div>/u,
  );

  // Overview renders Connect number only in the 0/0 empty setup panel when canConfigure is true.
  assert.match(
    overview,
    /\{noConnections && canConfigure && onConnect \? \(\s*<section\s+className="panel recent connections-panel overview-setup-panel"\s+aria-labelledby="overview-connect-setup-title"\s*>\s*<div className="panel-heading">[\s\S]*?<button\s+className="button primary icon-action connect-number-action"\s+type="button"\s+aria-label=\{t\("tenant\.connections\.connect"\)\}\s+title=\{t\("tenant\.connections\.connect"\)\}\s+onClick=\{onConnect\}\s*>\s*<MarketingIcon name="plus" \/>\s*<span className="connect-number-action-label">\s*\{t\("tenant\.connections\.connect"\)\}\s*<\/span>\s*<\/button>\s*<\/div>\s*<\/section>\s*\) : null\}/u,
  );
  assert.equal(
    overview.match(
      /className="button primary icon-action connect-number-action"/gu,
    )?.length,
    1,
    "Overview renders at most one Connect number CTA without duplicating button names",
  );
  assert.match(
    design,
    /It holds only shell utilities: a view.s own actions/u,
    "DESIGN.md documents contextual primary action placement outside the rail",
  );
});

test("Connect number contextual CSS removes mobile bare-plus rules and keeps logical RTL layout (#1313)", async () => {
  const globals = await read("app/globals.css");

  assert.doesNotMatch(
    globals,
    /\.top-actions>\.connect-number-action|\.connect-number-action-label\{display:none\}|\.connect-number-action\{flex:1\}/u,
    "removed dead topbar mobile bare-plus and narrow-topbar flex rules",
  );
  assert.match(
    globals,
    /\.connections-panel>\.panel-heading\{flex-wrap:wrap\}/u,
  );
  assert.match(
    globals,
    /\.connections-panel>\.panel-heading>\.button\{flex:none;max-inline-size:100%;margin-inline-start:auto\}/u,
  );
  assert.match(
    globals,
    /\.overview-setup-panel>\.panel-heading\{border-block-end:0\}/u,
  );
  assert.match(
    globals,
    /@media\(max-width:760px\)\{[^\n]*\.connections-panel>\.panel-heading\{align-items:flex-start;flex-direction:column\}\.connections-panel>\.panel-heading>\.button\{margin-inline-start:0\}/u,
  );
});
