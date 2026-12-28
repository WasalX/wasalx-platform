import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  advanceBotFlow,
  parseBotFlow,
  resolveBotEntryCommand,
} from "../packages/core/dist/bot-flow.js";
import { isWithinBusinessHours } from "../packages/core/dist/business-hours.js";
import {
  compileClientRouting,
  materializeClientRoutingSourceSnapshot,
  parseClientRouting,
  resolveClientRoute,
} from "../packages/core/dist/client-routing.js";
import { MediaService } from "../packages/core/dist/media.js";
import { notificationText } from "../packages/core/dist/notifications.js";
import {
  parseTicketEventFlow,
  planTicketEvent,
  validateTicketEventCapabilities,
} from "../packages/core/dist/ticket-event-flow.js";

function buildLimitBotFlow() {
  const nodes = [];
  for (let i = 0; i < 99; i += 1) {
    const options = [];
    for (let j = 0; j < 10; j += 1) {
      options.push({
        id: `opt_${i}_${j}`,
        label: `Choice ${i}-${j}`,
        next: i < 98 ? `node_${i + 1}` : "done",
      });
    }
    nodes.push({
      id: `node_${i}`,
      type: "choice",
      prompt: `Menu ${i}`,
      options,
    });
  }
  nodes.push({ id: "done", type: "end" });
  const entryCommands = [];
  for (let i = 0; i < 100; i += 1) {
    const aliases = [];
    for (let j = 0; j < 10; j += 1) {
      aliases.push(`cmd_${i}_alias_${j}`);
    }
    entryCommands.push({
      id: `cmd_${i}`,
      aliases,
      target: i < 99 ? `node_${i}` : "done",
      enabled: i % 2 === 0,
    });
  }
  return {
    schemaVersion: 1,
    name: "Limit-sized flow",
    start: "node_0",
    maxSteps: 100,
    entryCommands,
    nodes,
  };
}

test("bot-flow: limit-sized parse uses linear normalization count (<= 5,000) and skips redundant re-parse in advanceBotFlow", () => {
  const raw = buildLimitBotFlow();
  const originalNormalize = String.prototype.normalize;
  let normalizeCalls = 0;
  let parsed;
  String.prototype.normalize = function (form) {
    normalizeCalls += 1;
    return originalNormalize.call(this, form);
  };
  try {
    parsed = parseBotFlow(raw);
  } finally {
    String.prototype.normalize = originalNormalize;
  }
  assert.ok(normalizeCalls > 0, "expected normalize to be called");
  assert.ok(
    normalizeCalls <= 5_000,
    `expected <= 5,000 String.prototype.normalize calls, got ${normalizeCalls}`,
  );

  // Already-parsed flow skips full re-parse in advanceBotFlow.
  let advanceNormalizeCalls = 0;
  String.prototype.normalize = function (form) {
    advanceNormalizeCalls += 1;
    return originalNormalize.call(this, form);
  };
  try {
    const step = advanceBotFlow(parsed, "node_0", { type: "text", text: "1" });
    assert.equal(step.currentNodeId, "node_1");
    assert.equal(step.state, "WAITING");
  } finally {
    String.prototype.normalize = originalNormalize;
  }
  assert.ok(
    advanceNormalizeCalls <= 50,
    `expected already-parsed advanceBotFlow to skip re-parse (<= 50 normalize calls), got ${advanceNormalizeCalls}`,
  );

  // Untrusted/raw objects still undergo full validation in advanceBotFlow.
  assert.throws(
    () => advanceBotFlow({ ...parsed, start: "missing_node" }, "node_0"),
    /start node does not exist/u,
  );

  // Cached entry command resolution matches enabled commands and ignores disabled ones.
  assert.deepEqual(
    resolveBotEntryCommand(parsed, undefined, {
      type: "text",
      text: "CMD_0_ALIAS_3",
    }),
    { id: "cmd_0", target: "node_0" },
  );
  assert.equal(
    resolveBotEntryCommand(parsed, undefined, {
      type: "text",
      text: "cmd_1_alias_0",
    }),
    null,
  );
});

test("bot-flow: entry-command conflict checks preserve exact parity for shared labels, full-width Unicode, and Arabic", () => {
  const base = {
    schemaVersion: 1,
    name: "Conflict parity",
    start: "menu_a",
    maxSteps: 10,
    nodes: [
      {
        id: "menu_a",
        type: "choice",
        prompt: "Menu A",
        options: [
          { id: "same_opt", label: "Shared Same", next: "target_one" },
          { id: "diff_opt", label: "Shared Diff", next: "target_one" },
          { id: "ar_opt", label: "منطقة شمالية", next: "target_one" },
          { id: "to_b", label: "Next", next: "menu_b" },
        ],
      },
      {
        id: "menu_b",
        type: "choice",
        prompt: "Menu B",
        options: [
          { id: "same_opt_b", label: "ＳＨＡＲＥＤ same", next: "target_one" },
          { id: "diff_opt_b", label: "Shared Diff", next: "target_two" },
          { id: "ar_opt_b", label: "منطقة شمالية", next: "target_one" },
        ],
      },
      { id: "target_one", type: "send_text", text: "One", next: "done" },
      { id: "target_two", type: "send_text", text: "Two", next: "done" },
      { id: "done", type: "end" },
    ],
  };

  // Shared label pointing to the SAME target across menus is allowed for that target (including full-width & Arabic).
  assert.doesNotThrow(() =>
    parseBotFlow({
      ...base,
      entryCommands: [
        {
          id: "go_one",
          aliases: ["shared SAME", "منطقة شمالية", "same_opt"],
          target: "target_one",
          enabled: true,
        },
      ],
    }),
  );

  // Shared label pointing to the SAME target still conflicts if command targets a DIFFERENT node.
  for (const alias of [
    "shared same",
    "ＳＨＡＲＥＤ same",
    "منطقة شمالية",
    "same_opt",
  ]) {
    assert.throws(
      () =>
        parseBotFlow({
          ...base,
          entryCommands: [
            {
              id: "wrong_target",
              aliases: [alias],
              target: "target_two",
              enabled: true,
            },
          ],
        }),
      /Bot entry command alias conflicts with a menu choice/u,
      `alias ${alias} should conflict when pointing to target_two`,
    );
  }

  // Shared label with DIFFERENT targets across menus conflicts regardless of which target the command chooses.
  for (const target of ["target_one", "target_two"]) {
    assert.throws(
      () =>
        parseBotFlow({
          ...base,
          entryCommands: [
            {
              id: "ambiguous_cmd",
              aliases: ["ＳＨＡＲＥＤ diff"],
              target,
              enabled: true,
            },
          ],
        }),
      /Bot entry command alias conflicts with a menu choice/u,
      `shared label with disagreeing targets must conflict for ${target}`,
    );
  }
});

test("client-routing: preserves exact multi-connection CONFLICT parity across identifier, email, and domain matchers", () => {
  const conn1 = "10000000-0000-4000-8000-000000000001";
  const conn2 = "10000000-0000-4000-8000-000000000002";
  const routing = parseClientRouting({
    schemaVersion: 1,
    name: "Multi-connection conflicts",
    supportGroupIds: ["2"],
    fallback: { zammadGroupId: "2" },
    sources: [
      {
        id: "manual",
        name: "Manual",
        kind: "MANUAL",
        syncMode: "MANUAL",
        fieldMapping: {},
      },
    ],
    clients: [
      {
        id: "beta",
        name: "Beta",
        routeSourceId: "manual",
        zammadGroupId: "7",
        matchers: [
          {
            kind: "WHATSAPP_GROUP",
            sourceId: "manual",
            connectionId: conn1,
            value: "group-1@g.us",
          },
          {
            kind: "CLIENT_IDENTIFIER",
            sourceId: "manual",
            namespace: "crm",
            value: "SHARED-ID",
            connectionId: conn1,
          },
          {
            kind: "EMAIL",
            sourceId: "manual",
            value: "shared@conflict.example",
            connectionId: conn1,
          },
          {
            kind: "DOMAIN",
            sourceId: "manual",
            value: "conflict.example",
            connectionId: conn1,
          },
          // Same client with two connectionIds on the same email must NOT self-conflict.
          {
            kind: "EMAIL",
            sourceId: "manual",
            value: "solo@beta.example",
            connectionId: conn1,
          },
          {
            kind: "EMAIL",
            sourceId: "manual",
            value: "solo@beta.example",
            connectionId: conn2,
          },
        ],
      },
      {
        id: "alpha",
        name: "Alpha",
        routeSourceId: "manual",
        zammadGroupId: "8",
        matchers: [
          {
            kind: "CLIENT_IDENTIFIER",
            sourceId: "manual",
            namespace: "crm",
            value: "SHARED-ID",
            connectionId: conn2,
          },
          {
            kind: "EMAIL",
            sourceId: "manual",
            value: "shared@conflict.example",
            connectionId: conn2,
          },
          { kind: "DOMAIN", sourceId: "manual", value: "conflict.example" },
        ],
      },
    ],
  });

  // Trap 1: multi-connection conflict is never hidden by index buckets.
  assert.deepEqual(
    resolveClientRoute(routing, {
      identifierNamespace: "CRM",
      identifier: "SHARED-ID",
    }),
    {
      status: "CONFLICT",
      client: null,
      matchedBy: "CLIENT_IDENTIFIER",
      competingClientIds: ["alpha", "beta"],
    },
  );
  assert.deepEqual(
    resolveClientRoute(routing, { email: "SHARED@conflict.example" }),
    {
      status: "CONFLICT",
      client: null,
      matchedBy: "EMAIL",
      competingClientIds: ["alpha", "beta"],
    },
  );
  assert.deepEqual(
    resolveClientRoute(routing, { email: "other@conflict.example" }),
    {
      status: "CONFLICT",
      client: null,
      matchedBy: "DOMAIN",
      competingClientIds: ["alpha", "beta"],
    },
  );

  // Same client matching twice via two connections is MATCHED, not CONFLICT.
  const solo = resolveClientRoute(routing, { email: "solo@beta.example" });
  assert.equal(solo.status, "MATCHED");
  assert.equal(solo.client?.id, "beta");
  assert.equal(solo.matchedBy, "EMAIL");

  // Higher-rank single match wins over lower-rank conflict.
  const higher = resolveClientRoute(routing, {
    connectionId: conn1.toUpperCase(),
    whatsappGroupId: "group-1@g.us",
    identifierNamespace: "crm",
    identifier: "SHARED-ID",
    email: "shared@conflict.example",
  });
  assert.equal(higher.status, "MATCHED");
  assert.equal(higher.client?.id, "beta");
  assert.equal(higher.matchedBy, "WHATSAPP_GROUP");

  // Fallback when nothing matches.
  assert.deepEqual(
    resolveClientRoute(routing, { email: "nobody@other.example" }),
    {
      status: "FALLBACK",
      client: null,
      matchedBy: "FALLBACK",
      competingClientIds: [],
    },
  );
});

test("client-routing: preserves exact invalid sender email throw trap and rejects unparsed invalid input", () => {
  const baseSources = [
    {
      id: "manual",
      name: "Manual",
      kind: "MANUAL",
      syncMode: "MANUAL",
      fieldMapping: {},
    },
  ];
  const conn = "10000000-0000-4000-8000-000000000001";

  // 1. Definition without EMAIL or DOMAIN matchers: invalid email must NOT throw.
  const idOnly = parseClientRouting({
    schemaVersion: 1,
    name: "ID only",
    supportGroupIds: ["2"],
    fallback: { zammadGroupId: "2" },
    sources: baseSources,
    clients: [
      {
        id: "acme",
        name: "Acme",
        routeSourceId: "manual",
        zammadGroupId: "7",
        matchers: [
          {
            kind: "CLIENT_IDENTIFIER",
            sourceId: "manual",
            namespace: "crm",
            value: "ACME-1",
          },
        ],
      },
    ],
  });
  assert.equal(
    resolveClientRoute(idOnly, {
      identifierNamespace: "crm",
      identifier: "ACME-1",
      email: "not-a-valid-email",
    }).status,
    "MATCHED",
  );
  assert.equal(
    resolveClientRoute(idOnly, { email: "not-a-valid-email" }).status,
    "FALLBACK",
  );

  // 2. Definition with ONLY DOMAIN matchers: bad local-part with valid domain matches without throwing; invalid domain throws.
  const domainOnly = parseClientRouting({
    schemaVersion: 1,
    name: "Domain only",
    supportGroupIds: ["2"],
    fallback: { zammadGroupId: "2" },
    sources: baseSources,
    clients: [
      {
        id: "acme",
        name: "Acme",
        routeSourceId: "manual",
        zammadGroupId: "7",
        matchers: [
          { kind: "DOMAIN", sourceId: "manual", value: "acme.example" },
        ],
      },
    ],
  });
  assert.equal(
    resolveClientRoute(domainOnly, { email: "bad local@acme.example" })
      .matchedBy,
    "DOMAIN",
  );
  assert.throws(
    () => resolveClientRoute(domainOnly, { email: "not-a-domain" }),
    /Routing domain is invalid/u,
  );

  // 3. Definition with EMAIL matcher reached even when WHATSAPP_GROUP matches: throws exact email error.
  const emailFirst = parseClientRouting({
    schemaVersion: 1,
    name: "Email first",
    supportGroupIds: ["2"],
    fallback: { zammadGroupId: "2" },
    sources: baseSources,
    clients: [
      {
        id: "acme",
        name: "Acme",
        routeSourceId: "manual",
        zammadGroupId: "7",
        matchers: [
          {
            kind: "WHATSAPP_GROUP",
            sourceId: "manual",
            connectionId: conn,
            value: "g1@g.us",
          },
          { kind: "EMAIL", sourceId: "manual", value: "a@acme.example" },
          { kind: "DOMAIN", sourceId: "manual", value: "acme.example" },
        ],
      },
    ],
  });
  assert.throws(
    () =>
      resolveClientRoute(emailFirst, {
        connectionId: conn,
        whatsappGroupId: "g1@g.us",
        email: "not-an-email",
      }),
    /Routing email is invalid/u,
  );

  // 4. Definition with DOMAIN matcher before EMAIL matcher: invalid-domain throws domain error; bad-local throws email error.
  const domainFirst = parseClientRouting({
    schemaVersion: 1,
    name: "Domain first",
    supportGroupIds: ["2"],
    fallback: { zammadGroupId: "2" },
    sources: baseSources,
    clients: [
      {
        id: "acme",
        name: "Acme",
        routeSourceId: "manual",
        zammadGroupId: "7",
        matchers: [
          { kind: "DOMAIN", sourceId: "manual", value: "acme.example" },
          { kind: "EMAIL", sourceId: "manual", value: "a@acme.example" },
        ],
      },
    ],
  });
  assert.throws(
    () => resolveClientRoute(domainFirst, { email: "not-an-email" }),
    /Routing domain is invalid/u,
  );
  assert.throws(
    () => resolveClientRoute(domainFirst, { email: "bad local@acme.example" }),
    /Routing email is invalid/u,
  );

  // 5. Untrusted/raw definition still gets fully parsed and rejected if invalid.
  assert.throws(
    () =>
      resolveClientRoute(
        {
          ...emailFirst,
          clients: [{ ...emailFirst.clients[0], id: "Invalid Client ID" }],
        },
        { email: "a@acme.example" },
      ),
    /Client id is invalid/u,
  );
});

test("client-routing: O(1) indexed resolve on 10,000 clients normalizes sender once and canonicalizes sync rows deterministically", () => {
  const source = {
    id: "notion",
    name: "Notion",
    kind: "NOTION",
    syncMode: "HYBRID",
    secretReference: "secret://tenants/demo/notion",
    endpointUrl:
      "https://api.notion.com/v1/data_sources/d9824bdc-8445-4327-be8b-5b47500af6ce/query",
    scheduleMinutes: 15,
    fieldMapping: {},
  };
  const clients = [];
  for (let i = 0; i < 10_000; i += 1) {
    clients.push({
      id: `client_${String(i).padStart(5, "0")}`,
      name: `Client ${i}`,
      routeSourceId: "notion",
      zammadGroupId: "7",
      matchers: [
        {
          kind: "EMAIL",
          sourceId: "notion",
          value: `user${i}@client${i}.example`,
        },
        { kind: "DOMAIN", sourceId: "notion", value: `client${i}.example` },
      ],
    });
  }
  const parsed = parseClientRouting({
    schemaVersion: 1,
    name: "10k clients",
    supportGroupIds: ["2"],
    fallback: { zammadGroupId: "2" },
    sources: [source],
    clients,
  });
  const compiled = compileClientRouting(parsed);
  assert.equal(compiled.byEmail.size, 10_000);
  assert.equal(compiled.byDomain.size, 10_000);

  const originalLower = String.prototype.toLocaleLowerCase;
  let lowerCalls = 0;
  String.prototype.toLocaleLowerCase = function (locale) {
    lowerCalls += 1;
    return originalLower.call(this, locale);
  };
  try {
    for (let i = 9_980; i < 10_000; i += 1) {
      const matched = resolveClientRoute(parsed, {
        email: `USER${i}@CLIENT${i}.EXAMPLE`,
      });
      assert.equal(matched.status, "MATCHED");
      assert.equal(matched.matchedBy, "EMAIL");
      assert.equal(matched.client?.id, `client_${String(i).padStart(5, "0")}`);
    }
  } finally {
    String.prototype.toLocaleLowerCase = originalLower;
  }
  assert.ok(
    lowerCalls <= 200,
    `expected O(1) indexed lookup (<= 200 toLocaleLowerCase calls for 20 lookups across 10k clients), got ${lowerCalls}`,
  );

  // Sync canonicalization parity across reversed inputs and multi-row client groups.
  const rows = [];
  for (let i = 0; i < 50; i += 1) {
    rows.push(
      {
        client_id: `client_${String(i).padStart(3, "0")}`,
        client_name: `Client ${i}`,
        zammad_group_id: "7",
        matcher_kind: "EMAIL",
        matcher_value: `user${i}@client${i}.example`,
      },
      {
        client_id: `client_${String(i).padStart(3, "0")}`,
        client_name: `Client ${i}`,
        zammad_group_id: "7",
        matcher_kind: "DOMAIN",
        matcher_value: `client${i}.example`,
      },
    );
  }
  const forward = materializeClientRoutingSourceSnapshot(
    source,
    { sourceId: "notion", revision: 0, rows: [] },
    { mode: "FULL", complete: true, expectedRevision: 0, rows },
  );
  const reversed = materializeClientRoutingSourceSnapshot(
    source,
    { sourceId: "notion", revision: 0, rows: [] },
    {
      mode: "FULL",
      complete: true,
      expectedRevision: 0,
      rows: [...rows].reverse(),
    },
  );
  assert.deepEqual(forward, reversed);
});

test("business-hours: caches Intl.DateTimeFormat per timeZone with exact parity", () => {
  const OriginalDateTimeFormat = Intl.DateTimeFormat;
  let constructed = 0;
  function CountingDateTimeFormat(...args) {
    constructed += 1;
    return new OriginalDateTimeFormat(...args);
  }
  CountingDateTimeFormat.supportedLocalesOf =
    OriginalDateTimeFormat.supportedLocalesOf;
  Intl.DateTimeFormat = CountingDateTimeFormat;
  try {
    const nyCalendar = {
      timeZone: "America/New_York",
      workingHours: { mon: [["09:00", "17:00"]] },
      holidays: new Set(["2026-03-16"]),
    };
    const riyadhCalendar = {
      timeZone: "Asia/Riyadh",
      workingHours: { sun: [["08:00", "16:00"]] },
      holidays: new Set(),
    };
    for (let i = 0; i < 50; i += 1) {
      assert.equal(
        isWithinBusinessHours(nyCalendar, new Date("2026-03-09T14:00:00Z")),
        true,
      );
      assert.equal(
        isWithinBusinessHours(nyCalendar, new Date("2026-03-16T14:00:00Z")),
        false,
      );
      assert.equal(
        isWithinBusinessHours(riyadhCalendar, new Date("2026-03-08T06:00:00Z")),
        true,
      );
      assert.equal(
        isWithinBusinessHours(riyadhCalendar, new Date("2026-03-08T14:00:00Z")),
        false,
      );
    }
    assert.ok(
      constructed <= 2,
      `expected <= 2 Intl.DateTimeFormat constructions across 200 calls, got ${constructed}`,
    );
    assert.throws(
      () =>
        isWithinBusinessHours(
          {
            timeZone: "Invalid/Zone_Name",
            workingHours: {},
            holidays: new Set(),
          },
          new Date("2026-03-09T14:00:00Z"),
        ),
      RangeError,
    );
  } finally {
    Intl.DateTimeFormat = OriginalDateTimeFormat;
  }
});

test("notifications: caches Intl date and number formatters across repeated EN/AR calls", () => {
  // Warm both locales once before counting steady-state allocations.
  assert.equal(
    notificationText("workspace.closing", "en", { date: "2027-01-08" }, 1)
      .title,
    "This workspace closes on January 8, 2027",
  );
  assert.equal(
    notificationText("workspace.closing", "ar", { date: "2027-01-08" }, 1)
      .title,
    "تُغلق مساحة العمل هذه في ٨ يناير ٢٠٢٧",
  );
  assert.equal(
    notificationText("message.not_sent", "en", {}, 42).title,
    "Messages not sent: 42",
  );
  assert.equal(
    notificationText("message.not_sent", "ar", {}, 12).title,
    "رسائل لم تُرسل: ١٢",
  );

  const OriginalDateTimeFormat = Intl.DateTimeFormat;
  const OriginalNumberFormat = Intl.NumberFormat;
  let dateConstructions = 0;
  let numberConstructions = 0;
  function CountingDateTimeFormat(...args) {
    dateConstructions += 1;
    return new OriginalDateTimeFormat(...args);
  }
  function CountingNumberFormat(...args) {
    numberConstructions += 1;
    return new OriginalNumberFormat(...args);
  }
  CountingDateTimeFormat.supportedLocalesOf =
    OriginalDateTimeFormat.supportedLocalesOf;
  CountingNumberFormat.supportedLocalesOf =
    OriginalNumberFormat.supportedLocalesOf;
  Intl.DateTimeFormat = CountingDateTimeFormat;
  Intl.NumberFormat = CountingNumberFormat;
  try {
    for (let i = 0; i < 50; i += 1) {
      assert.equal(
        notificationText("workspace.closing", "en", { date: "2027-01-08" }, 1)
          .title,
        "This workspace closes on January 8, 2027",
      );
      assert.equal(
        notificationText("workspace.closing", "ar", { date: "2027-01-08" }, 1)
          .title,
        "تُغلق مساحة العمل هذه في ٨ يناير ٢٠٢٧",
      );
      assert.equal(
        notificationText("message.not_sent", "en", {}, 42).title,
        "Messages not sent: 42",
      );
      assert.equal(
        notificationText("message.not_sent", "ar", {}, 12).title,
        "رسائل لم تُرسل: ١٢",
      );
    }
  } finally {
    Intl.DateTimeFormat = OriginalDateTimeFormat;
    Intl.NumberFormat = OriginalNumberFormat;
  }
  assert.equal(dateConstructions, 0);
  assert.equal(numberConstructions, 0);
});

test("ticket-event-flow: reuses module-level Intl.Segmenter and skips redundant re-parse in planning", () => {
  const OriginalSegmenter = Intl.Segmenter;
  let segmenterConstructions = 0;
  function CountingSegmenter(...args) {
    segmenterConstructions += 1;
    return new OriginalSegmenter(...args);
  }
  CountingSegmenter.supportedLocalesOf = OriginalSegmenter.supportedLocalesOf;
  Intl.Segmenter = CountingSegmenter;
  try {
    const raw = {
      schemaVersion: 1,
      kind: "TICKET_EVENT",
      name: "Reaction flow",
      event: "reference_received",
      start: "react",
      maxSteps: 8,
      nodes: [
        {
          id: "react",
          type: "reaction",
          emoji: "👨‍👩‍👧‍👦",
          quote: "CURRENT",
          next: "done",
        },
        { id: "done", type: "end" },
      ],
    };
    let parsed;
    for (let i = 0; i < 50; i += 1) {
      parsed = parseTicketEventFlow(raw);
    }
    assert.throws(
      () =>
        parseTicketEventFlow({
          ...raw,
          nodes: [
            {
              id: "react",
              type: "reaction",
              emoji: "✅🔥",
              quote: "CURRENT",
              next: "done",
            },
            { id: "done", type: "end" },
          ],
        }),
      /Invalid reaction/u,
    );
    assert.equal(
      segmenterConstructions,
      0,
      "expected parseTicketEventFlow to reuse module-level Intl.Segmenter",
    );

    const plan = planTicketEvent(parsed, {
      provider: "WAHA",
      reactions: true,
      variables: {
        "event.kind": "reference_received",
        "provider.kind": "WAHA",
      },
      quotes: { current: { messageId: "m-1", authorized: true } },
    });
    assert.deepEqual(plan.effects, [
      {
        nodeId: "react",
        type: "reaction",
        emoji: "👨‍👩‍👧‍👦",
        replyToMessageId: "m-1",
      },
    ]);
    assert.throws(
      () => validateTicketEventCapabilities(parsed, "META", true),
      /Reaction capability is unavailable/u,
    );
    // Untrusted raw flow still fails closed in planTicketEvent.
    assert.throws(
      () =>
        planTicketEvent(
          { ...parsed, maxSteps: 999 },
          {
            provider: "WAHA",
            reactions: true,
            variables: {
              "event.kind": "reference_received",
              "provider.kind": "WAHA",
            },
            quotes: { current: { messageId: "m-1", authorized: true } },
          },
        ),
      /step bound/u,
    );
  } finally {
    Intl.Segmenter = OriginalSegmenter;
  }
});

test("media: zero-copy SHA-256 matches WebCrypto digest for full arrays and non-zero byteOffset subarrays without copying", async () => {
  const backing = new Uint8Array(4096);
  backing.fill(0xaa);
  const header = new TextEncoder().encode("%PDF-1.7\n");
  backing.set(header, 64);
  for (let i = 0; i < 1024; i += 1) {
    backing[64 + header.length + i] = (i * 31) & 0xff;
  }
  const slice = backing.subarray(64, 64 + header.length + 1024);

  const webCryptoHash = await crypto.subtle.digest(
    "SHA-256",
    Uint8Array.from(slice).buffer,
  );
  const expectedWebCryptoHex = Array.from(new Uint8Array(webCryptoHash), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const expectedNodeHex = createHash("sha256").update(slice).digest("hex");
  assert.equal(expectedNodeHex, expectedWebCryptoHex);

  const service = new MediaService(
    { scan: async () => ({ state: "CLEAN", engine: "mock" }) },
    {
      put: async () => {},
      signedUrl: async () => "https://media.invalid/signed",
    },
    {
      findByHash: async () => null,
      reserve: async (record) => ({ ...record, scanState: "STAGING" }),
      promote: async (record) => record,
    },
  );

  const originalUint8ArrayFrom = Uint8Array.from;
  let copiedBytes = 0;
  Uint8Array.from = function (...args) {
    const out = originalUint8ArrayFrom.apply(this, args);
    copiedBytes += out.byteLength;
    return out;
  };
  let ingested;
  try {
    ingested = await service.ingest({
      tenantId: "tenant-a",
      bytes: slice,
      declaredMime: "application/pdf",
      filename: "slice.pdf",
      retentionDays: 30,
      issueSignedUrl: false,
    });
  } finally {
    Uint8Array.from = originalUint8ArrayFrom;
  }
  assert.equal(ingested.record.sha256, expectedWebCryptoHex);
  assert.equal(
    copiedBytes,
    0,
    `expected zero-copy SHA-256 without Uint8Array.from copy, copied ${copiedBytes} bytes`,
  );
});
