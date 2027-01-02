import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { MessagingConnectionsController } from "../services/control-api/dist/messaging-connections.controller.js";
import { channelCapabilitiesForProvider } from "../packages/core/dist/messaging-contract.js";
import { pollFor } from "./support/poll-for.mjs";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

async function workspace(admin) {
  const tenantId = randomUUID(),
    userId = randomUUID(),
    email = `${userId}@example.invalid`;
  await admin.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Synthetic mapping',$2,'ACTIVE')",
    [tenantId, `mapping-${tenantId}`],
  );
  await admin.query(
    "INSERT INTO users(id,oidc_subject,email,display_name) VALUES ($1,$2,$3,'Synthetic mapping user')",
    [userId, userId, email],
  );
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      "INSERT INTO tenant_settings(tenant_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [tenantId],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES ($1,$2,'tenant_owner','ACTIVE')",
      [tenantId, userId],
    );
  });
  return {
    id: randomUUID(),
    principal: {
      tenantId,
      userId,
      email,
      subject: userId,
      role: "tenant_owner",
      authenticationMethods: ["mfa"],
      authenticatedAt: Math.floor(Date.now() / 1000),
    },
  };
}

async function legacy(admin, tenantId, provider) {
  const id = randomUUID(),
    session = randomUUID(),
    waha = provider === "waha";
  const remote = waha ? `wx_${session}` : "15550009831";
  const reference = `secret://${tenantId}/connections/${id}/${waha ? "webhook" : "meta"}`;
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
       VALUES ($1,$2,$3,$4,$5,'WORKING',$6)`,
      [
        id,
        tenantId,
        `Synthetic ${provider} mapping`,
        provider.toUpperCase(),
        waha ? "GOWS" : "CLOUD_API",
        waha ? "secret://platform/synthetic-waha" : reference,
      ],
    );
    await admin.query(
      `INSERT INTO provider_sessions(id,tenant_id,connection_id,opaque_session_id,state,session_storage_reference,ownership_state,provider_state_data)
       VALUES ($1,$2,$3,$4,'WORKING',$5,'ACTIVE',$6)`,
      [
        session,
        tenantId,
        id,
        remote,
        waha
          ? `waha-session://${session}`
          : `meta-cloud://987654321098765/${remote}`,
        waha ? {} : { wabaId: "987654321098765" },
      ],
    );
    await admin.query(
      `INSERT INTO webhook_routes(tenant_id,connection_id,provider,route_token_sha256,external_key,hmac_secret_reference,state)
       VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE')`,
      [
        tenantId,
        id,
        provider.toUpperCase(),
        waha ? createHash("sha256").update(id).digest("hex") : null,
        waha ? null : remote,
        waha ? reference : "secret://platform/meta-webhook",
      ],
    );
  });
  return {
    body: { provider, legacyConnectionId: id, configuration: {} },
    session,
    reference,
  };
}

const status = (code) => (error) => error.getStatus?.() === code;

export async function verifyMessagingConnections(adminUrl, appUrl) {
  const admin = new Client({ connectionString: adminUrl });
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = appUrl;
  const database = new DatabaseService();
  if (previous === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previous;
  const api = new MessagingConnectionsController(database);
  await admin.connect();
  try {
    const owner = await workspace(admin),
      other = await workspace(admin);
    const { tenantId, userId } = owner.principal;
    const waha = await legacy(admin, tenantId, "waha"),
      meta = await legacy(admin, tenantId, "meta");
    const mutate = (sql, values) =>
      withFixtureTenant(admin, tenantId, () => admin.query(sql, values));
    const rows = (sql, params = []) => database.rows(tenantId, sql, params);
    await assert.rejects(api.onboard(other, waha.body), status(404));
    await assert.rejects(
      api.onboard(owner, { ...waha.body, provider: "meta" }),
      status(404),
    );
    for (const change of [
      { authenticationMethods: [] },
      { userId: other.principal.userId },
    ]) {
      const request = {
        ...owner,
        principal: { ...owner.principal, ...change },
      };
      await assert.rejects(api.onboard(request, waha.body), status(403));
    }

    const draft = await api.onboard(owner, waha.body);
    assert.deepEqual(draft, {
      id: draft.id,
      revisionId: draft.revisionId,
      state: "PROVISIONING",
      version: 1,
    });
    await assert.rejects(api.onboard(owner, waha.body), status(409));
    const second = await api.onboard(owner, meta.body);
    assert.deepEqual(await api.list(other, {}), {
      items: [],
      next_cursor: null,
    });
    // Internal provisioning rows must stay outside the legacy API.
    const staged = await mutate(
      `INSERT INTO messaging_connections
        (tenant_id,channel_type_id,provider_adapter_id,name,provisioning_binding_sha256)
        SELECT tenant_id,channel_type_id,provider_adapter_id,'Staged',repeat('a',64)
        FROM messaging_connections WHERE tenant_id=$1 AND id=$2 RETURNING id`,
      [tenantId, draft.id],
    );
    assert.equal(staged.rowCount, 1);
    const first = await api.list(owner, { limit: "1" });
    const last = await api.list(owner, {
      limit: "1",
      cursor: first.next_cursor,
    });
    assert.equal(first.next_cursor, first.items[0].id);
    assert.equal(last.next_cursor, null);
    assert.deepEqual(
      [first.items[0].id, last.items[0].id],
      [draft.id, second.id].sort(),
    );
    assert.doesNotMatch(
      JSON.stringify([first, last]),
      /secret|configuration|Synthetic|capability/iu,
    );

    const activate = (request, receipt, overrides = {}) =>
      api.activate(request, receipt.id, {
        expectedVersion: receipt.version,
        revisionId: receipt.revisionId,
        ...overrides,
      });
    await assert.rejects(activate(other, draft), status(409));
    await assert.rejects(
      activate(owner, draft, { revisionId: second.revisionId }),
      status(409),
    );
    await assert.rejects(
      activate(owner, draft, { expectedVersion: 2 }),
      status(409),
    );
    const updateAdapter = (capabilities, schema) =>
      mutate(
        `UPDATE messaging_provider_adapters
            SET capability_snapshot=$2,configuration_schema=$3,version=version+1
          WHERE tenant_id=$1 AND provider_key='waha'`,
        [tenantId, capabilities, schema],
      );
    const capabilities = channelCapabilitiesForProvider("waha");
    await updateAdapter({}, {});
    await assert.rejects(activate(owner, draft), status(409));
    await updateAdapter(capabilities, { additionalProperties: true });
    await assert.rejects(activate(owner, draft), status(409));
    await updateAdapter(capabilities, {});
    await mutate(
      "UPDATE messaging_channel_types SET state='RETIRED',version=version+1 WHERE tenant_id=$1",
      [tenantId],
    );
    await assert.rejects(activate(owner, draft), status(409));
    await mutate(
      "UPDATE messaging_channel_types SET state='ACTIVE',version=version+1 WHERE tenant_id=$1",
      [tenantId],
    );
    await mutate(
      "UPDATE messaging_connections SET secret_reference=$2,version=version+1 WHERE id=$1",
      [
        second.id,
        `secret://${other.principal.tenantId}/connections/${meta.body.legacyConnectionId}/meta`,
      ],
    );
    await assert.rejects(
      activate(owner, second, { expectedVersion: 2 }),
      status(409),
    );
    await mutate(
      "UPDATE messaging_connections SET secret_reference=$2,version=version+1 WHERE id=$1",
      [second.id, meta.reference],
    );
    await mutate(
      "UPDATE webhook_routes SET state='PAUSED' WHERE connection_id=$1",
      [waha.body.legacyConnectionId],
    );
    await assert.rejects(activate(owner, draft), status(404));
    await mutate(
      "UPDATE webhook_routes SET state='ACTIVE' WHERE connection_id=$1",
      [waha.body.legacyConnectionId],
    );
    assert.equal(
      (
        await rows(
          "SELECT id FROM messaging_connection_revisions WHERE state='ACTIVE'",
        )
      ).length,
      0,
    );

    const attempts = await Promise.allSettled([
      activate(owner, draft),
      activate(owner, draft),
    ]);
    assert.equal(
      attempts.filter((item) => item.status === "fulfilled").length,
      1,
    );
    assert.equal(
      attempts.find((item) => item.status === "rejected").reason.getStatus(),
      409,
    );
    await assert.rejects(
      activate(owner, draft, { expectedVersion: 2 }),
      status(409),
    );
    const active = await activate(owner, second, { expectedVersion: 3 });
    assert.deepEqual(active, { ...second, state: "WORKING", version: 4 });
    for (const [receipt, source] of [
      [draft, waha],
      [second, meta],
    ]) {
      const result = await rows(
        `SELECT c.secret_reference,c.state,r.id,r.created_by,r.configuration,r.capability_snapshot
           FROM messaging_connections c JOIN messaging_connection_revisions r
             ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
          WHERE c.id=$1 AND r.state='ACTIVE' AND r.activated_at IS NOT NULL`,
        [receipt.id],
      );
      assert.deepEqual(result, [
        {
          secret_reference: source.reference,
          state: "WORKING",
          id: receipt.revisionId,
          created_by: userId,
          configuration: {
            legacyConnectionId: source.body.legacyConnectionId,
            providerSessionId: source.session,
            configuration: {},
          },
          capability_snapshot: channelCapabilitiesForProvider(
            source.body.provider,
          ),
        },
      ]);
    }
    assert.deepEqual(await rows("SELECT id FROM messaging_webhook_routes"), []);
    await assert.rejects(
      rows(
        "UPDATE messaging_connection_revisions SET state='RETIRED',activated_at=NULL WHERE id=$1",
        [draft.revisionId],
      ),
      (error) => error.code === "23514",
    );
    const audit = await rows(
      "SELECT action,actor_id,request_id,new_value FROM audit_events WHERE action LIKE 'messaging.%' AND request_id=$1",
      [owner.id],
    );
    assert.equal(
      audit.filter((row) => row.action === "messaging.connection.activated")
        .length,
      2,
    );
    assert.equal(
      audit.filter((row) => row.action === "messaging.connection.onboarded")
        .length,
      2,
    );
    assert.ok(audit.every((row) => row.actor_id === userId));
    assert.doesNotMatch(
      JSON.stringify(audit),
      /secret|configuration|Synthetic|capability/iu,
    );
    // The inserted child holds KEY SHARE on the parent. Commit only after
    // the real activation transaction has reached its conflicting row lock.
    for (const insert of [
      `INSERT INTO messaging_connection_revisions
         (tenant_id,connection_id,revision_no,capability_snapshot)
       VALUES ($1,$2,2,'{}')`,
      `INSERT INTO messaging_webhook_routes
         (tenant_id,connection_id,route_token_hash,provider_path,state)
       VALUES ($1,$2,repeat('a',64),'waha','PAUSED')`,
    ]) {
      const source = await legacy(admin, tenantId, "waha");
      const mapping = await api.onboard(owner, source.body);
      let pending;
      await withFixtureTenant(admin, tenantId, async () => {
        await admin.query(insert, [tenantId, mapping.id]);
        pending = Promise.allSettled([activate(owner, mapping)]);
        await pollFor(
          async () => {
            await admin.query("SELECT pg_stat_clear_snapshot()");
            const wait = await admin.query(
              `SELECT FROM pg_stat_activity WHERE datname=current_database()
               AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
               AND wait_event_type='Lock' AND query LIKE '%FROM messaging_connections%'`,
            );
            return wait.rowCount === 1;
          },
          "Activation must wait for the child insert",
          10_000,
          25,
        );
      });
      const [result] = await pending;
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.getStatus(), 409);
      assert.deepEqual(
        await rows(
          `SELECT c.state,c.active_revision_id,c.version,r.state AS revision,r.activated_at
             FROM messaging_connections c JOIN messaging_connection_revisions r
               ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
            WHERE c.id=$1 AND r.id=$2`,
          [mapping.id, mapping.revisionId],
        ),
        [
          {
            state: "PROVISIONING",
            active_revision_id: null,
            version: "1",
            revision: "DRAFT",
            activated_at: null,
          },
        ],
      );
    }
    return { activated: 2 };
  } finally {
    await Promise.all([database.onModuleDestroy(), admin.end()]);
  }
}
