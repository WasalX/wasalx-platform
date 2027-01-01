import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { createSmsOptOutClassifier } from "../packages/core/dist/sms.js";
import { SmsActivationController } from "../services/control-api/dist/sms-activation.controller.js";
import { smsFixture } from "./messaging-provisioning-sms-fixture.mjs";

const denied = (status) => (error) =>
  error.getStatus?.() === status &&
  !/synthetic-|secret:|1202555/u.test(JSON.stringify(error));

export async function verifySmsActivation({ db, owner, peer, other, stage }) {
  const { tenantId, userId } = owner;
  const rows = (sql, id) => db.rows(tenantId, sql, [id]);
  async function setup(provider = "vonage-sms") {
    const staged = await stage(owner, provider);
    const f = smsFixture(tenantId, staged);
    const api = new SmsActivationController(db, f.writer, f.secrets, f.runtime);
    const id = randomUUID();
    return {
      ...f,
      id,
      connectionId: staged.connectionId,
      activate: (principal = owner) =>
        api.activate({ id, query: {}, principal }, f.body),
    };
  }
  const audit = (id) =>
    rows(
      `SELECT actor_id,request_id,new_value FROM audit_events
     WHERE target_id=$1 AND action='messaging.connection.activated'`,
      id,
    );

  for (const provider of ["twilio-sms", "vonage-sms", "unifonic-sms"]) {
    const f = await setup(provider);
    const { connectionId } = f;
    await assert.rejects(f.activate(peer), denied(409));
    await assert.rejects(f.activate(other), denied(409));
    await assert.rejects(
      f.activate({ ...owner, authenticationMethods: [] }),
      denied(403),
    );
    assert.deepEqual(f.reads, []);
    assert.deepEqual(await f.activate(), {
      connectionId,
      version: 3,
      state: "ACTIVE",
    });
    await assert.rejects(f.activate(), denied(409));
    assert.deepEqual(f.reads, [
      { tenantId, connectionId },
      { tenantId, connectionId },
    ]);
    assert.equal(f.writes.length, 1);

    assert.equal(f.callbacks.length, 1);
    const registration = f.callbacks[0];
    assert.equal(registration.actorId, userId);
    if (provider === "twilio-sms") {
      assert.equal(f.writes[0].claim.id, registration.stageId);
      assert.deepEqual(f.writes[0].value, {
        ...f.body.credentials,
        routeToken: registration.routeToken,
      });
    } else {
      assert.equal(f.writes[0].claim, undefined);
      assert.deepEqual(f.writes[0].value, f.body.credentials);
    }
    assert.equal(
      JSON.stringify(registration).includes(registration.routeToken),
      false,
    );
    const active = await rows(
      `SELECT c.state,c.version,c.secret_reference,r.id,r.configuration,r.capability_snapshot,
      r.created_by,r.state AS revision,r.published_at IS NOT NULL AS published,s.state AS credential,s.id AS stage,
      w.id AS route,w.route_token_hash,w.provider_key
      FROM messaging_connections c JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id
       AND r.id=c.active_revision_id AND r.connection_id=c.id
      JOIN messaging_credential_stages s ON s.tenant_id=c.tenant_id AND s.owner_id=c.id AND s.connection_version=c.version-1
      JOIN messaging_webhook_routes w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id
       AND w.revision_id=r.id AND w.connection_version=c.version AND w.state='ACTIVE'
      WHERE c.id=$1 AND c.provisioning_binding_sha256 IS NULL`,
      connectionId,
    );
    assert.equal(active.length, 1);
    const [row] = active;
    assert.equal(row.state, "WORKING");
    assert.equal(row.version, "3");
    assert.equal(row.revision, "ACTIVE");
    assert.equal(row.created_by, userId);
    assert.equal(row.published, true);
    assert.equal(row.credential, "BOUND");
    assert.equal(row.secret_reference, f.writes[0].reference);
    assert.equal(row.stage, registration.stageId);
    assert.equal(row.stage, row.configuration.stageId);
    assert.equal(row.provider_key, provider);
    assert.deepEqual(row.capability_snapshot, providerCapabilities[provider]);
    assert.equal(
      row.route_token_hash,
      createHash("sha256").update(registration.routeToken).digest("hex"),
    );
    const publication = {
      provider,
      channelType: "SMS",
      revisionId: row.id,
      connectionVersion: "3",
    };
    assert.deepEqual(registration.context, {
      ...publication,
      tenantId,
      connectionId,
      routeId: row.route,
      routeVersion: "1",
    });
    const events = await audit(connectionId);
    assert.deepEqual(events, [
      { actor_id: userId, request_id: f.id, new_value: publication },
    ]);
    for (const secret of [
      ...Object.values(f.body.credentials),
      registration.routeToken,
    ])
      assert.equal(
        JSON.stringify([row.configuration, events]).includes(secret),
        false,
      );
    assert.equal(row.configuration.sender, f.body.configuration.sender);
    if (provider === "vonage-sms") {
      const classify = createSmsOptOutClassifier(
        row.configuration.additionalOptOutKeywords,
      );
      for (const word of ["STOP", "توقف", "أوقف"])
        assert.equal(classify(word), "OPT_OUT");
    }
    assert.deepEqual(
      await db.rows(
        other.tenantId,
        "SELECT id FROM messaging_connections WHERE id=$1",
        [connectionId],
      ),
      [],
    );
  }

  // These failures occur after publication inside the transaction. The committed
  // READY stage remains available to the existing expiry cleanup only.
  for (const failure of [
    "callback",
    "revoked",
    "rotation",
    "version",
    "credential",
    "route",
  ]) {
    const f = await setup();
    const bind = f.runtime.bindCallback;
    f.runtime.bindCallback = async (client, registration) => {
      await bind(client, registration);
      if (failure === "callback") return false;
      if (failure === "route") {
        await client.query(
          "UPDATE messaging_webhook_routes SET state='REVOKED',version=version+1 WHERE id=$1",
          [registration.context.routeId],
        );
      }
      if (failure === "rotation") f.approval.revision = randomUUID();
      if (failure === "version") f.approval.version += 1;
      if (failure === "revoked") delete f.approval.revision;
      if (failure === "credential")
        f.approval.credentialSha256 = "0".repeat(64);
      return true;
    };
    await assert.rejects(f.activate(), denied(409));
    assert.equal(f.callbacks.length, 1);
    assert.equal(
      f.reads.length,
      ["callback", "route"].includes(failure) ? 1 : 2,
    );
    assert.equal(f.writes.length, 1);
    assert.deepEqual(await audit(f.connectionId), []);
    assert.deepEqual(
      await rows(
        `SELECT c.state,c.version,c.active_revision_id,c.secret_reference,s.state AS stage,
        (SELECT count(*) FROM messaging_connection_revisions WHERE connection_id=$1) AS revisions,
        (SELECT count(*) FROM messaging_webhook_routes WHERE connection_id=$1) AS routes
      FROM messaging_connections c JOIN messaging_credential_stages s ON s.tenant_id=c.tenant_id AND s.owner_id=c.id
      WHERE c.id=$1`,
        f.connectionId,
      ),
      [
        {
          state: "PROVISIONING",
          version: "2",
          active_revision_id: null,
          secret_reference: null,
          stage: "READY",
          revisions: "0",
          routes: "0",
        },
      ],
    );
  }

  // Even a correctly shaped credential set is unusable if it differs
  // from the hidden material presented to the sender verifier.
  const swapped = await setup();
  const stageSms = swapped.runtime.stageSmsConnection;
  swapped.runtime.stageSmsConnection = (deps, actor, input) =>
    stageSms(
      {
        ...deps,
        stageCredentials: (selection) =>
          deps.stageCredentials(selection, {
            primary: {
              ...swapped.body.credentials,
              token: "synthetic-other-token",
            },
          }),
      },
      actor,
      input,
    );
  await assert.rejects(swapped.activate(), denied(503));
  assert.equal(swapped.reads.length, 1);
  assert.deepEqual([swapped.writes, swapped.callbacks], [[], []]);

  const wrong = await setup();
  wrong.approval.tenantId = other.tenantId;
  await assert.rejects(wrong.activate(), denied(409));
  assert.deepEqual([wrong.writes, wrong.callbacks], [[], []]);
}
