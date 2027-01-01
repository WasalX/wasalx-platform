import assert from "node:assert/strict";
import test from "node:test";
import {
  InboundProcessor,
  inboundConversationKey,
} from "../services/connector-worker/dist/services/connector-worker/src/inbound-processor.js";

function wahaGroupEvent({
  id,
  tenantId = "tenant-a",
  connectionId = "conn-1",
  chatId,
  participant = "447700900002@c.us",
  body = "Order 1234567890",
  timestamp = 1_700_000_000,
  receivedAt = "2026-03-08T04:46:00Z",
  media,
}) {
  return {
    id,
    tenantId,
    connectionId,
    provider: "waha",
    providerEventId: `evt-${id}`,
    eventType: "message",
    attempts: 1,
    receivedAt,
    payload: {
      id: `evt-${id}`,
      event: "message",
      payload: {
        id: `false_${chatId}_${id}`,
        chatId,
        participant,
        body,
        source: "app",
        fromMe: false,
        timestamp,
        ...(media ? { media } : {}),
      },
    },
  };
}

function wahaDirectEvent({
  id,
  tenantId = "tenant-a",
  connectionId = "conn-1",
  chatId = "447700900002@c.us",
  body = "Hello support",
  timestamp = 1_700_000_000,
}) {
  return {
    id,
    tenantId,
    connectionId,
    provider: "waha",
    providerEventId: `evt-${id}`,
    eventType: "message",
    attempts: 1,
    receivedAt: "2026-03-08T04:46:00Z",
    payload: {
      id: `evt-${id}`,
      event: "message",
      payload: {
        id: `false_${chatId}_${id}`,
        chatId,
        from: chatId,
        body,
        source: "app",
        fromMe: false,
        timestamp,
      },
    },
  };
}

function createMockZammadUsers() {
  let nextId = 100;
  const byLogin = new Map();
  const byId = new Map();
  let searchCount = 0;

  return {
    get searchCount() {
      return searchCount;
    },
    handle(url, init) {
      if (url.pathname === "/api/v1/users/search") {
        searchCount += 1;
        const login = url.searchParams.get("query").slice("login:".length);
        let user = byLogin.get(login);
        if (!user) {
          user = {
            id: nextId++,
            login,
            firstname: "Customer",
            lastname: "",
            mobile: "+447700900002",
          };
          byLogin.set(login, user);
          byId.set(user.id, user);
        }
        return Response.json([user]);
      }
      const userMatch = /^\/api\/v1\/users\/(\d+)$/u.exec(url.pathname);
      if (userMatch) {
        const id = Number(userMatch[1]);
        const user = byId.get(id);
        assert(user, `Unknown mock user id ${id}`);
        if (init?.method === "PUT") {
          const patch = JSON.parse(init.body);
          const updated = { ...user, ...patch };
          byId.set(id, updated);
          byLogin.set(updated.login, updated);
          return Response.json(updated);
        }
        return Response.json(user);
      }
      return null;
    },
  };
}

function baseGroupContext(overrides = {}) {
  return {
    bindingId: "binding-1",
    groupId: "447700900001@g.us",
    groupName: "Support",
    connectionName: "Main",
    zammadGroup: "2",
    defaultPriority: "normal",
    assignmentMode: "zammad_auto",
    fixedOwnerId: null,
    slaPolicyId: null,
    businessHoursMode: "ALWAYS",
    businessHoursCalendarId: null,
    acknowledgementTemplate: "Received {{tickets}}",
    groupDisclosureEnabled: false,
    groupDisclosureMessage: null,
    maxIdentifiers: 20,
    agentPrefix: "Agent",
    ruleSetId: "rs-1",
    ruleVersion: 1,
    rules: [
      {
        id: "rule-1",
        name: "Ten digits",
        matcherType: "exact_length",
        pattern: "",
        prefix: null,
        digitLength: 10,
        priority: 1,
        enabled: true,
        version: 1,
      },
    ],
    zammadBaseUrl: "https://zammad.example",
    zammadSecretReference: "secret://zammad-tenant-a",
    connectionSecretReference: "secret://waha-conn-1",
    providerSessionId: "session-1",
    mediaEnabled: true,
    retentionDays: 30,
    ...overrides,
  };
}

function createBaseRepository(overrides = {}) {
  return {
    quotedCommandCandidate: async () => null,
    storedQuotedCommand: async () => null,
    messageIsWithinAdmissionWindow: async () => true,
    hasRunnableGroupBinding: async () => false,
    renewWahaWorkerAssignment: async (_event, context) => context,
    ticketsForQuotedMessage: async () => [],
    normalize: async () => "new",
    linkMediaObject: async () => {},
    linkZammadCustomer: async () => {},
    enqueueAcknowledgement: async () => "delivery-1",
    complete: async () => {},
    fail: async (_event, _lease, _retryable, error) => {
      assert.fail(`Unexpected inbound failure: ${error}`);
    },
    ...overrides,
  };
}

test("a quota refusal defers the original inbox event even on its last attempt", async () => {
  const event = wahaGroupEvent({ id: "quota", chatId: "447700900001@g.us" });
  const deferred = [];
  const repository = createBaseRepository({
    claim: async () => [event],
    normalize: async () => { throw Object.assign(new Error("blocked"), {code:"WX402"}); },
    deferQuota: async (...args) => deferred.push(args),
    complete: async () => assert.fail("the inbox must retain its payload"),
  });
  const processor = new InboundProcessor(repository, {}, undefined, 1, undefined, undefined, {now:()=>0});
  assert.deepEqual(await processor.drainTenant(event.tenantId), {events:1, acknowledgements:0});
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0][0], event);
  assert.ok(Date.parse(deferred[0][2]) > 0);
  assert.equal(deferred[0][3].participantId, event.payload.payload.participant);
});

test("burst drain loop drains 60 events across 6 chats in 1 drainTenant with strict per-chat FIFO, bounded chat concurrency, and media semaphore", async (t) => {
  const chats = Array.from(
    { length: 6 },
    (_, index) => `44770090000${index + 1}@g.us`,
  );
  // Interleave 10 events per chat (60 total) so every 25-event batch spans all 6 chats.
  const queue = [];
  for (let seq = 0; seq < 10; seq += 1) {
    for (let chatIndex = 0; chatIndex < chats.length; chatIndex += 1) {
      queue.push(
        wahaGroupEvent({
          id: `c${chatIndex}-m${seq}`,
          chatId: chats[chatIndex],
          participant: `44770091000${chatIndex}@c.us`,
          body: `Order 10000000${String(chatIndex).padStart(1, "0")}${seq}`,
          media: {
            url: `http://waha.invalid/media/c${chatIndex}-m${seq}.jpg`,
            mimetype: "image/jpeg",
            filename: `photo-${seq}.jpg`,
          },
        }),
      );
    }
  }

  let cursor = 0;
  const claimSizes = [];
  const inFlightByChat = new Map();
  let maxInFlightPerChat = 0;
  let activeChats = 0;
  let peakActiveChats = 0;
  let activeMedia = 0;
  let peakActiveMedia = 0;
  const orderByChat = new Map(chats.map((chat) => [chat, []]));
  const mediaGates = [];
  const correlateGates = [];
  const users = createMockZammadUsers();

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    const userResponse = users.handle(url, init);
    if (userResponse) return userResponse;
    if (
      url.pathname === "/api/v1/tickets/search" ||
      url.pathname.startsWith("/api/v1/ticket_articles/by_ticket/")
    ) {
      return Response.json([]);
    }
    if (url.pathname === "/api/v1/tickets" && init?.method === "POST") {
      return Response.json({ id: 500, number: "500" });
    }
    if (url.pathname === "/api/v1/ticket_articles") {
      return Response.json({ id: 700 });
    }
    assert.fail(`Unexpected fetch: ${url.pathname}`);
  });

  const media = {
    prepare: async ({ media: inputMedia }) => {
      activeMedia += 1;
      peakActiveMedia = Math.max(peakActiveMedia, activeMedia);
      const gate = Promise.withResolvers();
      mediaGates.push(gate);
      try {
        await gate.promise;
        return {
          mediaObjectId: `obj-${inputMedia.fileName ?? "file"}`,
          attachment: {
            filename: inputMedia.fileName ?? "photo.jpg",
            "mime-type": "image/jpeg",
            data: "ZmFrZQ==",
          },
        };
      } finally {
        activeMedia -= 1;
      }
    },
  };

  const repository = createBaseRepository({
    claim: async (_tenantId, _leaseId, limit) => {
      assert.equal(limit, 25);
      const slice = queue.slice(cursor, cursor + limit);
      cursor += slice.length;
      claimSizes.push(slice.length);
      return slice;
    },
    context: async (_event, groupId) => {
      const current = (inFlightByChat.get(groupId) ?? 0) + 1;
      inFlightByChat.set(groupId, current);
      maxInFlightPerChat = Math.max(maxInFlightPerChat, current);
      if (current === 1) {
        activeChats += 1;
        peakActiveChats = Math.max(peakActiveChats, activeChats);
      }
      return baseGroupContext({ bindingId: `binding-${groupId}`, groupId });
    },
    correlate: async (event, _context, message, _reference, actions) => {
      const gate = Promise.withResolvers();
      correlateGates.push(gate);
      await gate.promise;
      orderByChat.get(message.groupId).push(event.id);
      return actions.create(`corr-${event.id}`);
    },
    complete: async (event) => {
      const chatId = event.payload.payload.chatId;
      const remaining = (inFlightByChat.get(chatId) ?? 1) - 1;
      inFlightByChat.set(chatId, remaining);
      if (remaining === 0) activeChats -= 1;
    },
  });

  const processor = new InboundProcessor(
    repository,
    { resolve: async () => ({ token: "synthetic-token" }) },
    media,
    8,
    undefined,
    undefined,
    {
      claimLimit: 25,
      maxBatches: 8,
      chatConcurrency: 4,
      mediaConcurrency: 2,
    },
  );

  let settled = false;
  const drainPromise = processor.drainTenant("tenant-a").then((res) => {
    settled = true;
    return res;
  });

  // Pump deferred gates deterministically via setImmediate (zero timers/sleeps)
  // so libuv callbacks such as crypto.subtle.digest progress cleanly.
  const nextTick = () => new Promise((resolve) => setImmediate(resolve));
  let safetyIterations = 0;
  while (!settled) {
    await nextTick();
    while (mediaGates.length > 0) mediaGates.shift().resolve();
    await nextTick();
    while (correlateGates.length > 0) correlateGates.shift().resolve();
    safetyIterations += 1;
    assert(
      safetyIterations < 4_000,
      "Deferred gate pump exceeded safety bound",
    );
  }

  const result = await drainPromise;
  assert.deepEqual(result, { events: 60, acknowledgements: 60 });
  assert.deepEqual(claimSizes, [25, 25, 10]);
  assert.equal(maxInFlightPerChat, 1, "Same-chat events must never overlap");
  assert(
    peakActiveChats > 1 && peakActiveChats <= 4,
    `Expected 1 < peakActiveChats <= 4, got ${peakActiveChats}`,
  );
  assert(
    peakActiveMedia === 2,
    `Expected peakActiveMedia === 2 (clamped by semaphore), got ${peakActiveMedia}`,
  );
  for (let chatIndex = 0; chatIndex < chats.length; chatIndex += 1) {
    const expected = Array.from(
      { length: 10 },
      (_, seq) => `c${chatIndex}-m${seq}`,
    );
    assert.deepEqual(orderByChat.get(chats[chatIndex]), expected);
  }
});

test("overlapping drains are serialized so an older same-tenant batch cannot overtake a newer batch", async () => {
  const firstEvent = wahaGroupEvent({ id: "drain-old", chatId: "447700900001@g.us" });
  const secondEvent = wahaGroupEvent({ id: "drain-new", chatId: "447700900001@g.us" });
  let claimCount = 0;
  const processed = [];
  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const repository = createBaseRepository({
    claim: async () => {
      claimCount += 1;
      if (claimCount === 1) return [firstEvent];
      if (claimCount === 2) return [secondEvent];
      return [];
    },
    projectCoexistence: async (event) => {
      processed.push(event.id);
      if (event.id === firstEvent.id) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
    },
  });
  // Control events use the same processing path without requiring Zammad or a
  // provider adapter, keeping the race reproduction deterministic.
  firstEvent.eventType = "meta.coexistence.echo";
  secondEvent.eventType = "meta.coexistence.echo";
  const processor = new InboundProcessor(
    repository,
    { resolve: async () => ({ token: "synthetic" }) },
    undefined,
    8,
    undefined,
    undefined,
    { claimLimit: 1, maxBatches: 1 },
  );
  const first = processor.drainTenant("tenant-a");
  await firstStarted.promise;
  const second = processor.drainTenant("tenant-a");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(processed, ["drain-old"]);
  releaseFirst.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(processed, ["drain-old", "drain-new"]);
});

test("burst drain loop respects drainBudgetMs and maxBatches using injected virtual clock", async () => {
  let virtualNow = 1_000_000;
  let claims = 0;
  const repository = createBaseRepository({
    claim: async (_tenantId, _leaseId, limit) => {
      claims += 1;
      // Advance virtual clock by 5000ms during batch 1 so batch 2 hits drainBudgetMs=4000.
      if (claims === 1) virtualNow += 5_000;
      return Array.from({ length: limit }, (_, idx) => ({
        id: `evt-${claims}-${idx}`,
        tenantId: "tenant-a",
        connectionId: "conn-1",
        provider: "meta",
        providerEventId: `pe-${claims}-${idx}`,
        eventType: "meta.coexistence.echo",
        attempts: 1,
        payload: {},
      }));
    },
    projectCoexistence: async () => {},
  });
  const processor = new InboundProcessor(
    repository,
    { resolve: async () => ({ token: "synthetic" }) },
    undefined,
    8,
    undefined,
    undefined,
    {
      claimLimit: 5,
      maxBatches: 10,
      drainBudgetMs: 4_000,
      now: () => virtualNow,
    },
  );
  const res = await processor.drainTenant("tenant-a");
  assert.deepEqual(res, { events: 5, acknowledgements: 0 });
  assert.equal(claims, 1);
});

test("bounded multi-reference Zammad correlation preserves exact order while capping concurrency", async (t) => {
  const event = wahaGroupEvent({
    id: "multi-ref-1",
    chatId: "447700900001@g.us",
    body: "Orders 1000000001 1000000002 1000000003 1000000004 1000000005 1000000006",
  });
  let inFlight = 0;
  let peakInFlight = 0;
  const pending = [];
  let ackTicketIds = [];
  let ackText = "";
  const users = createMockZammadUsers();

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    const userResponse = users.handle(url, init);
    if (userResponse) return userResponse;
    assert.fail(`Unexpected fetch: ${url.pathname}`);
  });

  const repository = createBaseRepository({
    claim: async () => [event],
    context: async () => baseGroupContext(),
    correlate: async (_event, _context, _message, reference) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const gate = Promise.withResolvers();
      pending.push({ reference, gate });
      try {
        await gate.promise;
        const suffix = reference.slice(-1);
        return { id: `10${suffix}`, number: `100${suffix}` };
      } finally {
        inFlight -= 1;
      }
    },
    enqueueAcknowledgement: async (
      _event,
      _context,
      _message,
      text,
      ticketIds,
    ) => {
      ackText = text;
      ackTicketIds = ticketIds;
      return "delivery-1";
    },
  });

  const processor = new InboundProcessor(
    repository,
    { resolve: async () => ({ token: "synthetic" }) },
    undefined,
    8,
    undefined,
    undefined,
    { zammadConcurrency: 3 },
  );

  let settled = false;
  const drain = processor.drainTenant("tenant-a").then((res) => {
    settled = true;
    return res;
  });

  // Resolve in reverse order inside each active window to prove output order is preserved.
  const nextTick = () => new Promise((resolve) => setImmediate(resolve));
  while (!settled) {
    await nextTick();
    while (pending.length > 0) pending.pop().gate.resolve();
  }

  assert.deepEqual(await drain, { events: 1, acknowledgements: 1 });
  assert.equal(peakInFlight, 3);
  assert.deepEqual(ackTicketIds, ["101", "102", "103", "104", "105", "106"]);
  assert.equal(ackText, "Received 1001, 1002, 1003, 1004, 1005, 1006");
});

test("calendar full-catalog cache does not negative-cache transient failures for 30s, shares catalog across calendar IDs, and isolates tenants", async (t) => {
  let virtualNow = Date.parse("2026-03-08T05:00:00Z");
  let catalogFetches = 0;
  let catalogMode = "fail-503";
  const created = [];
  const users = createMockZammadUsers();

  const cal5 = {
    id: 5,
    timezone: "UTC",
    business_hours: { sun: { active: true, timeframes: [["08:00", "17:00"]] } },
    public_holidays: {},
  };
  const cal6 = {
    id: 6,
    timezone: "UTC",
    business_hours: { sun: { active: true, timeframes: [["00:00", "23:59"]] } },
    public_holidays: {},
  };

  const stderrWrite = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (text, ...args) => {
    if (String(text).includes('"event":"inbound.business_hours_unavailable"'))
      return true;
    return stderrWrite(text, ...args);
  });

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.pathname === "/api/v1/wasalx/service/catalog") {
      catalogFetches += 1;
      if (catalogMode === "fail-503") {
        return new Response("upstream unavailable", { status: 503 });
      }
      return Response.json({ calendars: [cal5, cal6] });
    }
    const userResponse = users.handle(url, init);
    if (userResponse) return userResponse;
    if (
      url.pathname === "/api/v1/tickets/search" ||
      url.pathname.startsWith("/api/v1/ticket_articles/by_ticket/")
    ) {
      return Response.json([]);
    }
    if (url.pathname === "/api/v1/tickets" && init?.method === "POST") {
      created.push(JSON.parse(init.body));
      return Response.json({ id: 42, number: "1042" });
    }
    assert.fail(`Unexpected fetch: ${url.pathname}`);
  });

  let nextEvent;
  let nextContext;
  const repository = createBaseRepository({
    claim: async () => [nextEvent],
    context: async () => nextContext,
    correlate: async (_event, _context, _message, _reference, actions) =>
      actions.create(`corr-${nextEvent.id}`),
  });

  const processor = new InboundProcessor(
    repository,
    { resolve: async () => ({ token: "synthetic" }) },
    undefined,
    8,
    undefined,
    undefined,
    {
      calendarTtlMs: 30_000,
      calendarErrorBackoffMs: 3_000,
      now: () => virtualNow,
    },
  );

  const send = async (
    tenantId,
    id,
    calendarId,
    secretRef = `secret://zammad-${tenantId}`,
  ) => {
    nextEvent = wahaGroupEvent({
      id,
      tenantId,
      chatId: "447700900001@g.us",
      receivedAt: "2026-03-08T05:00:00Z",
    });
    nextContext = baseGroupContext({
      businessHoursMode: "ZAMMAD_CALENDAR",
      businessHoursCalendarId: calendarId,
      afterHoursZammadGroupId: "3",
      afterHoursAcknowledgementTemplate: "After hours {{tickets}}",
      zammadSecretReference: secretRef,
    });
    await processor.drainTenant(tenantId);
  };

  // 1) Transient 503 failure at t=0 -> falls back to normal group "2".
  await send("tenant-a", "evt-1", "5");
  assert.equal(catalogFetches, 1);
  assert.equal(created.at(-1).group_id, 2);

  // 2) Within 3s error backoff (t=1.5s) -> does not hammer Zammad.
  catalogMode = "ok";
  virtualNow += 1_500;
  await send("tenant-a", "evt-2", "5");
  assert.equal(catalogFetches, 1);
  assert.equal(created.at(-1).group_id, 2);

  // 3) After 3s error backoff (t=3.0s, well before 30s!) -> retries and routes after-hours to group "3".
  virtualNow += 1_500;
  await send("tenant-a", "evt-3", "5");
  assert.equal(catalogFetches, 2);
  assert.equal(created.at(-1).group_id, 3);

  // 4) Same tenant, different calendar ID ("6") -> hits full-catalog cache (0 extra HTTP calls) & is within hours -> group "2".
  virtualNow += 1_000;
  await send("tenant-a", "evt-4", "6");
  assert.equal(catalogFetches, 2);
  assert.equal(created.at(-1).group_id, 2);

  // 5) Different tenant ("tenant-b") with same zammadBaseUrl & same calendarId "5" -> MUST NOT hit tenant-a cache!
  await send("tenant-b", "evt-5", "5");
  assert.equal(catalogFetches, 3);
  assert.equal(created.at(-1).group_id, 3);

  // 6) Positive 30s TTL expiry for tenant-a -> re-fetches catalog.
  virtualNow += 30_000;
  await send("tenant-a", "evt-6", "5");
  assert.equal(catalogFetches, 4);
});

test("tenant-scoped customer cache deduplicates 10 repeat messages, isolates tenants, respects TTL/LRU, and invalidates on 404/422", async (t) => {
  let virtualNow = 10_000_000;
  let nextTicketStatus = 200;
  let nextArticleStatus = 200;
  const failures = [];
  const users = createMockZammadUsers();

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    const userResponse = users.handle(url, init);
    if (userResponse) return userResponse;
    if (
      url.pathname === "/api/v1/tickets/search" ||
      url.pathname.startsWith("/api/v1/ticket_articles/by_ticket/")
    ) {
      return Response.json([]);
    }
    if (url.pathname === "/api/v1/tickets" && init?.method === "POST") {
      if (nextTicketStatus !== 200) {
        const status = nextTicketStatus;
        nextTicketStatus = 200;
        return new Response("invalid customer", { status });
      }
      return Response.json({ id: 901, number: "901" });
    }
    if (url.pathname === "/api/v1/ticket_articles" && init?.method === "POST") {
      if (nextArticleStatus !== 200) {
        const status = nextArticleStatus;
        nextArticleStatus = 200;
        return new Response("not found", { status });
      }
      return Response.json({ id: 902 });
    }
    if (url.pathname === "/api/v1/tickets/901" && init?.method === "PUT") {
      return Response.json({
        id: 901,
        number: "901",
        state: "open",
        title: "Direct",
      });
    }
    if (url.pathname === "/api/v1/tickets/901") {
      return Response.json({
        id: 901,
        number: "901",
        state: "open",
        title: "Direct",
      });
    }
    assert.fail(`Unexpected fetch: ${url.pathname}`);
  });

  let nextEvent;
  let nextMode = "group";
  let nextSecretRef = "secret://zammad-a";

  const repository = createBaseRepository({
    claim: async () => [nextEvent],
    context: async () =>
      baseGroupContext({ zammadSecretReference: nextSecretRef }),
    directContext: async () =>
      nextMode === "direct"
        ? {
            assignmentId: "a1",
            zammadGroup: "2",
            connectionName: "Main",
            zammadBaseUrl: "https://zammad.example",
            zammadSecretReference: nextSecretRef,
            connectionSecretReference: "secret://waha",
            providerSessionId: "s1",
            mediaEnabled: false,
            retentionDays: 30,
          }
        : null,
    processDirectMessage: async (
      _event,
      _context,
      _direct,
      _customer,
      actions,
    ) => {
      await actions.append("901");
      return { duplicate: false, queued: false };
    },
    correlate: async (_event, _context, _message, _reference, actions) =>
      actions.create(`corr-${nextEvent.id}`),
    fail: async (event, _lease, retryable, error) => {
      failures.push({ id: event.id, retryable, error });
    },
  });

  const processor = new InboundProcessor(
    repository,
    { resolve: async () => ({ token: "synthetic" }) },
    undefined,
    8,
    undefined,
    undefined,
    {
      customerCacheTtlMs: 60_000,
      customerCacheMaxEntries: 2,
      now: () => virtualNow,
    },
  );

  // 1) 10 repeat messages from the same sender in tenant-a -> 1 ensureCustomer call.
  for (let i = 0; i < 10; i += 1) {
    nextMode = "group";
    nextSecretRef = "secret://zammad-a";
    nextEvent = wahaGroupEvent({
      id: `repeat-${i}`,
      tenantId: "tenant-a",
      chatId: "447700900001@g.us",
      participant: "447700900002@c.us",
    });
    await processor.drainTenant("tenant-a");
  }
  assert.equal(users.searchCount, 1);

  // 2) Cross-tenant same-phone message -> NEVER hits tenant-a's cached entry.
  nextSecretRef = "secret://zammad-a"; // Even with identical baseUrl + secretRef, tenantId isolates!
  nextEvent = wahaGroupEvent({
    id: "cross-tenant",
    tenantId: "tenant-b",
    chatId: "447700900001@g.us",
    participant: "447700900002@c.us",
  });
  await processor.drainTenant("tenant-b");
  assert.equal(users.searchCount, 2);

  // 3) TTL expiry (60s) -> re-fetches customer.
  virtualNow += 60_000;
  nextEvent = wahaGroupEvent({
    id: "after-ttl",
    tenantId: "tenant-a",
    chatId: "447700900001@g.us",
    participant: "447700900002@c.us",
  });
  await processor.drainTenant("tenant-a");
  assert.equal(users.searchCount, 3);

  // 4) Subsequent Zammad 422 on createTicket -> immediately invalidates cached customer.
  nextTicketStatus = 422;
  nextEvent = wahaGroupEvent({
    id: "fail-422",
    tenantId: "tenant-a",
    chatId: "447700900001@g.us",
    participant: "447700900002@c.us",
  });
  await processor.drainTenant("tenant-a");
  assert.equal(failures.length, 1);
  assert.equal(users.searchCount, 3);

  // Next message well within 60s TTL MUST re-fetch because 422 invalidated the entry.
  virtualNow += 1_000;
  nextEvent = wahaGroupEvent({
    id: "after-422-invalidation",
    tenantId: "tenant-a",
    chatId: "447700900001@g.us",
    participant: "447700900002@c.us",
  });
  await processor.drainTenant("tenant-a");
  assert.equal(users.searchCount, 4);

  // 5) Direct message path: cache warm, then 404 on addArticle invalidates entry immediately.
  nextMode = "direct";
  nextEvent = wahaDirectEvent({
    id: "direct-warm",
    tenantId: "tenant-a",
    chatId: "447700900002@c.us",
  });
  await processor.drainTenant("tenant-a");
  const lookupsAfterDirectWarm = users.searchCount;

  nextArticleStatus = 404;
  nextEvent = wahaDirectEvent({
    id: "direct-404",
    tenantId: "tenant-a",
    chatId: "447700900002@c.us",
  });
  await processor.drainTenant("tenant-a");
  assert.equal(failures.length, 2);
  assert.equal(users.searchCount, lookupsAfterDirectWarm);

  nextEvent = wahaDirectEvent({
    id: "direct-after-404",
    tenantId: "tenant-a",
    chatId: "447700900002@c.us",
  });
  await processor.drainTenant("tenant-a");
  assert.equal(users.searchCount, lookupsAfterDirectWarm + 1);

  // 6) LRU bound (maxEntries=2): insert A, B, touch A, insert C -> B evicted, A retained.
  nextMode = "group";
  virtualNow += 60_000; // expire old entries
  const sendSender = async (id, participant) => {
    nextEvent = wahaGroupEvent({
      id,
      tenantId: "tenant-lru",
      chatId: "447700900001@g.us",
      participant,
    });
    await processor.drainTenant("tenant-lru");
  };
  const baseLookups = users.searchCount;
  await sendSender("lru-a1", "447700901001@c.us"); // miss (+1)
  await sendSender("lru-b1", "447700901002@c.us"); // miss (+2)
  await sendSender("lru-a2", "447700901001@c.us"); // hit A (refreshes A; B is now LRU)
  await sendSender("lru-c1", "447700901003@c.us"); // miss (+3) -> evicts B
  assert.equal(users.searchCount, baseLookups + 3);
  await sendSender("lru-a3", "447700901001@c.us"); // still hit A
  assert.equal(users.searchCount, baseLookups + 3);
  await sendSender("lru-b2", "447700901002@c.us"); // B was evicted -> miss (+4)
  assert.equal(users.searchCount, baseLookups + 4);
});

test("stateless normalizer singletons are reused without re-parsing allowlist env per message", async (t) => {
  const previous = process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  t.after(() => {
    if (previous === undefined)
      delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
    else process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = previous;
  });

  const completed = [];
  const makeProcessor = (event) =>
    new InboundProcessor(
      createBaseRepository({
        claim: async () => [event],
        context: async () => null,
        complete: async (e, _lease, status) => completed.push([e.id, status]),
      }),
      { resolve: async () => ({ token: "synthetic" }) },
    );

  // First event initializes the singleton normalizer cleanly.
  delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  await makeProcessor(
    wahaGroupEvent({ id: "norm-1", chatId: "447700900001@g.us" }),
  ).drainTenant("tenant-a");

  // If normalization instantiated new adapters per event, this invalid allowlist would throw.
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "{invalid-json";
  await makeProcessor(
    wahaGroupEvent({ id: "norm-2", chatId: "447700900002@g.us" }),
  ).drainTenant("tenant-b");

  assert.deepEqual(completed, [
    ["norm-1", "UNMATCHED"],
    ["norm-2", "UNMATCHED"],
  ]);
});

test("inboundConversationKey groups same-chat WAHA/Meta events and safely handles control events", () => {
  const wahaDirectC = inboundConversationKey(
    wahaDirectEvent({ id: "1", chatId: "12025550101@c.us" }),
  );
  const wahaDirectNet = inboundConversationKey(
    wahaDirectEvent({ id: "2", chatId: "12025550101@s.whatsapp.net" }),
  );
  assert.equal(wahaDirectC, wahaDirectNet);

  const wahaGroup = inboundConversationKey(
    wahaGroupEvent({ id: "3", chatId: "447700900001@g.us" }),
  );
  const wahaEdit = inboundConversationKey({
    id: "4",
    tenantId: "tenant-a",
    connectionId: "conn-1",
    provider: "waha",
    providerEventId: "evt-4",
    eventType: "message.edited",
    attempts: 1,
    payload: {
      event: "message.edited",
      payload: {
        id: "false_447700900001@g.us_ABC123_447700900002@c.us",
        editedMessageId: "ABC123",
      },
    },
  });
  assert.equal(wahaGroup, wahaEdit);

  const otherConnGroup = inboundConversationKey(
    wahaGroupEvent({
      id: "5",
      connectionId: "conn-2",
      chatId: "447700900001@g.us",
    }),
  );
  assert.notEqual(wahaGroup, otherConnGroup);

  const metaGroup = inboundConversationKey({
    id: "6",
    tenantId: "tenant-a",
    connectionId: "conn-meta",
    provider: "meta",
    providerEventId: "wamid.1",
    eventType: "messages",
    attempts: 1,
    payload: {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  { id: "wamid.1", group_id: "grp-1", from: "12025550101" },
                ],
              },
            },
          ],
        },
      ],
    },
  });
  assert.equal(metaGroup, JSON.stringify(["conn-meta", "chat", "grp-1"]));

  // Minimal control events without payload/connectionId must not throw.
  const controlKey = inboundConversationKey({
    eventType: "meta.coexistence.echo",
  });
  assert.equal(controlKey, JSON.stringify(["", "control"]));
});
