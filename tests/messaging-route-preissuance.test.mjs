import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { inspect } from "node:util";

// Supply the verified reservation and pending provider catalog entry.
// Use the real payload parser and generated-reference writer.
const dependencies = new Map([
  [
    "./messaging-provisioning.js",
    "export const withReservedMessagingConnection = (db,...args) => db.resume(...args)",
  ],
  [
    "@wasalx/core/messaging-providers",
    "export const messagingProviderDescriptor = ({provider}) => ({provider,channelType:'SMS'})",
  ],
]);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (dependencies.has(name) && context.parentURL?.includes("/messaging-"))
      return {
        url:
          "data:text/javascript," + encodeURIComponent(dependencies.get(name)),
        shortCircuit: true,
      };
    return next(name, context);
  },
});
const {
  preissueMessagingWebhookRoute: issue,
  assertActiveMessagingRouteProof: check,
} = await import("../services/control-api/dist/messaging-route-preissuance.js");
const { stageMessagingCredentials: stage, adoptMessagingCredentials: adopt } =
  await import("../services/control-api/dist/messaging-credentials.js");
const { SecretProvisioningService } =
  await import("../services/control-api/dist/secret-provisioning.service.js");
hooks.deregister();
const deadline = new Date("2027-01-01T01:00:00Z");
function named(value) {
  const primary = {};
  for (const [key, item] of Object.entries(value))
    Object.defineProperty(primary, key, { value: item });
  return Object.freeze({ primary: Object.freeze(primary) });
}

const actor = { tenantId: randomUUID(), userId: randomUUID() };
const scope = Object.freeze({
  tenantId: actor.tenantId,
  actorId: actor.userId,
  connectionId: randomUUID(),
  provider: "twilio-sms",
  channelType: "SMS",
  version: 2,
  state: "PROVISIONING",
});
const current = {
  connectionId: scope.connectionId,
  provider: scope.provider,
  expectedVersion: scope.version,
};
const denied = (error) => error.getStatus?.() === 409;
const digest = (token) => createHash("sha256").update(token).digest("hex");
const binding = digest("reservation");
const args = [
  scope.tenantId,
  scope.connectionId,
  scope.version,
  scope.provider,
  binding,
];

function fixture() {
  const id = randomUUID(),
    credential = randomUUID(),
    revisionId = randomUUID();
  const reference = `secret://${scope.tenantId}/connections/${scope.connectionId}/${scope.provider}/${credential}`;
  const stored = [],
    queries = [];
  const row = {
    id,
    tenant_id: scope.tenantId,
    connection_id: scope.connectionId,
    provider: scope.provider,
    credential_ids: [credential],
    fields: ["primary"],
    secret_reference: reference,
    write_before: deadline,
    state: "WRITING",
    route_id: null,
    route_token_sha256: null,
  };
  const live = { tenant: true, route: true, revision: true, resolved: true };
  const result = (...rows) => ({ rows, rowCount: rows.length });
  const client = {
    getTransactionStatus: () => "T",
    async query(sql, params) {
      queries.push(params);
      if (sql.includes("INSERT INTO messaging_credential_stages")) {
        assert.deepEqual(params.slice(0, 5), args);
        if (row.route_token_sha256) return result();
        row.route_token_sha256 = params[5];
        return result({ id });
      }
      if (sql.includes("SET route_id=")) {
        assert.deepEqual(params.slice(0, 5), args);
        if (row.route_id || params[5] !== row.route_token_sha256)
          return result();
        row.route_id = randomUUID();
        return result(row);
      }
      if (sql.includes("AS write_before")) {
        assert.deepEqual(params.slice(0, 6), [...args, id]);
        return params[6] === row.state ? result(row) : result();
      }
      if (sql.includes("SET state=")) {
        assert.equal(params[0], id);
        row.state = params[1];
        return result(row);
      }
      if (sql.includes("AS revision_id")) {
        assert.equal(params[4], reference);
        return live.revision
          ? result({
              revision_id: revisionId,
              version: "3",
              channel_key: "SMS",
            })
          : result();
      }
      if (sql.includes("INSERT INTO messaging_webhook_routes")) {
        assert.equal(row.state, "BOUND");
        assert.deepEqual(params, [scope.tenantId, id, revisionId, "SMS"]);
        return result(row);
      }
      if (sql.includes("lock_current_active_tenant"))
        return live.tenant ? result(row) : result();
      const active = [
        scope.tenantId,
        scope.connectionId,
        "3",
        revisionId,
        scope.provider,
        "SMS",
      ];
      if (sql.includes("FOR SHARE")) {
        assert.deepEqual(params, [...active, id, row.route_token_sha256]);
        return live.route ? result(row) : result();
      }
      if (sql.includes("resolve_active_messaging_webhook_route")) {
        assert.deepEqual(params, [
          ...active,
          row.route_id,
          row.route_token_sha256,
        ]);
        return live.resolved ? result(row) : result();
      }
      assert.fail(sql);
    },
  };
  const db = {
    async resume(principal, requestId, selection, operation) {
      assert.equal(principal, actor);
      assert.equal(requestId, "req");
      assert.deepEqual(selection, current);
      const saved = { ...row };
      try {
        await operation(client, binding, current, {});
      } catch (error) {
        Object.assign(row, saved);
        throw error;
      }
    },
  };
  const writer = {
    storeMessagingCredential: async (...args) => stored.push(args),
  };
  const save = (routeToken, extra = {}) =>
    stage(db, writer, actor, "req", current, {
      ...named({ token: "synthetic-account-token", routeToken }),
      ...extra,
    });
  const bind = (hash, activate = assert.fail) =>
    adopt(db, actor, "req", current, id, activate, hash);
  return {
    db,
    client,
    row,
    live,
    queries,
    stored,
    writer,
    save,
    bind,
    reference,
    revisionId,
  };
}

test("preissuance returns a fresh private token only after persisting the scoped digest", async () => {
  const tokens = new Set();
  for (let i = 0; i < 2; i++) {
    const { db, row, queries } = fixture();
    const receipt = await issue(db, actor, "req", scope);
    assert.ok(Object.isFrozen(receipt));
    assert.deepEqual({ ...receipt }, scope);
    assert.deepEqual(JSON.parse(JSON.stringify(receipt)), scope);
    assert.equal(Buffer.from(receipt.routeToken, "base64url").length, 32);
    assert.match(receipt.routeToken, /^[\w-]{43}$/u);
    assert.equal(receipt.routeTokenHash, digest(receipt.routeToken));
    assert.equal(row.route_token_sha256, receipt.routeTokenHash);
    assert.equal(row.route_id, null);
    assert.ok(!inspect(receipt).includes(receipt.routeToken));
    assert.ok(!JSON.stringify(queries).includes(receipt.routeToken));
    await assert.rejects(issue(db, actor, "req", scope), denied);
    tokens.add(receipt.routeToken);
  }
  assert.equal(tokens.size, 2);
});

test("reject client fields and crossed actors, providers, channels and states before reservation", async () => {
  for (const change of [
    { tenantId: randomUUID() },
    { actorId: randomUUID() },
    { provider: "vonage-sms" },
    { channelType: "VOICE" },
    { state: "WORKING" },
    { routeToken: "x".repeat(43) },
    { routeTokenHash: binding },
  ])
    await assert.rejects(
      issue({}, actor, "req", { ...scope, ...change }),
      denied,
    );
  const hidden = Object.defineProperty({ ...scope }, "routeToken", {
    value: "x".repeat(43),
  });
  await assert.rejects(issue({}, actor, "req", hidden), denied);
});

test("only the exact preissued token reaches one primary write and one matching adoption", async () => {
  const { db, row, queries, stored, save, bind, reference, live } = fixture();
  await assert.rejects(save("x".repeat(43)), denied);
  const { routeToken, routeTokenHash } = await issue(db, actor, "req", scope);
  for (const token of [undefined, "short", "x".repeat(43)])
    await assert.rejects(save(token), denied);
  await assert.rejects(
    save(routeToken, { signing: { routeToken } }),
    (e) => e.getStatus() === 400,
  );
  assert.deepEqual(stored, []);
  assert.deepEqual(await save(routeToken), { stageId: row.id, version: 2 });
  await assert.rejects(save(routeToken), denied);
  assert.equal(stored.length, 1);
  assert.equal(stored[0][0], reference);
  assert.equal(stored[0][1].routeToken, routeToken);
  assert.equal(row.state, "READY");
  await assert.rejects(bind(undefined), denied);
  await assert.rejects(bind(binding), denied);
  live.revision = false;
  await assert.rejects(
    bind(routeTokenHash, async () => {}),
    denied,
  );
  assert.equal(row.state, "READY");
  live.revision = true;
  await bind(routeTokenHash, async (_, refs) =>
    assert.deepEqual(refs, { primary: reference }),
  );
  assert.equal(row.state, "BOUND");
  await assert.rejects(bind(routeTokenHash), denied);
  assert.ok(!JSON.stringify(queries).includes(routeToken));
});

test("active checks fail on suspension, revoked or replaced routes, ambiguity and credential drift", async () => {
  const { db, row, client, live, revisionId, save, bind } = fixture();
  const { routeToken, routeTokenHash } = await issue(db, actor, "req", scope);
  await save(routeToken);
  await bind(routeTokenHash, async () => {});
  const proof = {
    ...scope,
    connectionVersion: "3",
    stageId: row.id,
    revisionId,
    routeTokenHash,
  };
  await check(client, proof);
  for (const field of ["tenant", "route", "resolved"]) {
    live[field] = false;
    await assert.rejects(check(client, proof), denied);
    live[field] = true;
  }
  row.secret_reference += "/replacement";
  await assert.rejects(check(client, proof), denied);
});

test("a lost write result leaves a claimed set for cleanup, never a replay", async () => {
  const { db, row, writer, save, bind } = fixture();
  const { routeToken, routeTokenHash } = await issue(db, actor, "req", scope);
  let writes = 0;
  writer.storeMessagingCredential = async () => {
    writes++;
    throw new Error(routeToken);
  };
  await assert.rejects(
    save(routeToken),
    (error) =>
      error.getStatus() === 503 && !inspect(error).includes(routeToken),
  );
  assert.equal(row.state, "WRITING");
  await assert.rejects(save(routeToken), denied);
  await assert.rejects(bind(routeTokenHash), denied);
  assert.equal(writes, 1);
});

test("a different proof under the write lock aborts before any sidecar call", async () => {
  const { db, row, client, save, stored } = fixture();
  const { routeToken } = await issue(db, actor, "req", scope);
  const query = client.query;
  client.query = async (...args) => {
    const result = await query(...args);
    if (row.route_id) row.route_token_sha256 = binding;
    return result;
  };
  await assert.rejects(save(routeToken), denied);
  assert.deepEqual(stored, []);
});

test("only an exact Twilio primary and the claimed destination reach the staged sidecar", async (t) => {
  const before = process.env;
  process.env = {
    ...before,
    SECRET_SIDECAR_URL: "https://sidecar.invalid",
    SECRET_SIDECAR_WRITE_TOKEN: "synthetic-write",
  };
  t.after(() => {
    process.env = before;
  });
  t.mock.timers.enable({ apis: ["Date"], now: deadline.getTime() - 1000 });
  const service = new SecretProvisioningService();
  t.after(() => service.onModuleDestroy());
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url.pathname, JSON.parse(init.body)]);
    return new Response(null, { status: 204 });
  });
  const token = "synthetic-account-token";
  for (const signing of [{}, { hmacKey: "synthetic-signing-key" }]) {
    const { db, reference, row } = fixture();
    const { routeToken } = await issue(db, actor, "req", scope);
    const value = { token, routeToken, ...signing };
    const input = named(value);
    assert.equal(JSON.stringify(input), '{"primary":{}}');
    assert.deepEqual(await stage(db, service, actor, "req", current, input), {
      stageId: row.id,
      version: 2,
    });
    assert.deepEqual(calls.pop(), [
      "/v1/store-staged",
      { reference, value, writeBefore: deadline.toISOString() },
    ]);
  }
  for (const change of [
    { apiKey: "test0001" },
    { token: "https://example.invalid" },
    { hmacKey: token },
    { hmacKey: " " + token },
    { hmacKey: undefined },
  ]) {
    const { db } = fixture();
    const { routeToken } = await issue(db, actor, "req", scope);
    await assert.rejects(
      stage(
        db,
        service,
        actor,
        "req",
        current,
        named({ token, routeToken, ...change }),
      ),
      (e) => e.getStatus() === 400,
    );
  }
  const { db, reference, save, writer } = fixture();
  const { routeToken } = await issue(db, actor, "req", scope);
  const rejected = (...args) =>
    assert.rejects(
      service.storeMessagingCredential(...args),
      /Invalid messaging credential/,
    );
  writer.storeMessagingCredential = async (ref, value, until, claim) => {
    assert.equal(ref, reference);
    await rejected(ref, value, until, {});
    await rejected(ref, { ...value, routeToken: "x".repeat(43) }, until, claim);
    await rejected(
      ref,
      { ...value, token: "synthetic-substitution" },
      until,
      claim,
    );
    await rejected(ref.replace(/[^/]+$/u, randomUUID()), value, until, claim);
    await rejected(ref, value, new Date(until.getTime() + 1), claim);
    assert.deepEqual(calls, []);
    await service.storeMessagingCredential(ref, value, until, claim);
    await rejected(ref, value, until, claim);
  };
  await save(routeToken);
  assert.equal(calls.length, 1);
});

test("a changed reservation version cannot authorize the write", async () => {
  const { db, save, stored } = fixture();
  const { routeToken } = await issue(db, actor, "req", scope);
  const resume = db.resume;
  let count = 0;
  db.resume = (...args) =>
    ++count === 1
      ? resume(...args)
      : args[3]({}, binding, { ...current, expectedVersion: 3 }, {});
  await assert.rejects(save(routeToken), denied);
  assert.deepEqual(stored, []);
});
