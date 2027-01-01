import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { resolveActiveMessagingWebhookRoute } from "../services/control-api/dist/messaging-webhook-routes.js";
import { WebChatActivationController } from "../services/control-api/dist/web-chat-activation.controller.js";

export async function verifyWebChatActivation({
  db,
  owner,
  peer,
  other,
  stage,
  rows,
}) {
  const writes = [];
  const reads = [];
  const signingKey = randomBytes(32).toString("base64url");
  let siteKey;
  const controller = new WebChatActivationController(
    db,
    {
      async storeMessagingCredential(reference, value) {
        writes.push({ reference, value });
      },
    },
    {
      async resolveHmac(reference, scope) {
        reads.push({ reference, scope });
        if (siteKey === undefined) throw new Error(reference + signingKey);
        return siteKey;
      },
    },
  );
  const id = randomUUID();
  const policy = {
    allowedOrigins: ["https://shop.example.test"],
    allowAnonymous: true,
    publicBrand: { name: "Shop", welcome: "مرحبًا" },
  };
  const activate = (principal, staged, change = {}) =>
    controller.activate(
      { principal, id },
      {
        connectionId: staged.connectionId,
        expectedVersion: staged.version,
        ...policy,
        ...change,
      },
    );
  const conflict = (error) => error.getStatus?.() === 409;
  const stale = await stage(owner, "web-chat");
  await rows(
    `INSERT INTO messaging_webhook_routes
       (tenant_id,connection_id,route_token_hash,provider_path,state)
     VALUES ($1,$2,repeat('c',64),'web-chat','REVOKED')`,
    [owner.tenantId, stale.connectionId],
  );
  await assert.rejects(activate(owner, stale), conflict);
  await assert.rejects(activate(owner, await stage(owner)), conflict);
  const staged = await stage(peer, "web-chat");
  const { connectionId } = staged;
  await assert.rejects(
    activate(other, staged, { allowAnonymous: false }),
    conflict,
  );
  await assert.rejects(activate(owner, staged), conflict);
  await assert.rejects(
    activate(peer, staged, { expectedVersion: staged.version + 1 }),
    conflict,
  );
  await assert.rejects(
    activate({ ...peer, authenticationMethods: [] }, staged),
    (error) => error.getStatus?.() === 403,
  );
  assert.equal(writes.length, 0);

  const receipt = await activate(peer, staged);
  assert.deepEqual(reads, []);
  await assert.rejects(activate(peer, staged), conflict);
  assert.equal(writes.length, 1);
  const [{ reference, value }] = writes;
  const prefix = `secret://${peer.tenantId}/connections/${connectionId}/web-chat/`;
  assert.ok(reference.startsWith(prefix));
  assert.match(
    reference.slice(prefix.length),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  assert.deepEqual(Object.keys(value), ["hmacKey"]);
  assert.match(value.hmacKey, /^[a-zA-Z0-9_-]{43}$/u);
  const { widgetId } = receipt;
  assert.match(widgetId, /^[a-zA-Z0-9_-]{43}$/u);
  assert.notEqual(widgetId, value.hmacKey);
  assert.deepEqual(receipt, {
    connectionId,
    version: staged.version + 2,
    widgetId,
  });

  const digest = createHash("sha256").update(widgetId).digest("hex");
  const resolve = () =>
    db.withTenant(peer.tenantId, (client) =>
      resolveActiveMessagingWebhookRoute(client, "web-chat", digest),
    );
  const binding = await resolve();
  assert.equal(binding.tenantId, peer.tenantId);
  assert.equal(binding.connectionId, connectionId);
  assert.equal(binding.connectionVersion, String(receipt.version));
  assert.equal(binding.channelType, "WEB_CHAT");
  assert.deepEqual(
    await rows(
      `SELECT r.configuration,r.capability_snapshot,r.created_by,
              c.secret_reference,c.provider_connection_id,s.state
         FROM messaging_connections c
         JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id
          AND r.connection_id=c.id AND r.id=c.active_revision_id
         JOIN messaging_credential_stages s ON s.tenant_id=c.tenant_id AND s.owner_id=c.id
        WHERE c.id=$1 AND r.id=$2 AND r.published_at IS NOT NULL
          AND c.provisioning_binding_sha256 IS NULL`,
      [connectionId, binding.revisionId],
    ),
    [
      {
        configuration: { ...policy, sessionTtlSeconds: 1800 },
        capability_snapshot: providerCapabilities["web-chat"],
        created_by: peer.userId,
        secret_reference: reference,
        provider_connection_id: connectionId,
        state: "BOUND",
      },
    ],
  );
  const audit = await rows("SELECT * FROM audit_events WHERE request_id=$1", [
    id,
  ]);
  assert.ok(audit.some((event) => event.target_id === binding.routeId));
  const activation = audit.find(
    (event) => event.action === "messaging.connection.activated",
  );
  assert.equal(activation.actor_id, peer.userId);
  assert.deepEqual(activation.new_value, {
    provider: "web-chat",
    channelType: "WEB_CHAT",
    revisionId: binding.revisionId,
    connectionVersion: binding.connectionVersion,
  });
  for (const hidden of [
    reference,
    value.hmacKey,
    widgetId,
    policy.allowedOrigins[0],
  ])
    assert.equal(JSON.stringify(audit).includes(hidden), false);

  await rows("UPDATE messaging_connections SET version=version+1 WHERE id=$1", [
    connectionId,
  ]);
  assert.equal(await resolve(), null);

  for (const badKey of [
    undefined,
    signingKey.slice(1),
    signingKey.slice(0, 42) + "!",
  ]) {
    siteKey = badKey;
    const broken = await stage(owner, "web-chat");
    await assert.rejects(
      activate(owner, broken, { allowAnonymous: false }),
      (error) =>
        error.getStatus?.() === 503 &&
        !JSON.stringify(error).includes(signingKey) &&
        !JSON.stringify(error).includes("secret://"),
    );
    assert.equal(writes.length, 1);
    assert.deepEqual(
      await rows(
        "SELECT state,secret_reference,active_revision_id FROM messaging_connections WHERE id=$1",
        [broken.connectionId],
      ),
      [
        {
          state: "PROVISIONING",
          secret_reference: null,
          active_revision_id: null,
        },
      ],
    );
  }
  siteKey = signingKey;
  const signed = await stage(owner, "web-chat");
  const second = await activate(owner, signed, {
    publicBrand: { name: "  متجر  " },
    allowAnonymous: false,
    sessionTtlSeconds: 600,
  });
  assert.notEqual(second.widgetId, widgetId);
  const source = `secret://tenants/${owner.tenantId}/web-chat/${signed.connectionId}/site-signing`;
  assert.deepEqual(reads.at(-1), {
    reference: source,
    scope: { kind: "exact", expectedReference: source },
  });
  assert.equal(writes[1].value.hmacKey === signingKey, true);
  assert.notEqual(writes[1].reference, source);
  const signedAudit = await rows(
    "SELECT * FROM audit_events WHERE request_id=$1",
    [id],
  );
  for (const hidden of [signingKey, source, writes[1].reference])
    assert.equal(JSON.stringify([signedAudit, second]).includes(hidden), false);
  assert.deepEqual(
    await rows(
      "SELECT configuration FROM messaging_connection_revisions WHERE connection_id=$1",
      [signed.connectionId],
    ),
    [
      {
        configuration: {
          allowedOrigins: policy.allowedOrigins,
          allowAnonymous: false,
          publicBrand: { name: "متجر" },
          sessionTtlSeconds: 600,
        },
      },
    ],
  );
}
