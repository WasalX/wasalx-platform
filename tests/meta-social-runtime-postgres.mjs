import { equal, deepEqual, rejects, fail } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { createMetaSocialActivation } from "../services/control-api/dist/meta-social-activation.js";
import {
  createMetaSocialDispatchFactory,
  processMetaSocialWebhook,
} from "../services/connector-worker/dist/services/connector-worker/src/meta-social-runtime.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { withSocialSetup } from "./meta-social-grants-postgres.mjs";
import { peer, signedWebhook, when } from "./meta-social-receipt-fixture.mjs";
import { appendMessages, messages } from "./meta-social-receipts-postgres.mjs";
import { delivery, inbound } from "./support/meta-social-runtime.mjs";

export async function verifyMetaRuntime(admin, worker, config, owner, other) {
  const { tenantId } = owner;
  const provider = "messenger";
  const routeId = randomUUID();
  const activateGrant = async (setup, targets) => {
    const target = targets.find((t) => t.provider === provider);
    const { receipt, binding: proof, settings } = await setup(target);
    let projection;
    const activate = createMetaSocialActivation(async (tx, active) => {
      projection = active;
      // Synthetic route fixture. Shared route issuance is outside this test.
      await tx.query(
        `INSERT INTO messaging_webhook_routes(id,tenant_id,connection_id,provider_path,route_token_hash)
         VALUES ($1,$2,$3,$4,encode(digest($5,'sha256'),'hex'))`,
        [routeId, tenantId, active.connectionId, provider, randomUUID()],
      );
      return true;
    });
    equal(await activate(admin, receipt, proof, settings), true);
    return {
      ...projection,
      providerConnectionId: target.accountId,
      configuration: settings,
      secretReference: proof.secretReference,
    };
  };
  const binding = await withSocialSetup(admin, tenantId, activateGrant, true);
  const accountId = binding.providerConnectionId;
  const signal = new AbortController().signal;
  const scope = { ...binding, signal };
  const hook = { ...scope, routeId, routeVersion: "1" };
  const verify = {
    now: () => when + 1000,
    async resolveWebhookSecret(grant, field, cancel) {
      equal(grant.appId, "11000000000000001");
      equal(grant.connectionId, binding.connectionId);
      equal(field, "appSecret");
      equal(cancel, signal);
      return "synthetic";
    },
  };
  const own = (work) => withFixtureTenant(worker, tenantId, work);
  const rows = async (sql, args) => (await worker.query(sql, args)).rows;
  const receive = (batch, admit, route = hook) => {
    const signed = signedWebhook({ provider, accountId }, batch);
    return processMetaSocialWebhook(worker, route, ...signed, verify, admit);
  };
  let message;
  await own(() =>
    receive([inbound], async (client, current, events) => {
      equal(client, worker);
      equal(current.routeId, routeId);
      equal(current.tenantId, tenantId);
      equal(events.length, 1);
      message = events[0].message;
      equal(message.text, inbound.message.text);
      equal(message.externalId, inbound.message.mid);
    }),
  );
  await rejects(
    own(() => receive([inbound], fail, { ...hook, routeVersion: "2" })),
    /Meta receipt scope unavailable/u,
  );
  const { job, route, outbound } = delivery(binding, message);
  const { conversationId } = message;
  // Seed only the records the shared admission and dispatch owners would supply.
  const thread = await withFixtureTenant(admin, tenantId, async () => {
    const channel = await admin.query(
      'SELECT channel_type_id AS "channelId" FROM messaging_connections WHERE id=$1',
      [binding.connectionId],
    );
    const source = { direction: "INBOUND", sender: peer, target: accountId };
    const chat = { ...binding, ...channel.rows[0], accountId, conversationId };
    const thread = await messages(admin, chat, [[route.sourceId, source]]);
    const result = await admin.query(
      `WITH claimed AS (
         INSERT INTO delivery_outbox
           (id,tenant_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,
            state,attempts,lease_id,lease_expires_at,channel_type,messaging_connection_id,
            messaging_conversation_record_id,messaging_conversation_id,messaging_message_id,reply_to_message_id)
         SELECT $1::uuid,$2,'23','1',$3,'text/plain',$1::text,'SENDING',1,$9,
           clock_timestamp()+interval '1 minute',$4,$5,$6,$7,m.id::text,m.external_message_id
         FROM messaging_messages m WHERE m.tenant_id=$2 AND m.conversation_id=$6 AND m.external_message_id=$8
         RETURNING id,tenant_id,messaging_message_id,messaging_capability_snapshot AS snapshot
       ), attempt AS (
         INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state)
           SELECT tenant_id,id,1,'SENDING' FROM claimed
       ) SELECT messaging_message_id,snapshot FROM claimed`,
      [
        job.id,
        tenantId,
        outbound.text,
        binding.channelType,
        binding.connectionId,
        thread,
        route.conversationId,
        route.sourceId,
        job.lease,
      ],
    );
    equal(result.rowCount, 1);
    deepEqual(result.rows[0].snapshot, providerCapabilities[provider]);
    route.sourceRecordId = result.rows[0].messaging_message_id;
    return thread;
  });
  const second = new Client(config);
  await second.connect();
  try {
    let reads = 0,
      posts = 0;
    const factory = createMetaSocialDispatchFactory({
      ...verify,
      withTenant: (id, work) =>
        withFixtureTenant(second, id, async () => {
          await second.query("SET LOCAL lock_timeout='2s'");
          return work(second);
        }),
      secrets: {
        async resolve(ref, owner, options) {
          reads++;
          equal(ref, binding.secretReference);
          deepEqual(owner, {
            kind: "meta-connection",
            tenantId,
            connectionId: binding.connectionId,
          });
          deepEqual(options, { signal, bypassCache: true });
          return { accessToken: "synthetic-access-token" };
        },
      },
      async fetchImpl(url, init) {
        posts++;
        equal(
          url,
          `https://graph.facebook.com/${binding.configuration.graphVersion}/${accountId}/messages`,
        );
        equal(init.method, "POST");
        equal(init.headers.Authorization, "Bearer synthetic-access-token");
        deepEqual(JSON.parse(init.body), {
          recipient: { id: peer },
          messaging_type: "RESPONSE",
          message: { text: outbound.text },
          reply_to: { mid: message.externalId },
        });
        equal(second.getTransactionStatus(), "I");
        const saved = await rows(
          "SELECT graph_id FROM meta_social_send_reservations WHERE tenant_id=$1 AND delivery_id=$2",
          [tenantId, job.id],
        );
        deepEqual(saved, [{ graph_id: null }]);
        return Response.json({ recipient_id: peer, message_id: "m.sent" });
      },
    });
    const send = async (attempt = job, source = route, reply = outbound) => {
      const locked = { client: worker, job: attempt, route: source };
      const registry = await factory(scope, locked);
      return registry.getCanonical(provider).sendCanonicalMessage(reply);
    };
    const denied = { code: "META_CREDENTIAL" };
    const unauthorized = async () => {
      await rejects(send(), denied);
      await rejects(receive([inbound], fail), denied);
    };
    await withFixtureTenant(worker, other.tenantId, unauthorized);
    const rollback = new Error("lost outer transaction");
    const stale = { ...job, attempts: 2 };
    const policy = { code: "META_POLICY" };
    await rejects(
      own(async () => {
        const held = await rows(
          "SELECT id FROM delivery_outbox WHERE id=$1 FOR UPDATE",
          [job.id],
        );
        deepEqual(held, [{ id: job.id }]);
        await rejects(send(stale), policy);
        await rejects(send({ ...job, lease: randomUUID() }), policy);
        const wrongRecord = { ...route, sourceRecordId: randomUUID() };
        await rejects(send(job, wrongRecord), policy);
        const wrongSource = { ...route, sourceId: "m.other" };
        const wrongReply = { ...outbound, replyToExternalId: "m.other" };
        await rejects(send(job, wrongSource, wrongReply), policy);
        equal(reads, 0);
        equal((await send()).externalId, "m.sent");
        throw rollback;
      }),
      (error) => error === rollback,
    );
    equal((await own(() => send())).externalId, "m.sent");
    await rejects(
      own(() => send(stale)),
      policy,
    );
    // Explicit outbound projection fixture. A send never creates this record.
    await withFixtureTenant(admin, tenantId, () =>
      appendMessages(admin, { tenantId, accountId }, thread, [
        ["m.sent", { sent: outbound.sentAt, recipients: outbound.recipients }],
      ]),
    );
    const timestamp = when + 2000;
    const batch = [
      { timestamp, delivery: { mids: ["m.sent"], watermark: timestamp } },
      inbound,
    ];
    for (let i = 0; i < 2; i++) {
      const siblings = [];
      await own(() =>
        receive(batch, async (_tx, _scope, events) => siblings.push(...events)),
      );
      deepEqual(siblings, [{ type: "MESSAGE", message }]);
    }
    const statuses = await own(() =>
      rows(
        "SELECT status FROM messaging_receipts WHERE tenant_id=$1 AND external_message_id='m.sent'",
        [tenantId],
      ),
    );
    deepEqual(statuses, [{ status: "DELIVERED" }]);
    await withFixtureTenant(admin, tenantId, () =>
      admin.query(
        "UPDATE messaging_connections SET state='REVOKED',version=version+1 WHERE id=$1",
        [binding.connectionId],
      ),
    );
    await own(unauthorized);
    equal(posts, 1);
    equal(reads, 1);
  } finally {
    await second.end();
  }
}
