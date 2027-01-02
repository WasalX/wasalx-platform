import assert from "node:assert/strict";
import { Client } from "pg";
import {
  createCustomHttpDraft as createDraft,
  changeCustomHttpProvider as apply,
} from "../services/control-api/dist/custom-http-lifecycle.js";
import * as fixture from "./helpers/custom-http-lifecycle.mjs";

const { tenant, connection, reference, provider, expectedCapabilities } =
  fixture;

export async function verifyCustomHttpLifecycle(adminUrl) {
  const client = new Client({ connectionString: adminUrl });
  const other = "00000000-0000-4000-8000-000000000004";
  const userId = "00000000-0000-4000-8000-000000000005";
  const actor = {
    tenantId: tenant.toUpperCase(),
    userId,
    role: "tenant_admin",
    subject: "custom-http-admin",
    email: "custom-admin@example.invalid",
    authenticationMethods: ["mfa"],
    authenticatedAt: Math.floor(Date.now() / 1000),
  };
  const privateFields = /secret:|example.invalid|definition|token/i;
  const query = client.query.bind(client);
  const db = {
    async withTenant(id, run) {
      await query("SAVEPOINT request");
      try {
        await query("SELECT set_config('app.tenant_id',$1,true)", [id]);
        await query("SET LOCAL ROLE wasalx_app");
        const result = await run(client);
        // Exercise the same deferred revision checks as a committed tenant request.
        await query(
          "SET CONSTRAINTS ALL IMMEDIATE; SET CONSTRAINTS ALL DEFERRED; RESET ROLE",
        );
        return result;
      } catch (error) {
        await query("ROLLBACK TO SAVEPOINT request");
        throw error;
      } finally {
        await query("RELEASE SAVEPOINT request");
      }
    },
  };
  const one = async (sql, values) => (await query(sql, values)).rows[0];
  await client.connect();
  try {
    await query("BEGIN");
    await query(
      "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,'Synthetic admin')",
      [userId, actor.subject, actor.email],
    );
    for (const id of [other, tenant]) {
      await query("SELECT set_config('app.tenant_id',$1,true)", [id]);
      await query(
        `WITH t AS (
          INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic custom HTTP',$2,'ACTIVE') RETURNING id
        )
        INSERT INTO tenant_memberships(tenant_id,user_id,role,state) SELECT id,$3,'tenant_admin','ACTIVE' FROM t`,
        [id, `custom-http-${id}`, userId],
      );
    }
    await query(
      `WITH channel AS (
        INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name) VALUES($1,'CHAT','Chat') RETURNING id
      ), adapter AS (
        INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
        SELECT $1,id,'custom_http','Custom HTTP','{}' FROM channel RETURNING id,channel_type_id
      ), staged AS (
        INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,provisioning_binding_sha256)
        SELECT $2,$1,channel_type_id,id,'Synthetic',repeat('b',64) FROM adapter RETURNING tenant_id,id
      )
      INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path,state)
      SELECT tenant_id,id,repeat('a',64),'/events','PAUSED' FROM staged`,
      [tenant, connection],
    );

    let version = 1;
    const reject = (promise, status) =>
      assert.rejects(promise, (error) => error.getStatus?.() === status);
    const target = () => ({
      connectionId: connection,
      expectedVersion: version,
    });
    const command = (action, extra = {}, principal = actor) =>
      apply(db, principal, "custom-test", { ...target(), action, ...extra });
    const change = async (...args) => {
      const result = await command(...args);
      assert.equal(result.version, ++version);
      assert.doesNotMatch(JSON.stringify(result), privateFields);
      return result;
    };
    const row = () =>
      one(
        `SELECT c.state,c.version::int,c.active_revision_id,r.configuration,r.capability_snapshot,r.revision_no::int,
      w.state AS route,w.provider_path,c.secret_reference,
      (SELECT count(*)::int FROM messaging_connection_revisions WHERE connection_id=c.id AND state='ACTIVE') AS active_count
      FROM messaging_connections c
      JOIN messaging_webhook_routes w ON w.connection_id=c.id AND w.tenant_id=c.tenant_id
      LEFT JOIN messaging_connection_revisions r ON r.id=c.active_revision_id AND r.tenant_id=c.tenant_id
      WHERE c.id=$1`,
        [connection],
      );
    const create = (configuration = provider()) =>
      createDraft(db, actor, "custom-test", { ...target(), configuration });
    await reject(create(), 404);
    await query(
      "UPDATE messaging_connections SET version=version+1,secret_reference=$2 WHERE id=$1",
      [connection, reference("token")],
    );
    version++;
    const token = reference("token").replace(/3$/, "7");
    const unbound = provider(true, { scheme: "BEARER", token });
    await reject(create(unbound), 409);
    const snapshot = expectedCapabilities(true);
    const inject = (n, config, published = true) => {
      const stored = { schemaVersion: 1, ...config };
      return one(
        `INSERT INTO messaging_connection_revisions(tenant_id,connection_id,revision_no,configuration,capability_snapshot,published_at)
        VALUES($1,$2,$3,$4,$5,CASE WHEN $6 THEN now() END) RETURNING id AS "revisionId"`,
        [tenant, connection, n, stored, snapshot, published],
      );
    };
    // Dedupe mapping and outbound credentials do not authenticate a webhook.
    await query("SAVEPOINT unsigned");
    const starter = provider(false);
    await reject(create(starter), 400);
    const unsigned = await inject(1, starter, false);
    await reject(command("publish", unsigned), 400);
    await query(
      "UPDATE messaging_connection_revisions SET published_at=now() WHERE id=$1",
      [unsigned.revisionId],
    );
    await reject(command("activate", unsigned), 400);
    await query(
      `WITH active AS (
        UPDATE messaging_connection_revisions SET state='ACTIVE',activated_at=now() WHERE id=$1 RETURNING connection_id,id
      ) UPDATE messaging_connections c SET state='PAUSED',active_revision_id=a.id,version=version+1
        FROM active a WHERE c.id=a.connection_id`,
      [unsigned.revisionId],
    );
    const resume = { ...unsigned, expectedVersion: version + 1 };
    await reject(command("activate", resume), 400);
    await query("ROLLBACK TO unsigned");
    const draft = await create();
    assert.equal(draft.version, ++version);
    assert.equal(draft.activeRevisionId, null);
    const firstId = draft.revisionId;
    const first = { revisionId: firstId };
    await reject(create(), 409);
    const denied = (extra) =>
      reject(command("publish", first, { ...actor, ...extra }), 403);
    await denied({ role: "agent" });
    await denied({ authenticationMethods: [] });
    await denied({ subject: "foreign" });
    for (const sql of [
      "UPDATE tenant_memberships SET role='agent' WHERE tenant_id=$1",
      "UPDATE tenant_memberships SET state='SUSPENDED' WHERE tenant_id=$1",
      "UPDATE tenants SET state='SUSPENDED' WHERE id=$1",
    ]) {
      await query("SAVEPOINT stale");
      await query(sql, [tenant]);
      await denied({});
      await query("ROLLBACK TO stale");
    }
    await reject(command("publish", first, { ...actor, tenantId: other }), 404);
    await reject(command("publish", { ...first, expectedVersion: 1 }), 409);
    await reject(command("activate", first), 409);
    const retargeted = provider();
    retargeted.definition.outbound.url = "https://other.invalid/messages";
    const saveDraft = (configuration) => command("draft", { configuration });
    await reject(saveDraft(retargeted), 409);
    await change("publish", first);
    assert.equal((await row()).route, "PAUSED");
    await change("activate", first);
    const active = await row();
    assert.equal(active.route, "ACTIVE");
    assert.equal(active.configuration.schemaVersion, 1);
    assert.deepEqual(active.capability_snapshot, snapshot);
    assert.equal(active.active_revision_id, firstId);
    for (const set of [
      "state='RETIRED',activated_at=NULL",
      "configuration='{}'",
      "capability_snapshot='{}'",
      "published_at=NULL",
    ]) {
      const sql = `UPDATE messaging_connection_revisions SET ${set} WHERE id=$1`;
      const mutate = db.withTenant(tenant, () => query(sql, [firstId]));
      await assert.rejects(mutate, { code: "23514" });
    }
    await reject(saveDraft(retargeted), 409);
    const configuration = provider();
    configuration.definition.inbound.path = "/replacement";
    const { revisionId } = await change("draft", { configuration });
    await change("publish", { revisionId });
    assert.equal((await row()).active_revision_id, firstId);
    // A route conflict is detected after the revision swap. Neither change may survive.
    await query("SAVEPOINT revoked");
    await query(
      "UPDATE messaging_webhook_routes SET version=version+1,state='REVOKED' WHERE connection_id=$1",
      [connection],
    );
    await reject(command("activate", { revisionId }), 409);
    assert.equal((await row()).active_revision_id, firstId);
    assert.equal((await row()).version, version);
    await query("ROLLBACK TO SAVEPOINT revoked");
    await change("activate", { revisionId });
    assert.equal((await row()).provider_path, "/replacement");
    await change("pause");
    assert.equal((await row()).route, "PAUSED");
    const signing = reference("webhook").replace(/3$/, "8");
    const invalid = { field: "webhook", reference: token };
    await reject(command("rotate", invalid), 400);
    await change("rotate", { field: "token", reference: token });
    await reject(saveDraft(retargeted), 409);
    await change("rotate", { field: "webhook", reference: signing });
    await reject(command("rollback", { revisionId: other }), 409);
    const rollback = await change("rollback", first);
    const restored = await row();
    assert.equal(restored.revision_no, 5);
    assert.equal(restored.route, "PAUSED");
    assert.equal(restored.provider_path, "/events");
    assert.equal(restored.secret_reference, token);
    assert.equal(restored.configuration.definition.auth.token, token);
    assert.equal(restored.configuration.webhookSecretRef, signing);
    assert.notEqual(restored.active_revision_id, firstId);
    const original = await one(
      "SELECT configuration FROM messaging_connection_revisions WHERE id=$1",
      [firstId],
    );
    assert.deepEqual(original.configuration, active.configuration);
    await change("activate", { revisionId: rollback.revisionId });
    const resumed = await row();
    assert.equal(resumed.route, "ACTIVE");
    assert.equal(resumed.active_count, 1);
    const oauth = provider(true, {
      scheme: "OAUTH2_CLIENT_CREDENTIALS",
      clientId: reference("clientId"),
      clientSecret: reference("clientSecret"),
      tokenUrl: "https://example.invalid/issuer",
    });
    await change("draft", { configuration: oauth });
    oauth.definition.auth.tokenUrl += "/changed";
    await reject(saveDraft(oauth), 409);
    // A previously imported published draft must pass the same checks on load.
    const imported = await inject(7, retargeted);
    await reject(command("activate", imported), 409);
    const old = { field: "token", reference: reference("token") };
    await reject(command("rotate", old), 409);
    retargeted.definition.auth.token = token;
    await inject(8, retargeted);
    await reject(command("rollback", first), 409);
    assert.equal((await row()).active_revision_id, resumed.active_revision_id);
    const { rows: events } = await query(
      "SELECT action,previous_value,new_value FROM audit_events WHERE tenant_id=$1 AND request_id='custom-test' AND actor_id=$2",
      [tenant, userId],
    );
    assert.equal(events.length, version - 2);
    assert.doesNotMatch(JSON.stringify(events), privateFields);
    const sql =
      "SELECT id FROM messaging_connection_revisions WHERE connection_id=$1";
    const foreign = await db.withTenant(other, () => one(sql, [connection]));
    assert.equal(foreign, undefined);
  } finally {
    await query("ROLLBACK");
    await client.end();
  }
}
