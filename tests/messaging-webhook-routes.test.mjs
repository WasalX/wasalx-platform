import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import {
  issueMessagingWebhookRoute,
  resolveActiveMessagingWebhookRoute as resolveRoute,
  rotateMessagingWebhookRoute,
} from "../services/control-api/dist/messaging-webhook-routes.js";

const binding = {
  tenantId: randomUUID(),
  connectionId: randomUUID(),
  revisionId: randomUUID(),
  connectionVersion: "9007199254740993",
  channelType: "SYNTHETIC",
  provider: "synthetic",
};

test("registration shares a fresh opaque token only by explicit property access", async () => {
  const queries = [];
  let stored;
  const context = { ...binding, routeId: randomUUID(), routeVersion: "1" };
  const client = {
    getTransactionStatus: () => "T",
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes("lock_current_active_tenant"))
        return { rows: [{ active: true }] };
      if (sql.includes("FROM messaging_connections")) return { rowCount: 1 };
      if (sql.includes("SELECT id,route_token_hash"))
        return {
          rows: stored
            ? [{ id: context.routeId, route_token_hash: stored }]
            : [],
        };
      if (sql.includes("INSERT INTO messaging_webhook_routes")) {
        stored = params.at(-1);
        return { rows: [{ id: context.routeId }] };
      }
      if (sql.includes("UPDATE messaging_webhook_routes")) {
        stored = params[4];
        context.routeVersion = "2";
        return { rowCount: 1 };
      }
      assert.match(sql, /resolve_active_messaging_webhook_route/u);
      assert.deepEqual(params, [binding.provider, stored]);
      return { rows: [{ ...context }] };
    },
  };
  const first = await issueMessagingWebhookRoute(client, binding);
  const digest = (token) => createHash("sha256").update(token).digest("hex");
  assert.equal(stored, digest(first.routeToken));
  assert.deepEqual(JSON.parse(JSON.stringify(first)), { context });
  const next = await rotateMessagingWebhookRoute(client, first.context);
  assert.equal(next.previousRouteTokenHash, digest(first.routeToken));
  assert.equal(stored, digest(next.routeToken));
  assert.notEqual(next.routeToken, first.routeToken);
  assert.equal(next.context.routeVersion, "2");
  for (const result of [first, next]) {
    assert.match(result.routeToken, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(JSON.stringify(queries).includes(result.routeToken), false);
    assert.equal(JSON.stringify(result).includes(result.routeToken), false);
    assert.equal(inspect(result).includes(result.routeToken), false);
    assert.equal("routeToken" in { ...result }, false);
  }
});

test("malformed and ambiguous lookups cannot produce a tenant context", async () => {
  const digest = "a".repeat(64);
  const db = {
    getTransactionStatus: () => "I",
    query: () => assert.fail("invalid lookup reached storage"),
  };
  for (const [provider, hash] of [
    ["Synthetic", digest],
    ["synthetic", "raw-token"],
    ["synthetic", digest + "a"],
  ]) {
    assert.equal(await resolveRoute(db, provider, hash), null);
  }
  const ambiguous = {
    query: async () => ({
      rows: [binding, { ...binding, tenantId: randomUUID() }],
    }),
  };
  assert.equal(await resolveRoute(ambiguous, binding.provider, digest), null);
  await assert.rejects(
    issueMessagingWebhookRoute(db, binding),
    /binding is not current/u,
  );
  await assert.rejects(
    issueMessagingWebhookRoute(db, { ...binding, connectionVersion: 1 }),
    /binding is not current/u,
  );
});
