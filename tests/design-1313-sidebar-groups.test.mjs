import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { arabicTenantMessages } from "../lib/i18n/messages/ar/tenant.ts";
import { englishTenantMessages } from "../lib/i18n/messages/en/tenant.ts";
import { can, tenantRoles } from "../lib/tenant-permissions.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

function parseNavAndSections(source) {
  const navBlock = source.match(/const NAV = \[([\s\S]*?)\] as const;/u)?.[1];
  assert.ok(navBlock, "WasalXApp.tsx declares NAV");
  const navPattern = /\["([^"]+)",\s*"[^"]+",\s*"[^"]+"\]/gu;
  const navIds = [...navBlock.matchAll(navPattern)].map(([, id]) => id);
  const sectionsBlock = source.match(
    /const NAV_SECTIONS:[\s\S]*?=\s*\[([\s\S]*?)\];/u,
  )?.[1];
  assert.ok(sectionsBlock, "WasalXApp.tsx declares NAV_SECTIONS");
  const sectionPattern =
    /\{\s*id:\s*"([^"]+)",\s*labelKey:\s*"([^"]+)",\s*items:\s*\[([^\]]*)\],\s*\}/gu;
  const sections = [...sectionsBlock.matchAll(sectionPattern)].map(
    ([, id, labelKey, rawItems]) => ({
      id,
      labelKey,
      items: [...rawItems.matchAll(/"([^"]+)"/gu)].map(([, item]) => item),
    }),
  );
  return { navIds, sections };
}

test("sidebar renders three quiet navigation sections with EN and AR headings (#1313)", async () => {
  const expected = [
    ["tenant.navigation.sections.operate", "Operate", "التشغيل"],
    [
      "tenant.navigation.sections.channels",
      "Channels & Automation",
      "القنوات والأتمتة",
    ],
    ["tenant.navigation.sections.workspace", "Workspace", "مساحة العمل"],
  ];

  for (const [key, enLabel, arLabel] of expected) {
    assert.equal(englishTenantMessages[key], enLabel);
    assert.equal(arabicTenantMessages[key], arLabel);
  }

  const app = await read("app/WasalXApp.tsx");
  assert.match(
    app,
    /const headingId = `primary-navigation-section-\$\{section\.id\}`;/u,
  );
  assert.match(
    app,
    /<div\s+key=\{section\.id\}\s+className="sidebar-group"\s+role="group"\s+aria-labelledby=\{headingId\}\s*>/u,
  );
  assert.match(
    app,
    /<span id=\{headingId\} className="sidebar-group-heading">\s*\{t\(section\.labelKey\)\}\s*<\/span>/u,
  );
  assert.match(app, /<div className="sidebar-group-items">/u);
});

test("every sidebar nav item belongs to one section and empty sections are omitted per role (#1313)", async () => {
  const app = await read("app/WasalXApp.tsx");
  const { navIds, sections } = parseNavAndSections(app);

  assert.deepEqual(sections, [
    {
      id: "operate",
      labelKey: "tenant.navigation.sections.operate",
      items: ["overview", "inbox", "cases", "deliveries"],
    },
    {
      id: "channels",
      labelKey: "tenant.navigation.sections.channels",
      items: [
        "connections",
        "groups",
        "routing",
        "automation",
        "rules",
        "plugins",
      ],
    },
    {
      id: "workspace",
      labelKey: "tenant.navigation.sections.workspace",
      items: ["team", "support", "audit", "settings"],
    },
  ]);

  const groupedIds = sections.flatMap((section) => section.items);
  assert.equal(
    new Set(groupedIds).size,
    groupedIds.length,
    "no navigation item is duplicated across sidebar sections",
  );
  assert.deepEqual(
    [...groupedIds].sort(),
    [...navIds].sort(),
    "every NAV item belongs to exactly one sidebar section",
  );
  assert.match(
    app,
    /function groupVisibleNavigation[\s\S]*?\.filter\(\(section\) => section\.items\.length > 0\)/u,
    "empty sections are omitted instead of rendering bare headings",
  );

  const visibleFor = (role, demo) => {
    const allowed = new Set(
      navIds.filter(
        (id) =>
          (id !== "audit" || can(role, "audit:read")) &&
          (id !== "settings" || can(role, "settings:read")) &&
          (id !== "team" || (!demo && can(role, "team:read"))) &&
          (id !== "support" || (!demo && can(role, "support:read"))) &&
          (id !== "cases" || (!demo && can(role, "case:read"))) &&
          (id !== "inbox" || (!demo && can(role, "ticket:read"))),
      ),
    );
    return sections
      .map((section) => ({
        id: section.id,
        items: section.items.filter((id) => allowed.has(id)),
      }))
      .filter((section) => section.items.length > 0);
  };

  for (const isPrivateDemo of [false, true]) {
    for (const role of tenantRoles) {
      const visible = visibleFor(role, isPrivateDemo);
      assert.ok(
        visible.every((section) => section.items.length > 0),
        `${role} (${isPrivateDemo ? "D1" : "CONTROL_PLANE"}) never renders an empty section`,
      );
      if (role === "agent") {
        assert.deepEqual(
          visible.map((section) => section.id),
          ["operate", "channels"],
          "agent omits the Workspace section when it has no visible items",
        );
      } else if (!isPrivateDemo) {
        assert.deepEqual(
          visible.map((section) => section.id),
          ["operate", "channels", "workspace"],
          `${role} renders all three sidebar sections`,
        );
      }
    }
  }
});

test("sidebar group CSS uses design tokens, logical properties, zero Arabic letter-spacing, and responsive targets (#1313)", async () => {
  const globals = await read("app/globals.css");

  const headingPattern = /(?:^|\n)\.sidebar-group-heading\s*\{([^}]*)\}/u;
  const headingRule = globals.match(headingPattern)?.[1];
  assert.ok(headingRule, "app/globals.css defines .sidebar-group-heading");
  assert.match(headingRule, /font-size:\s*var\(--wx-font-size-1\)/u);
  assert.match(headingRule, /color:\s*var\(--wx-color-text-subtle\)/u);
  assert.match(headingRule, /padding-inline:\s*var\(--wx-space-2\)/u);
  assert.match(headingRule, /margin-block:\s*0/u);
  assert.doesNotMatch(
    headingRule,
    /(?:padding|margin)-(?:left|right|top|bottom)/u,
    ".sidebar-group-heading uses logical spacing properties only",
  );
  assert.doesNotMatch(
    headingRule,
    /letter-spacing|gradient|#[\da-f]{3,8}|(?:rgb|hsl)a?\(/iu,
    ".sidebar-group-heading adds no tracking, gradients, or raw colors",
  );

  assert.match(
    globals,
    /\[lang="ar"\] \.sidebar-group-heading\s*\{\s*letter-spacing:\s*0;\s*\}/u,
    "Arabic sidebar headings enforce zero letter-spacing",
  );
  assert.match(
    globals,
    /\.sidebar-group\s*\{\s*display:\s*flex;\s*flex-direction:\s*column;\s*gap:\s*var\(--wx-space-1\);\s*\}/u,
  );
  assert.match(
    globals,
    /\.sidebar-group \+ \.sidebar-group\s*\{\s*margin-block-start:\s*var\(--wx-space-2\);\s*\}/u,
  );
  assert.match(
    globals,
    /\.sidebar-group-items\s*\{\s*display:\s*flex;\s*flex-direction:\s*column;\s*gap:\s*1px;\s*\}/u,
  );
  assert.match(
    globals,
    /\.sidebar nav :is\(button,a\)\s*\{[^}]*height:\s*32px;[^}]*padding:\s*0 var\(--wx-space-2\);/u,
    "desktop sidebar nav links keep compact 32 px height with spacing tokens",
  );
  assert.match(
    globals,
    /@media\(any-pointer:coarse\)\{[^\n]*\.sidebar nav :is\(button,a\)\{min-block-size:44px\}/u,
    "coarse-pointer sidebar nav links preserve the 44 px touch floor",
  );
  assert.match(
    globals,
    /@media \(min-width:761px\) and \(max-width:1000px\)\{[^\n]*\.sidebar-group-heading[^\n]*display:none[^\n]*\.sidebar-group\+\.sidebar-group\{margin-block-start:var\(--wx-space-1\);padding-block-start:var\(--wx-space-1\);border-block-start:1px solid var\(--border\)\}/u,
    "collapsed tablet rail hides group headings visually behind 1 px dividers",
  );
  assert.match(
    globals,
    /@media\(max-width:760px\)\{[^\n]*\.sidebar nav\{grid-column:1\/-1;grid-row:3;display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:var\(--wx-space-3\);[^\n]*\.sidebar-group\{grid-column:1\/-1\}\.sidebar-group\+\.sidebar-group\{margin-block-start:0\}\.sidebar-group-items\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:var\(--wx-space-1\)\}\.sidebar nav :is\(button,a\)\{width:100%;min-height:44px\}/u,
    "mobile drawer stacks sections vertically with a 2-column item grid and 44 px targets",
  );
  assert.match(
    globals,
    /@media \(forced-colors: active\)[\s\S]*\.sidebar nav :is\(button, a\):is\(\.active, \[aria-current="page"\]\)/u,
    "forced-colors active nav styles remain intact",
  );
});
