import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { canAccessTenantView } from "../app/quick-jump-access.ts";
import {
  actionItems,
  botItems,
  eventItems,
  groupsUsingRule,
  LIBRARY_KINDS,
  readLibraryPages,
  routingItems,
  ruleItems,
} from "../lib/automation-library.ts";
import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";
import {
  activeSetOf,
  inOrder,
  ruleExample,
  rulePattern,
  ruleSnapshot,
  withRule,
} from "../lib/rule-editing.ts";

const flow = (id, version, state, extra = {}) => ({
  family_id: "care",
  name: "Customer care",
  flow_version_id: id,
  version,
  state,
  assignment_count: 0,
  ...extra,
});
const rule = {
  id: "r1",
  name: "Order number",
  matcherType: "exact_length",
  pattern: "x",
  prefix: null,
  digitLength: 10,
  priority: 1,
  enabled: true,
};

test("a bot is one row: on only when a number uses it, with its waiting draft marked", () => {
  const [bot, ...rest] = botItems([
    flow("v3", 3, "DRAFT"),
    flow("v2", 2, "ACTIVE", { assignment_count: "2" }),
    flow("v1", 1, "RETIRED", { assignment_count: "1" }),
    flow("e1", 1, "ACTIVE", { family_id: "event", kind: "TICKET_EVENT" }),
  ]);
  assert.equal(rest.length, 0, "message events are not bots");
  assert.deepEqual(
    [bot.name, bot.state, bot.draft, bot.used, bot.target],
    [
      "Customer care",
      "on",
      true,
      { of: "numbers", count: 3 },
      { view: "automation", id: "care" },
    ],
  );
  assert.equal(botItems([flow("v1", 1, "ACTIVE")])[0].state, "off");
  assert.equal(botItems([flow("v1", 1, "DRAFT")])[0].state, "draft");
  assert.equal(botItems([flow("v1", 1, "RETIRED")])[0].state, "off");
  assert.equal(
    botItems([flow("v2", 2, "ACTIVE"), flow("v1", 1, "DRAFT")])[0].draft,
    false,
    "an older draft is not a waiting change",
  );
});

test("a message shows what the group settings run, and claims nothing when they are unknown", () => {
  const rows = [
    flow("e1", 1, "ACTIVE", { kind: "TICKET_EVENT", event: "ticket_closed" }),
  ];
  const bind = (group, mode = "CUSTOM", version = "e1") => ({
    whatsapp_group_id: group,
    mode,
    flow_version_id: version,
  });
  const read = (bindings) => {
    const [{ state, used }] = eventItems(rows, bindings);
    return { state, used };
  };
  assert.deepEqual(read(null), { state: null, used: null });
  assert.deepEqual(read([]), {
    state: "off",
    used: { of: "groups", count: 0 },
  });
  assert.deepEqual(read([bind("g1"), bind("g2"), bind("g3", "OFF")]), {
    state: "on",
    used: { of: "groups", count: 2 },
  });
  assert.deepEqual(read([bind(null), bind("g1")]), {
    state: "on",
    used: { of: "allGroups" },
  });
  assert.equal(read([bind(null, "CUSTOM", "other")]).state, "off");
  const [item] = eventItems(rows, []);
  assert.deepEqual(item.target, {
    view: "automation",
    tab: "ticket-events",
    id: "e1",
  });
  assert.equal(
    eventItems([{ ...rows[0], event: "later_kind" }], [])[0].sentence.key,
    "library.when.event",
  );
});

test("case rules, customer teams and actions open their own editor", () => {
  const [item] = ruleItems(
    [{ ...rule, ruleSetName: "Orders" }],
    [{ rule_name: "Orders" }, { rule_name: "Order number" }],
  );
  assert.deepEqual(item.used, { of: "groups", count: 1 });
  assert.deepEqual(item.target, { view: "rules", tab: "r1" });
  assert.equal(ruleItems([{ ...rule, enabled: false }])[0].state, "off");
  assert.equal(ruleItems([rule])[0].used, null);
  assert.equal(groupsUsingRule(rule, [{ rule_name: rule.name }]).length, 1);
  assert.deepEqual(routingItems([], null), []);
  const [teams, ...others] = routingItems(
    [
      { id: "c2", version: 2, state: "DRAFT" },
      { id: "c1", version: 1, state: "ACTIVE" },
    ],
    42,
  );
  assert.equal(others.length, 0);
  assert.deepEqual(
    [teams.state, teams.draft, teams.used, teams.target],
    ["on", true, { of: "clients", count: 42 }, { view: "routing", id: "c1" }],
  );
  const [read, send] = actionItems([
    {
      id: "a",
      action_key: "look",
      name: "L",
      state: "ACTIVE",
      http_method: "GET",
    },
    {
      id: "b",
      action_key: "send",
      name: "S",
      state: "PAUSED",
      http_method: "POST",
    },
  ]);
  assert.deepEqual(
    [
      read.state,
      read.sentence.key,
      read.target.view,
      send.state,
      send.sentence.key,
    ],
    [
      "on",
      "library.when.action.read",
      "plugins",
      "off",
      "library.when.action.send",
    ],
  );
});

test("every kind, sentence and count has plain words in both languages", () => {
  const items = [
    ...botItems([flow("v", 1, "ACTIVE")]),
    ...[
      "reference_received",
      "before_agent_reply",
      "ticket_closed",
      "quoted_command",
      "other",
    ].flatMap((event) =>
      eventItems([flow("e", 1, "ACTIVE", { kind: "TICKET_EVENT", event })], []),
    ),
    ...[
      "exact_length",
      "prefix_length",
      "starts_with",
      "contains",
      "advanced",
    ].flatMap((matcherType) => ruleItems([{ ...rule, matcherType }])),
    ...ruleItems([{ ...rule, groupCommand: {} }]),
    ...routingItems([{ id: "c", version: 1, state: "ACTIVE" }], 1),
    ...actionItems([{ http_method: "GET" }, {}]),
  ];
  assert.equal(new Set(items.map((item) => item.sentence.key)).size, 15);
  for (const dictionary of [englishMessages, arabicMessages]) {
    for (const item of items) {
      const text = dictionary[item.sentence.key];
      assert.ok(text, item.sentence.key);
      for (const name of Object.keys(item.sentence.values ?? {}))
        assert.ok(text.includes(`{${name}}`), `${item.sentence.key} ${name}`);
      assert.equal(
        text.includes("{digits}"),
        item.sentence.digits !== undefined,
      );
    }
    for (const kind of LIBRARY_KINDS)
      for (const group of ["kind", "create"])
        assert.ok(dictionary[`library.${group}.${kind}`]);
    for (const [key, text] of Object.entries(dictionary))
      if (key.startsWith("library.") || key.startsWith("tenant.rules."))
        assert.doesNotMatch(text, /shipment|shipping|logistic|شحن/iu, key);
  }
});

test("pages are read to the end and a repeated cursor or a refusal fails the source", async () => {
  const urls = [];
  const pages = [
    { items: [{ id: 1 }], next_cursor: "a b" },
    { items: [{ id: 2 }], next_cursor: null },
  ];
  const rows = await readLibraryPages("/x", undefined, async (url) => {
    urls.push(url);
    return Response.json(pages[urls.length - 1]);
  });
  assert.deepEqual(rows, [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(urls, ["/x?limit=100", "/x?limit=100&cursor=a%20b"]);
  await assert.rejects(
    readLibraryPages("/x", undefined, async () =>
      Response.json({ items: [], next_cursor: "same" }),
    ),
    /Repeated/u,
  );
  await assert.rejects(
    readLibraryPages(
      "/x",
      undefined,
      async () => new Response("", { status: 403 }),
    ),
    /403/u,
  );
});

test("the library follows the bot permission and offers creation only to configurers", async () => {
  for (const role of [
    "tenant_owner",
    "tenant_admin",
    "supervisor",
    "auditor",
    "agent",
    "nobody",
    null,
  ])
    assert.equal(
      canAccessTenantView("library", role, false),
      canAccessTenantView("automation", role, false),
      String(role),
    );
  assert.equal(canAccessTenantView("library", "nobody", false), false);
  const [library, rules, editor] = await Promise.all(
    ["AutomationLibrary", "Rules", "RuleEditor"].map((name) =>
      readFile(new URL(`../app/${name}.tsx`, import.meta.url), "utf8"),
    ),
  );
  assert.match(library, /\{canWrite \? \(\s*<PageActions>\s*<NewMenu/u);
  assert.match(rules, /\{canCreate \? \(\s*<button\s+id="rule-new"/u);
  assert.match(rules, /canWrite=\{canCreate\}/u);
  assert.match(rules, /tab === "new" && canCreateRef\.current/u);
  assert.match(editor, /\{rule && !canWrite \? \(/u);
});

test("a rule keeps its saved expression, escapes its letters and shows a matching example", () => {
  const form = {
    matcherType: "exact_length",
    pattern: "",
    prefix: "",
    digitLength: 10,
  };
  assert.equal(rulePattern(form), "(?<!\\d)\\d{10}(?!\\d)");
  assert.equal(
    rulePattern({
      ...form,
      matcherType: "prefix_length",
      prefix: "A.B",
      digitLength: 3,
    }),
    "\\bA\\.B\\d{3}\\b",
  );
  assert.equal(
    rulePattern({ ...form, matcherType: "contains", pattern: "VIP-" }),
    "VIP-",
  );
  assert.equal(ruleExample(form), "9876543210");
  assert.equal(
    ruleExample({
      ...form,
      matcherType: "prefix_length",
      prefix: "RQ",
      digitLength: 4,
    }),
    "RQ9876",
  );
  assert.equal(
    ruleExample({ ...form, matcherType: "advanced", pattern: "[A-Z]" }),
    null,
  );
});

const stored = (id, priority) => ({
  id,
  name: id,
  matcherType: "contains",
  pattern: id,
  matcherOptions: {
    teamSenderPolicy: "exclude",
    groupCommand: { actionId: id },
  },
  priority,
  enabled: priority !== 3,
  savedExamples: [{ name: id, message: id, expectedMatches: [id] }],
});

test("the next version changes only the edited rule and never sends stored ids", () => {
  const rules = [stored("a", 1), stored("b", 3)];
  const next = ruleSnapshot({ ...rule, teamSenderPolicy: "include" }, []);
  assert.deepEqual(next.matcherOptions, {
    digitLength: 10,
    teamSenderPolicy: "include",
  });
  const withoutId = ({ id, ...rest }) => (void id, rest);
  assert.deepEqual(withRule(rules, next, "b"), [
    withoutId(rules[0]),
    { ...next, priority: 3 },
  ]);
  assert.deepEqual(withRule(rules, next, null), [
    ...rules.map(withoutId),
    { ...next, priority: 4 },
  ]);
});

test("a new order moves priorities only, and refuses a list that changed meanwhile", () => {
  const rules = [stored("a", 1), stored("b", 3), stored("c", 7)];
  const next = inOrder(rules, ["c", "a", "b"]);
  assert.deepEqual(
    next.map((item) => [item.name, item.priority]),
    [
      ["c", 1],
      ["a", 3],
      ["b", 7],
    ],
  );
  assert.deepEqual(next[0].matcherOptions, rules[2].matcherOptions);
  assert.deepEqual(next[0].savedExamples, rules[2].savedExamples);
  assert.ok(next.every((item) => !("id" in item)));
  for (const ids of [
    ["a", "b"],
    ["a", "b", "b"],
    ["a", "b", "x"],
  ])
    assert.throws(() => inOrder(rules, ids));
});

test("a rule is edited only from the version in use", () => {
  const sets = [
    { id: "s1", state: "RETIRED", rules: [stored("a", 1)] },
    { id: "s2", state: "ACTIVE", rules: [stored("b", 1)] },
  ];
  assert.equal(activeSetOf(sets, "a"), undefined);
  assert.equal(activeSetOf(sets, "b")?.id, "s2");
});

test("the library opens a bot and a rule by address, and both leave it with the view", async () => {
  const source = await readFile(
    new URL("../app/WasalXApp.tsx", import.meta.url),
    "utf8",
  );
  const file = ts.createSourceFile(
    "WasalXApp.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const named = (name) =>
    file.statements.find((node) =>
      ts.isVariableStatement(node)
        ? node.declarationList.declarations.some(
            (item) => item.name.getText(file) === name,
          )
        : ts.isFunctionDeclaration(node) && node.name?.text === name,
    );
  let opener;
  const visit = (node) => {
    if (
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText(file) === "AutomationLibrary"
    )
      opener = node.attributes.properties.find(
        (item) => item.name?.getText(file) === "open",
      )?.initializer.expression;
    ts.forEachChild(node, visit);
  };
  visit(file);
  const parts = [
    ...["NAVIGATION_TARGET_KEYS", "VIEW_KEYS", "navigationUrl"].map(named),
    opener,
  ];
  assert.ok(parts.every(Boolean), "the shell still wires the library");
  const code = parts.map((node) => node.getText(file));
  const { navigationUrl, openWith } = new Function(
    ts.transpileModule(
      `${code.slice(0, 3).join("\n")}\nconst openWith = (navigate) => (${code[3]});`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText + "return { navigationUrl, openWith };",
  )();
  const library = "https://portal.example.test/app?view=library&q=care";
  // The same call the library's row makes with an item's target.
  const press = ({ target: { view, tab, id } }) => {
    let opened;
    openWith((next, target) => {
      opened = navigationUrl(library, next, target);
    })(view, { ...(tab ? { tab } : {}), ...(id ? { id } : {}) });
    return opened;
  };

  const bot = press(botItems([flow("v1", 1, "ACTIVE")])[0]);
  assert.equal(bot.search, "?view=automation&bot=care");
  const openRule = press(ruleItems([rule])[0]);
  assert.equal(openRule.search, "?view=rules&tab=r1");

  // The shell rebuilds the address when a view opens or reloads; the open record must survive that.
  assert.equal(navigationUrl(bot.href, "automation").search, bot.search);
  assert.equal(navigationUrl(openRule.href, "rules").search, openRule.search);

  assert.equal(
    navigationUrl(
      "https://portal.example.test/app?view=groups&tab=paused",
      "groups",
    ).search,
    "?view=groups&tab=paused",
  );
  // The sample workspace names records like rule_digits; the shell must not drop such an id.
  for (const key of ["bot", "tab"])
    assert.ok(
      source.includes(`/^[\\w-]+$/u.test(target.${key}) ? target.${key}`),
      `${key} accepts every record id`,
    );

  for (const opened of [bot, openRule])
    for (const next of ["library", "groups", "inbox", "settings", "overview"]) {
      const left = navigationUrl(opened.href, next).searchParams;
      assert.equal(left.has("bot"), false, `bot stays out of ${next}`);
      assert.equal(left.has("tab"), false, `tab stays out of ${next}`);
    }
  assert.equal(
    navigationUrl(`${bot.href}&tab=ticket-events`, "rules").search,
    "?view=rules",
  );
  assert.equal(
    navigationUrl(openRule.href, "automation").search,
    "?view=automation",
  );
});
