import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  bindRoute,
  inspectMessagingWebhookRoute,
  preissueMessagingWebhookRoute,
  resolveActiveMessagingWebhookRoute,
  withMessagingWebhookAdoption,
} from "../services/control-api/dist/messaging-webhook-routes.js";
import {
  confirmMessagingProviderIdentity,
  reserveMessagingProviderIdentity,
} from "../services/control-api/dist/messaging-provider-identity.js";
import { withProvisioningBinding } from "../services/control-api/dist/messaging-provisioning.js";
import { accountIdentity } from "./messaging-account-fixture.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const denied = (work) => assert.rejects(work, (e) => e.getStatus?.() === 409);

export async function verifyWebhookAdoption(db, actor, other, receipt) {
  const { tenantId, connectionId, provider, channelType, version } = receipt;
  const requestId = randomUUID();
  const reservation = { provider, connectionId, expectedVersion: version };
  const reserved = (work) =>
    withProvisioningBinding(
      db,
      actor,
      requestId,
      { ...reservation, expectedVersion: version - 1 },
      true,
      work,
    );
  const owner = {
    tenantId,
    connectionId,
    connectionVersion: String(version),
    revisionId: null,
  };
  const linkedId = "17895555551",
    appId = "4554";
  const identity = accountIdentity(owner, provider, linkedId, appId);
  identity.registration.actorId = actor.userId;
  const intent = { action: "BIND" };
  const { claimId } = await reserved((c) =>
    reserveMessagingProviderIdentity(c, owner, identity, intent),
  );
  const issue = (a, id) =>
    preissueMessagingWebhookRoute(db, a, requestId, reservation, id);
  await denied(issue(other, claimId));
  await denied(issue(actor, randomUUID()));
  const { routeToken, routeTokenHash } = await issue(actor, claimId);
  assert.equal(hash(routeToken), routeTokenHash);
  await denied(issue(actor, claimId));
  const resolve = () =>
    db.withTenant(tenantId, (c) =>
      resolveActiveMessagingWebhookRoute(c, provider, routeTokenHash),
    );
  assert.equal(await resolve(), null);
  const x = provider === "x";
  const oauth = {
    provider,
    registrationVersion: version,
    registrationDigest: identity.registration.revisionId,
    approvalId: identity.apps.accountProof(identity.registration, linkedId)
      .approvalId,
    primaryId: randomUUID(),
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    ...(x
      ? {
          accountId: linkedId,
          clientId: "synthetic",
          mode: "confidential",
          scopes: ["dm.read", "tweet.read", "users.read"],
        }
      : {
          businessId: linkedId,
          appId,
          refreshId: randomUUID(),
          hasAdvancedAccess: true,
          scope:
            "message.list.manage,message.list.read,message.list.send,user.account.type",
          refreshTokenExpiresAtMs: Number.MAX_SAFE_INTEGER,
        }),
  };
  const prefix = `secret://${tenantId}/connections/${connectionId}/${provider}/`;
  const refs = Object.freeze({
    primary: prefix + oauth.primaryId,
    ...(!x && { refresh: prefix + oauth.refreshId }),
  });
  // Use the real authorized reservation and PostgreSQL locks. No secret service
  // or provider in this scenario. The adopter normally supplies the frozen refs.
  const adopt = withMessagingWebhookAdoption(
    (_db, _actor, _request, _reservation, _stage, activate) =>
      reserved((c) => activate(c, refs)),
  );
  const attempt = (mode) =>
    adopt(db, actor, requestId, reservation, randomUUID(), async (c) => {
      if (mode !== "pending")
        await confirmMessagingProviderIdentity(
          c,
          owner,
          identity,
          intent,
          claimId,
        );
      const tokenHash =
        mode === "substitute" ? hash("substitute") : routeTokenHash;
      const configuration = {
        oauth: mode === "foreign app" ? { ...oauth, appId: "4444" } : oauth,
        claimId: mode === "other claim" ? randomUUID() : claimId,
        routeTokenHash: tokenHash,
        subscriptionDigest: hash("synthetic evidence"),
        ...(x && { zammadHandoff: { groupId: "17" } }),
      };
      const revisionId = randomUUID();
      await c.query(
        `INSERT INTO messaging_connection_revisions
        (tenant_id,connection_id,id,revision_no,configuration,capability_snapshot,created_by,published_at)
        VALUES ($1,$2,$3,1,$4,'{}',$5,clock_timestamp())`,
        [tenantId, connectionId, revisionId, configuration, actor.userId],
      );
      await c.query(
        `UPDATE messaging_connections SET state='WORKING',version=version+1,active_revision_id=$3,
         secret_reference=$4,provider_connection_id=$5,provisioning_binding_sha256=NULL
       WHERE tenant_id=$1 AND id=$2`,
        [tenantId, connectionId, revisionId, refs.primary, linkedId],
      );
      await c.query(
        "UPDATE messaging_connection_revisions SET state='ACTIVE',activated_at=clock_timestamp() WHERE id=$1",
        [revisionId],
      );
      const binding = {
        tenantId,
        connectionId,
        revisionId,
        channelType,
        provider,
        connectionVersion: String(version + 1),
      };
      const ok = await bindRoute(c, binding, tokenHash);
      if (mode !== "publish" && mode !== "rollback") {
        assert.equal(ok, false);
        throw new Error("denied as expected");
      }
      assert.equal(ok, true);
      assert.equal(await bindRoute(c, binding, tokenHash), false);
      const inspected = await inspectMessagingWebhookRoute(c, binding);
      assert.deepEqual(inspected, {
        routeTokenHash,
        context: {
          ...binding,
          routeId: inspected.context.routeId,
          routeVersion: "1",
        },
      });
      if (mode === "rollback") throw new Error("approval changed");
    });
  for (const mode of [
    "pending",
    "other claim",
    "substitute",
    ...(!x ? ["foreign app"] : []),
  ])
    await assert.rejects(attempt(mode), /denied as expected/u);
  await assert.rejects(attempt("rollback"), /approval changed/u);
  assert.equal(await resolve(), null);
  await attempt("publish");
  const context = await resolve();
  assert.equal(context.connectionId, connectionId);
  await db.withTenant(other.tenantId, async (c) => {
    assert.equal(await inspectMessagingWebhookRoute(c, context), null);
    const digest = hash(
      JSON.stringify(x ? [provider, linkedId] : [provider, appId, linkedId]),
    );
    const { rows } = await c.query(
      "SELECT app.lock_confirmed_messaging_identity($1,$2,$3,$4,$5,$6) AS owned",
      [tenantId, connectionId, String(version), provider, digest, claimId],
    );
    assert.equal(rows[0].owned, false);
  });
  await denied(attempt("publish"));
}
