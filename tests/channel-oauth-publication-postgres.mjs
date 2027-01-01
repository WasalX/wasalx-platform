import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { reserveMessagingProviderIdentity } from "../services/control-api/dist/messaging-provider-identity.js";
import { withProvisioningBinding } from "../services/control-api/dist/messaging-provisioning.js";
import { publicationFixture } from "./support/channel-publication.fixture.mjs";

export async function verifyChannelPublication(db, actor, other, receipt) {
  const { tenantId, connectionId, version, provider } = receipt;
  const { options, publication, start, proof } = publicationFixture(
    actor,
    receipt,
    Date.now(),
  );
  const { requestId } = options;
  const { identity, refs, oauth } = publication;
  const rows = (sql) => db.rows(tenantId, sql, [connectionId]);
  const reserved = (database, work) =>
    withProvisioningBinding(
      database,
      actor,
      requestId,
      { connectionId, provider, expectedVersion: version - 1 },
      true,
      work,
    );
  const reserve = () =>
    reserved(db, (client) =>
      reserveMessagingProviderIdentity(
        client,
        {
          tenantId,
          connectionId,
          connectionVersion: String(version),
          revisionId: null,
        },
        identity,
        { action: "BIND" },
      ),
    );
  // Synthetic credential and route ports on real provisioning locks. No provider I/O.
  options.adoptMessagingCredentials = (
    db,
    _actor,
    _request,
    _target,
    _stage,
    activate,
  ) => reserved(db, (client) => activate(client, refs));
  options.routeTokenHash = randomBytes(32).toString("hex");
  options.bindRoute = async (client, binding, hash) => {
    const route = await client.query(
      `INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path)
       VALUES ($1,$2,$3,$4)`,
      [binding.tenantId, binding.connectionId, hash, binding.provider],
    );
    return route.rowCount === 1;
  };
  let revoke = true;
  options.inspectMessagingWebhookRoute = async (client, binding) => {
    const {
      rows: [row],
    } = await client.query(
      `SELECT id,version,route_token_hash FROM messaging_webhook_routes
        WHERE connection_id=$1 AND state='ACTIVE'`,
      [connectionId],
    );
    if (revoke) proof.subscriptionDigest = "f".repeat(64);
    return {
      context: { ...binding, routeId: row.id, routeVersion: row.version },
      routeTokenHash: row.route_token_hash,
    };
  };
  await assert.rejects(start(db), /installation is unavailable/u);
  const initial = await reserve();
  assert.equal(initial.status, "STARTED");
  await assert.rejects(start(db), /installation is unavailable/u);
  options.claimId = initial.claimId;
  await assert.rejects(start(db), /publication unavailable/u);
  assert.equal(proof.subscriptionDigest, "f".repeat(64));
  assert.deepEqual(await reserve(), {
    claimId: initial.claimId,
    status: "PENDING",
  });
  assert.deepEqual(
    await rows(
      `SELECT version,state,secret_reference,active_revision_id,
       EXISTS(SELECT FROM messaging_connection_revisions WHERE connection_id=$1) AS published,
       EXISTS(SELECT FROM messaging_webhook_routes WHERE connection_id=$1) AS routed,
       EXISTS(SELECT FROM audit_events WHERE target_id=$1::uuid::text
         AND action='messaging.connection.activated') AS audited
       FROM messaging_connections WHERE id=$1`,
    ),
    [
      {
        version: "2",
        state: "PROVISIONING",
        secret_reference: null,
        active_revision_id: null,
        published: false,
        routed: false,
        audited: false,
      },
    ],
  );
  revoke = false;
  await start(db);
  const [active] = await rows(
    `SELECT c.version,r.configuration,r.capability_snapshot FROM messaging_connections c
       JOIN messaging_connection_revisions r ON r.id=c.active_revision_id AND r.connection_id=c.id
       WHERE c.id=$1 AND c.state='WORKING' AND r.state='ACTIVE' AND r.published_at IS NOT NULL`,
  );
  assert.equal(active.version, "3");
  assert.equal(
    (
      await rows(
        "SELECT 1 FROM audit_events WHERE target_id=$1 AND action='messaging.connection.activated'",
      )
    ).length,
    1,
  );
  assert.deepEqual(active.configuration, {
    oauth,
    claimId: initial.claimId,
    routeTokenHash: options.routeTokenHash,
    subscriptionDigest: proof.subscriptionDigest,
  });
  assert.deepEqual(active.capability_snapshot, proof.capabilities);
  assert.deepEqual(
    await db.rows(
      other.tenantId,
      "SELECT id FROM messaging_connection_revisions WHERE connection_id=$1",
      [connectionId],
    ),
    [],
  );
  await assert.rejects(
    rows(
      "UPDATE messaging_connection_revisions SET configuration='{}' WHERE connection_id=$1",
    ),
    { code: "23514" },
  );
  await assert.rejects(start(db), /setup changed/u);
}
