import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { stageTelegramBot } from "../services/connector-worker/dist/packages/connectors/src/telegram/setup.js";
import { TelegramStageController } from "../services/control-api/dist/telegram-stage.controller.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

export async function verifyTelegramStage({
  db,
  admin,
  owner,
  peer,
  other,
  stage,
}) {
  const botId = "7123846591";
  const botToken = botId + ":synthetic_secret_material";
  const committed = async (connectionId) =>
    (
      await admin.query(
        `SELECT i.claim_id, i.confirmed, i.action, s.id, s.state, s.fields, c.version,
            c.secret_reference, c.active_revision_id, c.state AS connection_state
       FROM messaging_provider_identities i
       JOIN messaging_connections c ON c.tenant_id=i.tenant_id AND c.id=i.id
       JOIN messaging_credential_stages s ON s.tenant_id=c.tenant_id AND s.owner_id=c.id
        AND s.connection_version=c.version AND s.provider=i.provider
        AND s.binding_sha256=c.provisioning_binding_sha256
      WHERE i.id=$1 AND i.connection_version=c.version`,
        [connectionId],
      )
    ).rows;
  const calls = [],
    writes = [];
  let retained,
    afterLookup,
    refuse = false;
  const controller = new TelegramStageController(db, {
    stageTelegramBot(deps, scope, token) {
      return stageTelegramBot(
        {
          ...deps,
          resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
          async fetchImpl(url) {
            calls.push(url.pathname.split("/").at(-1));
            await afterLookup?.();
            return Response.json({
              ok: true,
              result: { id: Number(botId), is_bot: true },
            });
          },
        },
        scope,
        token,
      );
    },
    async retain(client, binding) {
      const staged = await client.query(
        "SELECT state FROM messaging_credential_stages WHERE id=$1 AND owner_id=$2",
        [binding.stageId, binding.connectionId],
      );
      assert.deepEqual(staged.rows, [{ state: "WRITING" }]);
      if (refuse) return false;
      retained = binding;
      return true;
    },
    writer: {
      async storeMessagingCredential(reference, value) {
        assert.equal(value.accessToken, botToken);
        assert.match(value.hmacKey, /^[A-Za-z0-9_-]{43}$/u);
        writes.push({
          reference,
          rows: await committed(retained.connectionId),
        });
      },
    },
  });
  const submit = (principal, row) =>
    controller.stage(
      {
        principal,
        id: randomUUID(),
        url: "/v1/messaging/connections/telegram/stage",
        query: {},
        params: {},
      },
      {
        connectionId: row.connectionId,
        expectedVersion: row.version,
        botToken,
      },
    );
  const denied = (error) =>
    error.getStatus?.() === 409 && !JSON.stringify(error).includes(botToken);
  const one = await stage(owner, "telegram");
  await assert.rejects(submit(peer, one), denied);
  await assert.rejects(submit(other, one), denied);
  await assert.rejects(submit(owner, await stage(owner, "slack")), denied);
  assert.deepEqual(calls, []);

  // Replace membership while getMe is outstanding, with the same active role.
  const stale = await stage(peer, "telegram");
  afterLookup = () =>
    withFixtureTenant(admin, peer.tenantId, async () => {
      await admin.query(
        "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
        [peer.tenantId, peer.userId],
      );
      await admin.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES ($1,$2,$3,'ACTIVE')",
        [peer.tenantId, peer.userId, peer.role],
      );
    });
  await assert.rejects(submit(peer, stale), denied);
  afterLookup = undefined;
  assert.deepEqual(calls, ["getMe"]);
  assert.deepEqual(writes, []);
  assert.equal(retained, undefined);

  // Retention failure rolls back both the global claim and its cleanup row.
  const aborted = await stage(other, "telegram");
  refuse = true;
  await assert.rejects(submit(other, aborted), denied);
  refuse = false;
  assert.deepEqual(await committed(aborted.connectionId), []);
  assert.deepEqual(writes, []);
  assert.deepEqual(await submit(owner, one), { status: "pending" });
  assert.equal(retained.botId, botId);
  assert.equal(retained.connectionId, one.connectionId);
  assert.equal(retained.version, 2);
  assert.equal(writes.length, 1);
  assert.ok(
    writes[0].reference.startsWith(
      "secret://" +
        owner.tenantId +
        "/connections/" +
        one.connectionId +
        "/telegram/",
    ),
  );
  const row = {
    claim_id: retained.claimId,
    confirmed: false,
    action: "BIND",
    id: retained.stageId,
    state: "WRITING",
    fields: ["primary"],
    version: "2",
    secret_reference: null,
    active_revision_id: null,
    connection_state: "PROVISIONING",
  };
  assert.deepEqual(writes[0].rows, [row]);
  assert.deepEqual(await committed(one.connectionId), [
    { ...row, state: "READY" },
  ]);
  assert.deepEqual(
    await db.rows(
      other.tenantId,
      "SELECT id FROM messaging_credential_stages WHERE id=$1",
      [retained.stageId],
    ),
    [],
  );
  const duplicate = await stage(other, "telegram");
  await assert.rejects(submit(other, duplicate), denied);
  await assert.rejects(submit(owner, one), denied);
  assert.deepEqual(calls, Array(4).fill("getMe"));
  assert.equal(writes.length, 1);
  const leftovers = await admin.query(
    "SELECT id FROM messaging_credential_stages WHERE connection_id=ANY($1::uuid[])",
    [[aborted.connectionId, duplicate.connectionId, stale.connectionId]],
  );
  assert.deepEqual(leftovers.rows, []);
  const audit = await db.rows(
    owner.tenantId,
    "SELECT * FROM audit_events WHERE target_id=ANY($1::text[])",
    [[one.connectionId, retained.stageId]],
  );
  assert.ok(audit.length > 0);
  for (const privateValue of [botId, botToken, retained.claimId, "secret://"])
    assert.ok(!JSON.stringify(audit).includes(privateValue));
}
