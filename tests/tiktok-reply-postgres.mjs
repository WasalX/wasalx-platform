import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { TIKTOK_CHANNEL_CAPABILITIES } from "../services/connector-worker/dist/packages/connectors/src/tiktok/index.js";
import {
  createTikTokReplyReservation,
  createTikTokDispatchReservation,
} from "../services/connector-worker/dist/services/connector-worker/src/tiktok-reply.js";
import { createTikTokRuntime } from "../services/connector-worker/dist/packages/connectors/src/tiktok/runtime.js";
import {
  admitTikTokWebhook,
  loadTikTokReplyEvent,
} from "../services/connector-worker/dist/services/connector-worker/src/tiktok-inbound.js";
import { admitVerifiedWebhookMessage } from "../services/connector-worker/dist/services/connector-worker/src/canonical-inbound.js";
import { tikTokFixture } from "./tiktok-fixture.mjs";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

async function fixture(admin, transaction) {
  const tenantId = randomUUID(),
    connectionId = randomUUID(),
    revisionId = randomUUID();
  const channel = randomUUID(),
    adapter = randomUUID(),
    instance = randomUUID();
  const conversation = randomUUID(),
    sender = randomUUID();
  const account = {
    tenantId,
    connectionId,
    revisionId,
    version: 2,
    businessId: "business",
    appId: randomUUID(),
    routeId: randomUUID(),
    routeVersion: "1",
  };
  const { now } = (
    await admin.query(
      "SELECT date_trunc('milliseconds',clock_timestamp()) AS now",
    )
  ).rows[0];
  const proof = {
    binding: { ...account, provider: "tiktok" },
    verifiedAtMs: now.getTime(),
    expiresAtMs: now.getTime() + 600_000,
  };
  const route = {
    ...proof,
    owned: true,
    active: true,
    level: "APP",
    eventType: "DIRECT_MESSAGE",
  };
  const scoped = (run) => withFixtureTenant(admin, tenantId, run);
  const snapshot = Object.fromEntries(
    [
      "text",
      "media",
      "location",
      "choices",
      "templates",
      "flows",
      "reactions",
      "groups",
      "direct",
      "customerServiceWindowSeconds",
    ].map((key) => [key, TIKTOK_CHANNEL_CAPABILITIES[key]]),
  );
  await scoped(async () => {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Reply',$2,'ACTIVE')",
      [tenantId, "reply-" + tenantId],
    );
    await admin.query(
      `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,
      search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
      VALUES ($1,$2::uuid,'https://zammad.example.invalid','test','WORKING','fixture','search-'||$2,'storage-'||$2,
      'secret://tenants/'||$2||'/zammad/service','secret://tenants/'||$2||'/zammad/privacy')`,
      [instance, tenantId],
    );
    await admin.query(
      "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES ($1,$2,'TIKTOK','TikTok')",
      [channel, tenantId],
    );
    await admin.query(
      `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
      VALUES($1,$2,$3,'tiktok','Fixture',$4)`,
      [adapter, tenantId, channel, snapshot],
    );
    await admin.query(
      `INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state,provider_connection_id)
      VALUES ($1,$2,$3,$4,'Fixture','secret://synthetic/only','WORKING',$5)`,
      [connectionId, tenantId, channel, adapter, account.businessId],
    );
    await admin.query(
      `INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,activated_at,capability_snapshot)
      VALUES($1,$2,$3,1,'ACTIVE',now(),$4)`,
      [revisionId, tenantId, connectionId, snapshot],
    );
    await admin.query(
      "UPDATE messaging_connections SET active_revision_id=$1,version=version+1 WHERE id=$2",
      [revisionId, connectionId],
    );
    await admin.query(
      `INSERT INTO messaging_provider_identities(tenant_id,id,provider,identity_digest,connection_version,action,confirmed)
      VALUES ($1,$2,'tiktok',$3,2,'BIND',true)`,
      [
        tenantId,
        connectionId,
        createHash("sha256")
          .update(JSON.stringify(["tiktok", account.appId, account.businessId]))
          .digest("hex"),
      ],
    );
    await admin.query(
      `INSERT INTO messaging_webhook_routes(id,tenant_id,connection_id,provider_path,route_token_hash,channel_key,provider_key,revision_id,connection_version)
       VALUES ($1,$2,$3,'tiktok',encode(digest($4,'sha256'),'hex'),'TIKTOK','tiktok',$5,2)`,
      [account.routeId, tenantId, connectionId, randomUUID(), revisionId],
    );
    await admin.query(
      `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
      VALUES($1,$2,$3,$4,'chat')`,
      [conversation, tenantId, connectionId, channel],
    );
    await admin.query(
      `INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,channel_type_id,zammad_instance_id,zammad_ticket_id)
      VALUES ($1,$2,$3,$4,$5,'23')`,
      [tenantId, connectionId, conversation, channel, instance],
    );
    await admin.query(
      `INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256)
      VALUES($1,$2,$3,'EXTERNAL_ID','peer',encode(digest('peer','sha256'),'hex')),
      (gen_random_uuid(),$2,$3,'EXTERNAL_ID','business',encode(digest('business','sha256'),'hex'))`,
      [sender, tenantId, conversation],
    );
  });
  const context = {
    tenantId,
    connectionId,
    revisionId,
    connectionVersion: String(account.version),
    routeId: account.routeId,
    routeVersion: account.routeVersion,
    channelType: "TIKTOK",
    provider: "tiktok",
    requestId: randomUUID(),
  };
  const { event, sign, evidence } = tikTokFixture(
    proof.binding,
    proof.verifiedAtMs,
  );
  const runtime = createTikTokRuntime(proof.binding, evidence(), {
    now: () => proof.verifiedAtMs,
    reserveReply: assert.fail,
    fetchImpl: assert.fail,
  });
  const admit = (
    sourceId,
    sentAtMs,
    changes = {},
    enqueueAutomation = async () => {},
  ) => {
    const raw = Buffer.from(
      event({
        message_id: sourceId,
        timestamp: sentAtMs,
        conversation_id: "chat",
        text: { body: "hello" },
        scene_type: 0,
        message_tag: { source: "APP" },
        ...changes,
      }),
    );
    return transaction((client) =>
      admitTikTokWebhook(
        client,
        account,
        runtime,
        raw,
        sign(raw),
        (tx, message) =>
          admitVerifiedWebhookMessage(tx, context, message, {
            enqueueAutomation,
          }),
      ),
    );
  };
  const source = async (age, direction = "INBOUND") => {
    const sourceId = randomUUID(),
      sentAtMs = now.getTime() - age;
    const sourceRecordId =
      direction === "INBOUND"
        ? (await admit(sourceId, sentAtMs)).messageId
        : randomUUID();
    if (direction !== "INBOUND")
      await scoped(() =>
        admin.query(
          `INSERT INTO messaging_messages(id,tenant_id,conversation_id,external_message_id,direction,sender_address_id,recipient_addresses,message_type,sent_at,text_content)
      VALUES ($1,$2,$3,$4,$5,$6,'[{"type":"EXTERNAL_ID","value":"business"}]','TEXT',$7,'hello')`,
          [
            sourceRecordId,
            tenantId,
            conversation,
            sourceId,
            direction,
            sender,
            new Date(sentAtMs),
          ],
        ),
      );
    return {
      ...proof,
      sourceRecordId,
      sourceId,
      sentAtMs,
      userInitiated: true,
      peerRegionAllowed: true,
      conversationId: "chat",
      peerId: "peer",
    };
  };
  const queue = async (
    inbound,
    state = "SENDING",
    blocker = null,
    reference = inbound.sourceId,
  ) => {
    const leaseId = randomUUID(),
      messageId = randomUUID();
    await scoped(async () => {
      await admin.query(
        `INSERT INTO delivery_outbox(id,tenant_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,state,
        channel_type,messaging_connection_id,messaging_conversation_record_id,messaging_conversation_id,messaging_message_id,
        lease_id,lease_expires_at,attempts,batch_id,batch_part_count,blocked_by_delivery_id)
        VALUES ($1,$2,'23','45','Reply','text/plain',$3,$4,'TIKTOK',$5,$6,'chat',$7,$8,now()+interval '1 minute',1,
          CASE WHEN $9::uuid IS NOT NULL THEN gen_random_uuid() END, CASE WHEN $9::uuid IS NULL THEN 1 ELSE 2 END,$9)`,
        [
          messageId,
          tenantId,
          randomUUID(),
          state,
          connectionId,
          conversation,
          reference,
          leaseId,
          blocker,
        ],
      );
      await admin.query(
        "INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state) VALUES ($1,$2,1,$3)",
        [tenantId, messageId, state],
      );
    });
    const replyEvent = tikTokFixture(
      proof.binding,
      proof.verifiedAtMs,
    ).verified(inbound);
    return {
      account,
      route,
      inbound,
      replyEvent,
      leaseId,
      messageId,
      attempt: 1,
    };
  };
  return { tenantId, scoped, source, queue, admit, context };
}

function request({ account, inbound, messageId }) {
  return {
    ...account,
    conversationId: inbound.conversationId,
    peerId: inbound.peerId,
    messageId,
    kind: "TEXT",
    assetId: undefined,
  };
}

export async function verifyTikTokReply(admin, workerConfig, otherTenant) {
  const { tenantId, scoped, source, queue, admit, context } = await fixture(
    admin,
    transaction,
  );
  const pool = new Pool({ ...workerConfig, max: 6 });
  async function transaction(run, tenant = tenantId, rollback = false) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [
        tenant,
      ]);
      const value = await run(client);
      await client.query(rollback ? "ROLLBACK" : "COMMIT");
      return value;
    } finally {
      if (client.getTransactionStatus() !== "I") await client.query("ROLLBACK");
      client.release();
    }
  }
  // Deliberately roll back *every* dispatch after the callback returns.
  const reserve = (
    job,
    {
      tenant = tenantId,
      req = request(job),
      commit = transaction,
      signal = new AbortController().signal,
    } = {},
  ) =>
    transaction(
      (client) =>
        createTikTokReplyReservation(client, commit, job)(req, signal),
      tenant,
      true,
    );
  try {
    const inbound = await source(60_000);
    const job = await queue(inbound);
    const projection = {
      ...context,
      messageId: job.messageId,
      providerConnectionId: job.account.businessId,
      sourceRecordId: inbound.sourceRecordId,
      sourceId: inbound.sourceId,
      sourceTime: new Date(inbound.sentAtMs).toISOString(),
      conversationId: "chat",
      direction: "INBOUND",
      messageType: "TEXT",
      sender: { type: "EXTERNAL_ID", value: "peer" },
      recipients: [{ type: "EXTERNAL_ID", value: "business" }],
      threadExternalId: null,
      commentId: null,
    };
    const load = (client, change = {}, account = job.account) =>
      loadTikTokReplyEvent(client, account, { ...projection, ...change });
    const hydrated = await transaction(async (client) => {
      const event = await load(client);
      assert.deepEqual(event, job.replyEvent);
      assert.ok(Object.isFrozen(event));
      assert.ok(Object.isFrozen(event.binding));
      for (const drift of [
        { sourceRecordId: randomUUID() },
        { sourceId: "another" },
        { sourceTime: new Date(inbound.sentAtMs - 1).toISOString() },
        { sourceTime: projection.sourceTime.replace("Z", "001Z") },
        { conversationId: "other" },
        { sender: { type: "EXTERNAL_ID", value: "other" } },
        { direction: "OUTBOUND" },
        { connectionId: randomUUID() },
        { revisionId: randomUUID() },
        { connectionVersion: "3" },
        { tenantId: otherTenant },
        { providerConnectionId: "other" },
        { commentId: "extra" },
        { messageType: "MEDIA" },
      ])
        assert.equal(await load(client, drift), null);
      for (const drift of [
        { appId: "other" },
        { routeId: randomUUID() },
        { routeVersion: "2" },
      ])
        assert.equal(
          await load(client, {}, { ...job.account, ...drift }),
          null,
        );
      return event;
    });
    assert.equal(
      await transaction((client) => load(client), otherTenant),
      null,
    );
    assert.equal(await reserve({ ...job, replyEvent: hydrated }), null);
    assert.equal(
      await reserve({ ...job, replyEvent: structuredClone(hydrated) }),
      null,
    );

    // A signed replay with different eligibility hints must not rewrite
    // either an existing proof or an inbox-only insertion.
    const replay = await admit(
      inbound.sourceId,
      inbound.sentAtMs,
      { message_tag: { source: "WEB" } },
      assert.fail,
    );
    assert.equal(replay.inserted, false);
    assert.equal(replay.messageId, inbound.sourceRecordId);
    assert.deepEqual(await transaction((client) => load(client)), hydrated);
    const inboxId = randomUUID();
    const inbox = await admit(inboxId, inbound.sentAtMs, {
      message_tag: { source: "API" },
    });
    assert.equal(
      (await admit(inboxId, inbound.sentAtMs, {}, assert.fail)).inserted,
      false,
    );
    const unsigned = {
      ...inbound,
      sourceRecordId: inbox.messageId,
      sourceId: inboxId,
    };
    assert.equal(await reserve(await queue(unsigned)), null);
    assert.equal(await transaction((client) => load(client, unsigned)), null);
    await assert.rejects(
      admit(inbound.sourceId, inbound.sentAtMs, {
        conversation_id: "elsewhere",
      }),
      { code: "23505" },
    );
    await assert.rejects(
      admit(inbound.sourceId, inbound.sentAtMs, { text: { body: "changed" } }),
      /identity conflict/,
    );
    const collision = await source(1200);
    await admit(collision.sourceRecordId, inbound.sentAtMs);
    assert.equal(
      await reserve(
        await queue(collision, "SENDING", null, collision.sourceRecordId),
      ),
      null,
    );
    const retryId = randomUUID();
    await assert.rejects(
      admit(retryId, inbound.sentAtMs, {}, () => {
        throw new Error("rollback");
      }),
      /rollback/,
    );
    const retry = await admit(retryId, inbound.sentAtMs);
    assert.equal(retry.inserted, true);
    assert.equal(
      await transaction(
        async (client) =>
          (
            await client.query(
              "SELECT app.seal_tiktok_event($1,$2,'APP',now(),now()+interval '1 second') AS ok",
              [inbox.messageId, Buffer.alloc(32)],
            )
          ).rows[0].ok,
      ),
      false,
    );
    await assert.rejects(
      transaction((client) =>
        client.query("UPDATE tiktok_inbound_events SET proof=NULL"),
      ),
      { code: "42501" },
    );
    await assert.rejects(
      transaction((client) =>
        client.query("DELETE FROM tiktok_inbound_events"),
      ),
      { code: "42501" },
    );
    await transaction(async (client) => {
      assert.equal(
        (
          await client.query(
            "SELECT id FROM tiktok_inbound_events WHERE id=$1",
            [inbound.sourceRecordId],
          )
        ).rowCount,
        0,
      );
    }, otherTenant);
    await scoped(async () => {
      const audit = await admin.query(
        "SELECT new_value FROM audit_events WHERE tenant_id=$1 AND target_type='tiktok_inbound_events' AND target_id=$2",
        [tenantId, inbound.sourceRecordId],
      );
      assert.deepEqual(audit.rows, [
        { new_value: { table: "tiktok_inbound_events", operation: "UPDATE" } },
      ]);
    });
    for (const change of [
      { leaseId: randomUUID() },
      { attempt: 2 },
      { route: undefined },
      { replyEvent: undefined },
      { replyEvent: { ...job.replyEvent } },
      {
        replyEvent: tikTokFixture(
          inbound.binding,
          inbound.verifiedAtMs,
        ).verified(inbound, { text: { body: "different" } }),
      },
      { route: { ...job.route, active: false } },
      { route: { ...job.route, expiresAtMs: inbound.sentAtMs } },
      { inbound: { ...inbound, peerRegionAllowed: undefined } },
      { inbound: { ...inbound, peerRegionAllowed: false } },
      { inbound: { ...inbound, userInitiated: false } },
      { inbound: { ...inbound, sourceRecordId: randomUUID() } },
      { inbound: { ...inbound, sourceId: "another" } },
      { inbound: { ...inbound, peerId: "another" } },
      { inbound: { ...inbound, conversationId: "another" } },
      { inbound: { ...inbound, sentAtMs: inbound.sentAtMs + 1 } },
      {
        inbound: {
          ...inbound,
          binding: { ...inbound.binding, routeId: "wrong" },
        },
      },
    ])
      assert.equal(await reserve({ ...job, ...change }), null);
    for (const change of [
      { version: 1 },
      { routeVersion: "2" },
      { routeId: randomUUID() },
      { revisionId: randomUUID() },
      { connectionId: randomUUID() },
      { businessId: "other" },
    ]) {
      const account = { ...job.account, ...change },
        binding = { ...inbound.binding, ...change };
      assert.equal(
        await reserve({
          ...job,
          account,
          inbound: { ...inbound, binding },
          replyEvent: tikTokFixture(binding, inbound.verifiedAtMs).verified(
            inbound,
          ),
          route: { ...job.route, binding },
        }),
        null,
      );
    }
    for (const change of [
      { kind: "TEMPLATE" },
      { kind: "IMAGE" },
      { assetId: "unexpected" },
      { messageId: randomUUID() },
      { appId: "other" },
      { version: undefined },
      { routeId: undefined },
      { routeVersion: "2" },
    ]) {
      assert.equal(
        await reserve(job, { req: { ...request(job), ...change } }),
        null,
      );
    }
    assert.equal(await reserve(job, { signal: AbortSignal.abort() }), null);
    assert.equal(await reserve(job, { tenant: otherTenant }), null);
    assert.equal(
      await reserve(job, { commit: (run) => transaction(run, otherTenant) }),
      null,
    );
    assert.equal(
      await reserve(job, { commit: (run) => transaction(run, tenantId, true) }),
      null,
    );
    const expiredSource = await source(48 * 3600_000);
    assert.equal(await reserve(await queue(expiredSource)), null);
    assert.equal(
      await reserve(await queue(await source(1000, "OUTBOUND"))),
      null,
    );
    const unknown = await queue(inbound, "OUTCOME_UNKNOWN");
    assert.equal(await reserve(unknown), null);
    assert.equal(
      await reserve(await queue(inbound, "BLOCKED", unknown.messageId)),
      null,
    );
    const expired = await queue(inbound);
    await scoped(() =>
      admin.query(
        "UPDATE delivery_outbox SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
        [expired.messageId],
      ),
    );
    assert.equal(await reserve(expired), null);

    const reserveHydrated = () =>
      transaction(
        async (client) => {
          let sending = false;
          const dispatch = {
            getTransactionStatus: () =>
              sending ? client.getTransactionStatus() : null,
            query: (...args) => {
              assert.ok(sending);
              return client.query(...args);
            },
          };
          const { account, route, inbound, messageId, leaseId, attempt } = job;
          const reserve = createTikTokDispatchReservation(
            dispatch,
            transaction,
            { account, route, inbound, messageId, leaseId, attempt },
            projection,
          );
          const signal = new AbortController().signal;
          assert.equal(await reserve(request(job), signal), null);
          sending = true;
          return reserve(request(job), signal);
        },
        tenantId,
        true,
      );
    const duplicate = await Promise.all([reserveHydrated(), reserveHydrated()]);
    assert.deepEqual(duplicate.filter(Boolean), [
      {
        ...job.account,
        conversationId: "chat",
        peerId: "peer",
        messageId: job.messageId,
        kind: "TEXT",
        slot: 1,
        lastInboundAtMs: inbound.sentAtMs,
        userInitiated: true,
        peerRegionAllowed: true,
      },
    ]);
    assert.equal(await reserve(job), null);
    const attempt = await scoped(
      async () =>
        (
          await admin.query(
            "SELECT id FROM delivery_attempts WHERE delivery_id=$1 AND tiktok_reply_deadline IS NOT NULL",
            [job.messageId],
          )
        ).rows[0],
    );
    await transaction(async (client) => {
      assert.equal(
        (
          await client.query("SELECT id FROM delivery_attempts WHERE id=$1", [
            attempt.id,
          ])
        ).rowCount,
        0,
      );
    }, otherTenant);
    for (const sql of [
      "DELETE FROM delivery_attempts WHERE id=$1",
      "UPDATE delivery_attempts SET tiktok_reply_deadline=NULL,tiktok_reply_subject=NULL WHERE id=$1",
    ]) {
      await assert.rejects(
        transaction((client) => client.query(sql, [attempt.id])),
        { code: "23514" },
      );
    }
    await scoped(async () => {
      await admin.query(
        "UPDATE delivery_attempts SET state='FAILED_RETRYABLE',finished_at=now() WHERE id=$1",
        [attempt.id],
      );
      await admin.query("UPDATE delivery_outbox SET attempts=2 WHERE id=$1", [
        job.messageId,
      ]);
      await admin.query(
        "INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state) VALUES ($1,$2,2,'SENDING')",
        [tenantId, job.messageId],
      );
    });
    assert.equal(await reserve({ ...job, attempt: 2 }), null);
    await scoped(async () => {
      await admin.query(
        `UPDATE delivery_outbox SET state='PRIVACY_CANCELLED',message_body='',content_redacted_at=now(),
        lease_id=NULL,lease_expires_at=NULL,zammad_ticket_id=NULL,zammad_article_id=NULL,channel_type=NULL,
        messaging_conversation_id=NULL,messaging_conversation_record_id=NULL,messaging_message_id=NULL WHERE id=$1`,
        [job.messageId],
      );
      assert.equal(
        (
          await admin.query(
            "SELECT id FROM delivery_attempts WHERE id=$1 AND tiktok_reply_subject IS NULL AND tiktok_reply_deadline IS NOT NULL",
            [attempt.id],
          )
        ).rowCount,
        1,
      );
      const audit = await admin.query(
        "SELECT new_value FROM audit_events WHERE tenant_id=$1 AND target_type='delivery_attempts' AND target_id=$2",
        [tenantId, attempt.id],
      );
      assert.deepEqual(
        audit.rows.map((row) => row.new_value),
        Array(2).fill({ table: "delivery_attempts", operation: "UPDATE" }),
      );
    });
    assert.equal(await reserve({ ...job, attempt: 2 }), null);
    const cancelled = await queue(inbound);
    const abort = new AbortController();
    const cancelAfterCommit = async (run) => {
      const slot = await transaction(run);
      abort.abort();
      return slot;
    };
    assert.equal(
      await reserve(cancelled, {
        commit: cancelAfterCommit,
        signal: abort.signal,
      }),
      null,
    );
    assert.equal(abort.signal.aborted, true);
    assert.equal(await reserve(cancelled), null);
    for (let slot = 3; slot <= 9; slot++)
      assert.equal((await reserve(await queue(inbound))).slot, slot);
    const newer = await source(1000);
    const a = await queue(newer, "SENDING", null, newer.sourceRecordId),
      b = await queue(inbound);
    // Both workers must pass preflight before either can take the last slot.
    const ready = Promise.withResolvers();
    let arrivals = 0;
    const commit = (run) =>
      transaction(async (client) => {
        if (++arrivals === 2) ready.resolve();
        await ready.promise;
        return run(client);
      });
    const last = await Promise.all([
      reserve(a, { commit }).finally(ready.resolve),
      reserve(b, { commit }).finally(ready.resolve),
    ]);
    assert.equal(arrivals, 2);
    assert.deepEqual(
      last.filter(Boolean).map((value) => value.slot),
      [10],
    );
    assert.equal(await reserve(await queue(newer)), null);
    await scoped(async () => {
      const charges = await admin.query(
        "SELECT count(*)::int AS count FROM delivery_attempts WHERE tenant_id=$1 AND tiktok_reply_deadline IS NOT NULL",
        [tenantId],
      );
      assert.equal(charges.rows[0].count, 10);
    });
    await scoped(() =>
      admin.query(
        "UPDATE messaging_messages SET retention_expires_at=now()-interval '1 second' WHERE id=$1",
        [inbound.sourceRecordId],
      ),
    );
    assert.equal(await transaction((client) => load(client)), null);
    await scoped(() =>
      admin.query(
        "UPDATE messaging_messages SET retention_expires_at=NULL WHERE id=$1",
        [inbound.sourceRecordId],
      ),
    );
    assert.deepEqual(await transaction((client) => load(client)), hydrated);
    await scoped(() =>
      admin.query(
        "UPDATE messaging_webhook_routes SET version=version+1 WHERE id=$1",
        [job.account.routeId],
      ),
    );
    assert.equal(await transaction((client) => load(client)), null);
    assert.equal(
      await transaction((client) =>
        load(client, {}, { ...job.account, routeVersion: "2" }),
      ),
      null,
    );
    await scoped(async () => {
      const privacy = randomUUID();
      await admin.query(
        `INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key,state,stage,attempts,lease_id,lease_expires_at,fencing_token)
        VALUES($1::uuid,$2,'DELETE','PARTICIPANT','peer','DELETE_TICKETS',$1::text,'RUNNING','DISCOVER',1,gen_random_uuid(),now()+interval '1 minute',1)`,
        [privacy, tenantId],
      );
      await admin.query(
        `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256,state)
        SELECT $1,$2,'MESSAGING_MESSAGE',id,encode(digest(id,'sha256'),'hex'),'PENDING' FROM unnest($3::text[]) AS ids(id)`,
        [tenantId, privacy, [inbound.sourceRecordId, retry.messageId]],
      );
      await admin.query("UPDATE privacy_jobs SET stage='LOCAL' WHERE id=$1", [
        privacy,
      ]);
      const receipt = await admin.query(
        "SELECT replay_key FROM tiktok_inbound_events WHERE id=$1",
        [inbound.sourceRecordId],
      );
      await admin.query(
        `UPDATE messaging_messages SET redacted_at=clock_timestamp(),text_content=NULL,content='{"redacted":true}'::jsonb WHERE id=$1`,
        [inbound.sourceRecordId],
      );
      assert.deepEqual(
        (
          await admin.query(
            "SELECT id,proof,origin,verified_at,expires_at FROM tiktok_inbound_events WHERE replay_key=$1",
            [receipt.rows[0].replay_key],
          )
        ).rows,
        [
          {
            id: null,
            proof: null,
            origin: null,
            verified_at: null,
            expires_at: null,
          },
        ],
      );
      const deleted = await admin.query(
        "SELECT replay_key FROM tiktok_inbound_events WHERE id=$1 AND proof IS NOT NULL",
        [retry.messageId],
      );
      await admin.query("DELETE FROM messaging_messages WHERE id=$1", [
        retry.messageId,
      ]);
      assert.deepEqual(
        (
          await admin.query(
            "SELECT id,proof FROM tiktok_inbound_events WHERE replay_key=$1",
            [deleted.rows[0].replay_key],
          )
        ).rows,
        [{ id: null, proof: null }],
      );
      await admin.query("SAVEPOINT replay");
      await assert.rejects(
        admin.query(
          `INSERT INTO messaging_messages(tenant_id,conversation_id,external_message_id,direction,message_type,sent_at,text_content)
        VALUES($1,$2,$3,'INBOUND','TEXT',clock_timestamp(),'replayed')`,
          [tenantId, retry.conversationId, retryId],
        ),
        { code: "23505" },
      );
      await admin.query("ROLLBACK TO SAVEPOINT replay");
      await admin.query("SELECT app.purge_tiktok_events()");
      assert.equal(
        (
          await admin.query(
            "SELECT id FROM tiktok_inbound_events WHERE id=$1",
            [expiredSource.sourceRecordId],
          )
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await admin.query(
            "SELECT replay_key FROM tiktok_inbound_events WHERE replay_key=$1",
            [receipt.rows[0].replay_key],
          )
        ).rowCount,
        1,
      );
    });
  } finally {
    await pool.end();
  }
}
