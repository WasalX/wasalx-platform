import assert from "node:assert/strict";
import test from "node:test";
import { createWebChatSessionStore } from "../services/control-api/dist/web-chat-session-store.js";

const binding = {
  tenantId: "10000000-0000-4000-8000-000000000001",
  connectionId: "10000000-0000-4000-8000-000000000002",
  revisionId: "10000000-0000-4000-8000-000000000003",
  requestId: "10000000-0000-4000-8000-00000000000a",
  traceId: "trace",
};
const key = {
  tenantId: binding.tenantId,
  connectionId: binding.connectionId,
  tokenHash: "1".repeat(64),
  origin: "https://example.invalid",
};
const verified = {
  ...key,
  visitorAddress: "verified:" + "2".repeat(64),
  issuedAt: 100,
  expiresAt: 200,
};
const anonymous = {
  ...verified,
  visitorAddress: "anonymous:" + "3".repeat(64),
};
const claim = { nonceHash: "4".repeat(64), expiresAt: 120 };

test("creation requires a UUID before any database or audit write", async () => {
  for (const requestId of [
    undefined,
    "",
    "contact@example.invalid",
    key.tokenHash,
  ]) {
    const store = createWebChatSessionStore(
      { withTenant: () => assert.fail() },
      { ...binding, requestId },
    );
    assert.equal(await store.createSession(anonymous), false);
  }
});

test("a claimed request denies fresh credentials before proof, session and audit writes", async () => {
  const claims = [];
  const writes = [];
  const secondOrigin = "https://another.invalid";
  const configuration = {
    allowedOrigins: [key.origin, secondOrigin],
    allowAnonymous: true,
  };
  const db = {
    withTenant: (_, work) =>
      work({
        query: async (sql, params) => {
          if (sql.includes("FROM messaging_connections"))
            return { rows: [{ version: "1", configuration }] };
          if (sql.includes("INSERT INTO web_chat_session_requests")) {
            claims.push(params);
            return { rowCount: 0 };
          }
          if (sql.includes("INSERT INTO")) writes.push(sql);
          return { rowCount: 1, rows: [{ id: "session" }] };
        },
      }),
  };
  const store = createWebChatSessionStore(db, binding);
  assert.equal(await store.createSession(anonymous), false);
  const retry = createWebChatSessionStore(db, {
    ...binding,
    requestId: binding.requestId.toUpperCase(),
    traceId: "another-attempt",
  });
  assert.equal(
    await retry.createSession(
      { ...verified, tokenHash: "5".repeat(64) },
      claim,
    ),
    false,
  );
  assert.equal(
    await store.createSession({ ...anonymous, origin: secondOrigin }),
    false,
  );
  const connectionId = binding.connectionId.replaceAll("-", "");
  const sameConnection = createWebChatSessionStore(db, {
    ...binding,
    connectionId,
  });
  assert.equal(
    await sameConnection.createSession({ ...anonymous, connectionId }),
    false,
  );
  assert.deepEqual(writes, []);
  assert.equal(claims.length, 4);
  const [first, repeated, anotherOrigin, compactId] = claims;
  assert.deepEqual(first, [binding.tenantId, binding.revisionId, first[2]]);
  assert.match(first[2], /^[a-f0-9]{64}$/u);
  assert.deepEqual(repeated, first);
  assert.deepEqual(compactId, first);
  assert.notEqual(anotherOrigin[2], first[2]);
});

test("reject malformed, out-of-scope and inconsistent credentials before storage", async () => {
  const store = createWebChatSessionStore(
    { withTenant: () => assert.fail() },
    binding,
  );
  for (const patch of [
    { tenantId: binding.connectionId },
    { connectionId: binding.tenantId },
    { origin: "https://user@example.invalid" },
    { origin: key.origin + "/" },
    { origin: "https://*.example.invalid" },
    { tokenHash: "raw credential" },
    { token: "raw credential" },
  ]) {
    assert.equal(await store.findSession({ ...key, ...patch }), null);
    assert.equal(await store.revokeSession({ ...key, ...patch }), false);
    assert.equal(
      await store.createSession({ ...verified, ...patch }, claim),
      false,
    );
  }
  for (const [session, proof] of [
    [verified],
    [anonymous, claim],
    [{ ...verified, visitorAddress: "user@example.invalid" }, claim],
    [verified, { ...claim, nonceHash: "raw" }],
    [verified, { ...claim, expiresAt: 100 }],
    [verified, { ...claim, expiresAt: 401 }],
    [{ ...anonymous, expiresAt: 100 }],
  ])
    assert.equal(await store.createSession(session, proof), false);
});

test("active revision policy fails closed on bad configuration, anonymous access and TTL", async () => {
  const policy = {
    allowedOrigins: [key.origin],
    allowAnonymous: true,
    sessionTtlSeconds: 100,
  };
  for (const configuration of [
    {},
    { ...policy, allowedOrigins: ["https://another.invalid"] },
    { ...policy, allowAnonymous: false },
    { ...policy, sessionTtlSeconds: 99 },
    { ...policy, sessionTtlSeconds: 86401 },
    { ...policy, allowedOrigins: [key.origin, "*"] },
    { ...policy, unexpected: true },
  ]) {
    let queries = 0;
    const store = createWebChatSessionStore(
      {
        withTenant: (_, work) =>
          work({
            query: async () => {
              queries++;
              return { rows: [{ version: "1", configuration }] };
            },
          }),
      },
      binding,
    );
    assert.equal(await store.createSession(anonymous), false);
    assert.equal(queries, 1);
  }
});

test("an outage never returns success or exposes row values", async () => {
  const store = createWebChatSessionStore(
    {
      withTenant: async () => {
        throw new Error(verified.visitorAddress);
      },
    },
    binding,
  );
  for (const call of [
    store.createSession(verified, claim),
    store.findSession(key),
    store.revokeSession(key),
  ]) {
    await assert.rejects(call, {
      message: "Web chat session store unavailable",
    });
  }
});
