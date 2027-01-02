import assert from "node:assert/strict";
import { createHash, createHmac, randomInt, randomUUID } from "node:crypto";
import { Client } from "pg";
import { mock } from "node:test";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { WebhookIngressController } from "../services/control-api/dist/webhook-ingress.controller.js";
import {
  inspectMessagingWebhookRoute as inspectRoute,
  issueMessagingWebhookRoute as issue,
  resolveActiveMessagingWebhookRoute as resolveRoute,
  revokeMessagingWebhookRoute as revoke,
  rotateMessagingWebhookRoute as rotate,
} from "../services/control-api/dist/messaging-webhook-routes.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

const digest = (token) => createHash("sha256").update(token).digest("hex");
const conflict = (error) => error.getStatus?.() === 409;
const connectionVersion = "9007199254740993";
const advance =
  "UPDATE messaging_connections SET version=version+1 WHERE id=$1";
const denied = (promise) => assert.rejects(promise, conflict);

async function seed(client, tenantId, provider, legacyId = null) {
  const channelType = legacyId ? "WHATSAPP" : "SYNTHETIC";
  const catalog = [tenantId, channelType, provider];
  const connectionId = randomUUID();
  const revisionId = randomUUID();
  await client.query(
    `INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name)
     VALUES ($1,$2,'Fixture') ON CONFLICT (tenant_id,channel_key) DO NOTHING`,
    [tenantId, channelType],
  );
  await client.query(
    `WITH adapter AS (
       INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
       SELECT tenant_id,id,$3,'Fixture','{}' FROM messaging_channel_types
        WHERE tenant_id=$1 AND channel_key=$2 RETURNING id,channel_type_id
     )
     INSERT INTO messaging_connections
       (tenant_id,id,channel_type_id,provider_adapter_id,legacy_connection_id,name,secret_reference,version)
     SELECT $1,$4,channel_type_id,id,$5,'Fixture','secret://synthetic/binding',$6::bigint-1 FROM adapter`,
    [...catalog, connectionId, legacyId, connectionVersion],
  );
  await client.query(
    `INSERT INTO messaging_connection_revisions
       (tenant_id,connection_id,id,revision_no,state,capability_snapshot,activated_at)
     VALUES ($1,$2,$3,1,'ACTIVE','{}',now())`,
    [tenantId, connectionId, revisionId],
  );
  await client.query(
    `UPDATE messaging_connections SET active_revision_id=$3,state='WORKING',version=version+1
      WHERE tenant_id=$1 AND id=$2`,
    [tenantId, connectionId, revisionId],
  );
  const owner = { tenantId, connectionId, channelType, provider };
  return { ...owner, revisionId, connectionVersion };
}

// Two application clients compete for the same route under RLS.
export async function verifyMessagingWebhookRoutes(admin, app, url, asTenant) {
  const tenantId = randomUUID();
  const otherTenant = randomUUID();
  for (const id of [tenantId, otherTenant])
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Webhook fixture',$2,'ACTIVE')",
      [id, `route-${id}`],
    );
  const rival = new Client({ connectionString: url });
  await rival.connect();
  const run = (work, client = app) =>
    withFixtureTenant(client, tenantId, () => work(client));
  try {
    const binding = await run((client) => seed(client, tenantId, "synthetic"));
    const asOther = (work) => withFixtureTenant(app, otherTenant, work);
    const other = await asOther(() => seed(app, otherTenant, "synthetic"));
    const resolve = (hash) => resolveRoute(app, binding.provider, hash);
    for (const mismatch of [
      other,
      { connectionId: other.connectionId },
      { revisionId: other.revisionId },
      { provider: "other" },
      { channelType: "OTHER" },
      { connectionVersion: "9007199254740992" },
    ]) {
      await denied(run((c) => issue(c, { ...binding, ...mismatch })));
    }

    async function compete(work) {
      const results = await Promise.allSettled([run(work), run(work, rival)]);
      const failures = results.filter((result) => result.status === "rejected");
      assert.equal(failures.length, 1);
      assert.ok(conflict(failures[0].reason), failures[0].reason);
      return results.find((result) => result.status === "fulfilled").value;
    }
    const first = await compete((client) => issue(client, binding));
    const hash = digest(first.routeToken);
    const { routeId } = first.context;
    const original = { ...binding, routeId, routeVersion: "1" };
    assert.deepEqual(await resolve(hash), original);
    assert.equal(await resolveRoute(app, "wrong", hash), null);
    const inspect = () => run((c) => inspectRoute(c, binding));
    const owned = { context: first.context, routeTokenHash: hash };
    assert.deepEqual(await inspect(), owned);
    await asOther(async () => {
      assert.equal(await inspectRoute(app, binding), null);
      const sql = "SELECT 1 FROM messaging_webhook_routes WHERE id=$1";
      const visible = await app.query(sql, [routeId]);
      assert.equal(visible.rowCount, 0);
      await denied(revoke(app, first.context));
    });
    const wrong = { ...first.context, routeId: randomUUID() };
    await denied(run((c) => revoke(c, wrong)));
    const invalidUpdate = (assignment) => {
      const sql = `UPDATE messaging_webhook_routes SET ${assignment},version=version+1 WHERE id=$1`;
      const write = run((c) => c.query(sql, [routeId]));
      return assert.rejects(write, { code: "23514" });
    };
    await invalidUpdate("connection_id=gen_random_uuid()");
    const rotated = await compete((client) => rotate(client, first.context));
    const nextHash = digest(rotated.routeToken);
    assert.equal(rotated.previousRouteTokenHash, hash);
    assert.equal(await resolve(hash), null);
    const rotatedContext = { ...original, routeVersion: "2" };
    assert.deepEqual(await resolve(nextHash), rotatedContext);
    await denied(run((c) => revoke(c, first.context)));
    const revoked = await compete((client) => revoke(client, rotated.context));
    assert.deepEqual(revoked, {
      context: { ...rotated.context, routeVersion: "3" },
      routeTokenHash: nextHash,
    });
    assert.equal(await resolve(nextHash), null);
    await denied(run((c) => rotate(c, rotated.context)));
    await invalidUpdate("state='ACTIVE'");
    const audit = await admin.query(
      "SELECT * FROM audit_events WHERE tenant_id=$1 AND target_type='messaging_webhook_routes' AND target_id=$2",
      [tenantId, routeId],
    );
    const actions = audit.rows.map((row) => row.action).sort();
    const update = "messaging.update";
    assert.deepEqual(actions, ["messaging.insert", update, update]);
    for (const secret of [first.routeToken, rotated.routeToken, hash, nextHash])
      assert.equal(JSON.stringify(audit.rows).includes(secret), false);

    const renewed = await run((client) => issue(client, binding));
    const renewedHash = digest(renewed.routeToken);
    assert.notEqual(renewed.context.routeId, routeId);
    // A second tenant cannot claim a digest even with a non-working route.
    await asOther(async () => {
      await app.query(
        `INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path,state)
         VALUES ($1,$2,$3,'synthetic','PAUSED')`,
        [otherTenant, other.connectionId, renewedHash],
      );
      assert.equal(await resolve(renewedHash), null);
    });
    assert.equal(await resolve(renewedHash), null);
    assert.equal(await inspect(), null);

    const active = await run((client) => seed(client, tenantId, "second"));
    const { context, routeToken } = await run((c) => issue(c, active));
    const lookup = () => resolveRoute(app, active.provider, digest(routeToken));
    const setTenant = (state) =>
      admin.query("UPDATE tenants SET state=$2 WHERE id=$1", [tenantId, state]);
    const rollback = (work) => asTenant(app, tenantId, work);
    await setTenant("SUSPENDED");
    assert.equal(await lookup(), null);
    await denied(run((c) => rotate(c, context)));
    await rollback(async () => {
      await denied(revoke(app, { ...context, revisionId: binding.revisionId }));
      const result = await revoke(app, context);
      assert.equal(result.routeTokenHash, digest(routeToken));
      assert.equal(await lookup(), null);
    });
    await setTenant("ACTIVE");
    const { connectionId } = active;
    for (const sql of [
      "UPDATE messaging_channel_types SET state='RETIRED' WHERE tenant_id=app.current_tenant_id()",
      "UPDATE messaging_provider_adapters SET state='RETIRED' WHERE tenant_id=app.current_tenant_id()",
      "UPDATE messaging_provider_adapters SET provider_key='changed' WHERE provider_key='second'",
      "UPDATE messaging_channel_types SET channel_key='CHANGED' WHERE tenant_id=app.current_tenant_id()",
      advance,
      "UPDATE messaging_connections SET state='PAUSED',version=version+1 WHERE id=$1",
      "UPDATE messaging_webhook_routes SET state='PAUSED',version=version+1 WHERE connection_id=$1",
    ]) {
      await rollback(async () => {
        await app.query(sql, sql.includes("$1") ? [connectionId] : []);
        assert.equal(await lookup(), null, sql);
        await denied(rotate(app, context));
        await denied(issue(app, active));
      });
      assert.deepEqual(await lookup(), context);
    }
    const next = { ...active, connectionVersion: "9007199254740994" };
    await rollback(async () => {
      await app.query(advance, [connectionId]);
      await denied(issue(app, next));
      await revoke(app, context);
      const fresh = await issue(app, next);
      assert.notEqual(fresh.context.routeId, context.routeId);
      assert.equal(await lookup(), null);
      assert.deepEqual(await inspectRoute(app, next), {
        context: fresh.context,
        routeTokenHash: digest(fresh.routeToken),
      });
    });
    assert.deepEqual(await lookup(), context);
    await rollback(async () => {
      await app.query(
        "UPDATE messaging_connections SET active_revision_id=$2,version=version+1 WHERE id=$1",
        [active.connectionId, binding.revisionId],
      );
      await denied(issue(app, { ...next, revisionId: binding.revisionId }));
      assert.equal(await lookup(), null);
    });

    await rollback(async () => {
      await app.query(
        `UPDATE messaging_provider_adapters SET capability_snapshot='{"text":true}'
          WHERE tenant_id=$1 AND provider_key='second'`,
        [tenantId],
      );
      assert.equal(await lookup(), null);
      const sql =
        "UPDATE messaging_connections SET state=$2,version=version+1 WHERE id=$1";
      const changeState = (state) => app.query(sql, [connectionId, state]);
      await changeState("PAUSED");
      await denied(revoke(app, context));
      const result = await revoke(app, { ...context, routeVersion: "2" });
      assert.equal(result.context.routeVersion, "3");
      await denied(issue(app, next));
      await changeState("WORKING");
      const resumed = { ...active, connectionVersion: "9007199254740995" };
      const fresh = await issue(app, resumed);
      assert.notEqual(fresh.context.routeId, context.routeId);
      assert.equal(await lookup(), null);
    });

    for (const provider of ["waha", "meta"]) {
      const fixture = await withFixtureTenant(admin, tenantId, () =>
        verifyLegacy(admin, tenantId, provider),
      );
      await verifyLifecycle(url, tenantId, provider, fixture);
    }
  } finally {
    await rival.end();
  }
}

async function verifyLegacy(client, tenantId, provider) {
  const legacyId = randomUUID();
  const owner = [tenantId, legacyId, provider.toUpperCase()];
  const meta = provider === "meta";
  const reference = `secret://${tenantId}/connections/${legacyId}/${meta ? "meta" : "webhook"}`;
  const session = meta ? String(randomInt(1e11, 1e12)) : randomUUID();
  const key = meta ? session : digest(randomUUID());
  const routeHash = digest(randomUUID());
  await client.query(
    `INSERT INTO connections(tenant_id,id,name,provider,engine,state,secret_reference)
     VALUES ($1,$2,'Fixture',$3,$4,'WORKING',$5)`,
    [...owner, meta ? "CLOUD_API" : "GOWS", reference],
  );
  const waba = String(randomInt(1e11, 1e12));
  const cloud = `meta-cloud://${waba}/${session}`;
  const storage = meta ? cloud : "storage://fixture";
  await client.query(
    `INSERT INTO provider_sessions(tenant_id,connection_id,opaque_session_id,state,session_storage_reference,provider_state_data)
     VALUES ($1,$2,$3,'WORKING',$4,$5)`,
    [tenantId, legacyId, session, storage, meta ? { wabaId: waba } : {}],
  );
  await client.query(
    `INSERT INTO webhook_routes(tenant_id,connection_id,provider,route_token_sha256,external_key,hmac_secret_reference)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [...owner, meta ? null : key, meta ? key : null, reference],
  );
  const binding = await seed(client, tenantId, provider, legacyId);
  await client.query(
    `INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path)
     VALUES ($1,$2,$3,$4)`,
    [tenantId, binding.connectionId, routeHash, provider],
  );
  const lookup = "SELECT * FROM app.resolve_messaging_webhook_route($1,$2)";
  const legacy = (hash = routeHash) => client.query(lookup, [provider, hash]);
  const expected = {
    tenant_id: tenantId,
    connection_id: legacyId,
    legacy_connection_id: legacyId,
    provider: provider.toUpperCase(),
    provider_path: provider,
    hmac_secret_reference: reference,
    legacy_route_key: key,
  };
  assert.deepEqual((await legacy()).rows, [expected]);
  assert.equal(await resolveRoute(client, provider, routeHash), null);
  const bump = () => client.query(advance, [binding.connectionId]);
  await client.query("SAVEPOINT original");
  await bump();
  assert.equal((await legacy()).rowCount, 0);
  await client.query("ROLLBACK TO SAVEPOINT original");
  await client.query(
    "UPDATE webhook_routes SET state='PAUSED' WHERE connection_id=$1",
    [legacyId],
  );
  assert.equal((await legacy()).rowCount, 0);
  await client.query("ROLLBACK TO SAVEPOINT original");
  await client.query(
    "UPDATE messaging_webhook_routes SET state='REVOKED',version=version+1 WHERE connection_id=$1",
    [binding.connectionId],
  );
  const issued = await issue(client, binding);
  const hash = digest(issued.routeToken);
  assert.deepEqual((await legacy(hash)).rows, [expected]);
  assert.deepEqual(await resolveRoute(client, provider, hash), issued.context);
  await client.query("SAVEPOINT working");
  await bump();
  assert.equal((await legacy(hash)).rowCount, 0);
  assert.equal(await resolveRoute(client, provider, hash), null);
  await client.query("ROLLBACK TO SAVEPOINT working");
  const state = meta ? "DEGRADED" : "PROVISIONING";
  const args = [legacyId, state];
  await client.query("UPDATE connections SET state=$2 WHERE id=$1", args);
  await client.query(
    "UPDATE provider_sessions SET state=$2 WHERE connection_id=$1",
    args,
  );
  return { legacyId, reference, session, waba, token: issued.routeToken };
}

// Sign the actual raw envelope. Resolution must reach the application-role
// admission transaction before deciding which non-working events are valid.
async function verifyLifecycle(appUrl, tenantId, provider, fixture) {
  const { legacyId, reference, session, waba, token } = fixture;
  const saved = process.env;
  process.env = {
    ...saved,
    DATABASE_URL: appUrl,
    META_APP_ID: "123456789",
    META_APP_SECRET_REFERENCE: reference,
    WASALX_TEST_RECIPIENT_ALLOWLIST: "*",
  };
  let db;
  const now = Date.now();
  const clock = mock.method(Date, "now", () => now);
  try {
    db = new DatabaseService();
    const meta = provider === "meta";
    const secret = randomUUID();
    const phone = "12025550123";
    const controller = new WebhookIngressController(
      db,
      { resolveHmac: async () => secret },
      { wakeInbound: async () => {} },
    );
    assert.equal(
      await db.resolveActiveMessagingWebhookRoute(provider, digest(token)),
      null,
    );
    const timestamp = String(Math.floor(now / 1000));
    const send = (event, data, signingKey = secret) => {
      const id = "wamid." + randomUUID();
      const value = {
        messaging_product: "whatsapp",
        metadata: { phone_number_id: session },
        [event]: [{ id, timestamp, ...data }],
      };
      const field = event === "user_preferences" ? event : "messages";
      const metadata = { connectionId: legacyId };
      const entry = [{ id: waba, changes: [{ field, value }] }];
      const body = meta
        ? { object: "whatsapp_business_account", entry }
        : { id, event, session, timestamp: now, metadata };
      const rawBody = Buffer.from(JSON.stringify(body));
      const mac = createHmac(meta ? "sha256" : "sha512", signingKey);
      const signature = mac.update(rawBody).digest("hex");
      const headers = meta
        ? { "x-hub-signature-256": "sha256=" + signature }
        : {
            "x-webhook-hmac": signature,
            "x-webhook-hmac-algorithm": "sha512",
            "x-webhook-timestamp": String(now),
          };
      return controller.channel(provider, token, { rawBody, headers }, body);
    };
    const http = (status) => (e) => e.getStatus?.() === status;
    const event = meta ? "statuses" : "session.status";
    const status = { recipient_id: phone, status: "delivered" };
    await assert.rejects(send(event, status, "wrong"), http(401));
    const accepted = await send(event, status);
    assert.equal(meta ? accepted.count : accepted.accepted, meta ? 1 : true);
    if (meta) {
      const category = "marketing_messages";
      const choice = { wa_id: phone, category, value: "stop" };
      const stop = await send("user_preferences", choice);
      assert.equal(stop.count, 1);
      const preferences = await db.rows(
        tenantId,
        "SELECT opted_out FROM whatsapp_marketing_preferences WHERE subject_kind='PHONE' AND subject=$1",
        [phone],
      );
      assert.deepEqual(preferences, [{ opted_out: true }]);
    }
    const text = { from: phone, type: "text", text: { body: "Fixture" } };
    await assert.rejects(send(meta ? "messages" : "message", text), http(404));
    const events = await db.rows(
      tenantId,
      "SELECT event_type FROM event_inbox WHERE connection_id=$1 ORDER BY event_type",
      [legacyId],
    );
    const types = events.map((row) => row.event_type);
    const metaTypes = ["message.status", "user_preferences"];
    assert.deepEqual(types, meta ? metaTypes : ["session.status"]);
  } finally {
    clock.mock.restore();
    process.env = saved;
    await db?.onModuleDestroy();
  }
}
