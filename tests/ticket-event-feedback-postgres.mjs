import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import {
  enqueueTicketEventFeedback,
  pinTicketEventExecution,
  ticketEventSourceHash,
} from "../packages/core/dist/ticket-event-runtime.js";

const REACTION = "application/vnd.wasalx.whatsapp-reaction";
const WAITING = "Waiting for an earlier message part to complete.";
const TICKET = "98100";
// Part counts of the batches for each number of effects. A batch never holds one trailing part.
const BATCHES = {
  1: [1],
  11: [11],
  12: [10, 2],
  13: [11, 2],
  1000: [...Array(90).fill(11), 10],
};
// 1,000 effects are inserted as four groups, each with one insert for deliveries and one for links.
const MOST_INSERTS = 8;
// Characters that a PostgreSQL array literal has to escape.
const AWKWARD = "NULL, {\"a\\b\"}\n'تم' ✅";

/** Writes one close event's deliveries and compares every stored row with fixed expectations. */
export async function verifyTicketEventFeedbackInserts({ adminUrl }) {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    const waha = await seedTicketEventFixture(client, "WAHA", 999);
    const meta = await seedTicketEventFixture(client, "META", 0);
    const inserts = {};
    for (const count of [1, 11, 12, 13])
      inserts[count] = await verifyRows(
        client,
        waha,
        count,
        mixedEffects(count),
      );
    inserts[1000] = await verifyRows(client, waha, 1000);
    assert.ok(
      inserts[1000] <= MOST_INSERTS,
      `1,000 effects took ${inserts[1000]} insert statements`,
    );
    await verifyRows(client, meta, 12, mixedEffects(12));
    await verifyPartialConflict(client, waha);
    await verifyTenantScope(client, waha, meta);
    return { insertStatements: inserts };
  } finally {
    try {
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  }
}

/** Alternates text and reactions, with and without a quoted message. */
export function mixedEffects(count) {
  return Array.from({ length: count }, (_, index) =>
    index % 2
      ? {
          nodeId: `node-${index}`,
          type: "reaction",
          emoji: "✅",
          replyToMessageId: `quoted-${index}`,
        }
      : {
          nodeId: `node-${index}`,
          type: "send_text",
          text: `${index} ${AWKWARD}`,
          ...(index % 4 ? { replyToMessageId: `quoted-${index}` } : {}),
        },
  );
}

export async function asApplication(client, tenantId, work) {
  await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
  await client.query("SET LOCAL ROLE wasalx_app");
  const result = await work(client);
  await client.query("RESET ROLE");
  return result;
}

export function pinClose(client, fixture) {
  return asApplication(client, fixture.tenantId, (scoped) =>
    pinTicketEventExecution(scoped, {
      tenantId: fixture.tenantId,
      correlationId: fixture.correlationId,
      event: "ticket_closed",
      sourceSha256: createHash("sha256").update(randomUUID()).digest("hex"),
      selection: { mode: "CUSTOM", flowVersionId: fixture.flowVersionId },
    }),
  );
}

/** Without effects, the active flow reacts to every reference message and then sends its closing text. */
export function closeInput(fixture, receipt, effects) {
  return {
    receipt,
    connectionId: fixture.connectionId,
    groupBindingId: fixture.bindingId,
    ticketId: TICKET,
    provider: fixture.provider,
    reactions: fixture.provider === "WAHA",
    variables: {
      "event.kind": "ticket_closed",
      "provider.kind": fixture.provider,
      "case.number": TICKET,
    },
    quotes: {},
    ...(effects ? { preparedPlan: { effects } } : {}),
  };
}

async function verifyRows(client, fixture, count, effects) {
  const receipt = await pinClose(client, fixture);
  let inserts = 0;
  const counting = {
    query: (sql, values) => {
      if (/^\s*INSERT INTO delivery_/u.test(sql)) inserts += 1;
      return client.query(sql, values);
    },
  };
  const result = await asApplication(client, fixture.tenantId, () =>
    enqueueTicketEventFeedback(counting, closeInput(fixture, receipt, effects)),
  );
  assert.deepEqual(result, { handled: true, queued: count, replay: false });
  assert.equal(receipt.state, "APPLIED");
  const rows = await readRows(client, fixture, receipt.id);
  assert.deepEqual(rows, expectedRows(fixture, receipt.id, count, effects));
  const replay = await asApplication(client, fixture.tenantId, () =>
    enqueueTicketEventFeedback(counting, closeInput(fixture, receipt, effects)),
  );
  assert.deepEqual(replay, { handled: true, queued: 0, replay: true });
  assert.deepEqual(await readRows(client, fixture, receipt.id), rows);
  return inserts;
}

/** Reads rows in the order a destination sends them: sorted batch id, then part. */
async function readRows(client, fixture, executionId) {
  const { rows } = await client.query(
    `SELECT delivery.tenant_id,delivery.connection_id,delivery.group_binding_id,delivery.zammad_ticket_id,
            delivery.zammad_article_id,message_body,content_type,reply_to_message_id,idempotency_key,state,safe_error,
            delivery_origin,agent_identity_placement_snapshot,batch_sequence,batch_part_count,ticket_event_execution_id,
            meta_billing_snapshot,batch_id IS NOT NULL AS batched,
            dense_rank() OVER (ORDER BY batch_id)::integer AS batch,
            CASE available_at WHEN now() THEN 'now' WHEN 'infinity' THEN 'infinity' END AS available,
            created_at=now() AND updated_at=now() AS transaction_time,
            ARRAY(SELECT link.zammad_ticket_id FROM delivery_ticket_links link
                   WHERE link.tenant_id=delivery.tenant_id AND link.delivery_id=delivery.id) AS linked_tickets
       FROM delivery_outbox delivery
      WHERE delivery.tenant_id=$1 AND ticket_event_execution_id=$2
      ORDER BY batch_id,batch_sequence`,
    [fixture.tenantId, executionId],
  );
  return rows;
}

function expectedRows(fixture, executionId, count, effects) {
  const messages = effects
    ? effects.map((effect) => ({
        message_body: effect.text ?? effect.emoji,
        content_type: effect.type === "reaction" ? REACTION : "text/plain",
        reply_to_message_id: effect.replyToMessageId ?? null,
        idempotency_key: `ticket-event:${executionId}:${effect.nodeId}`,
      }))
    : [
        ...fixture.references.map((reference) => ({
          message_body: "✅",
          content_type: REACTION,
          reply_to_message_id: reference,
          idempotency_key: `ticket-event:${executionId}:react:${createHash("sha256").update(reference).digest("hex")}`,
        })),
        {
          message_body: `Closed ${TICKET}`,
          content_type: "text/plain",
          reply_to_message_id: null,
          idempotency_key: `ticket-event:${executionId}:send`,
        },
      ];
  let next = 0;
  return BATCHES[count].flatMap((parts, batch) =>
    Array.from({ length: parts }, (_, sequence) => ({
      tenant_id: fixture.tenantId,
      connection_id: fixture.connectionId,
      group_binding_id: fixture.bindingId,
      zammad_ticket_id: TICKET,
      zammad_article_id: null,
      ...messages[next++],
      state: "QUEUED",
      safe_error: sequence ? WAITING : null,
      delivery_origin: "TICKET",
      agent_identity_placement_snapshot: "OFF",
      batch_sequence: sequence,
      batch_part_count: parts,
      ticket_event_execution_id: executionId,
      meta_billing_snapshot:
        fixture.provider === "META"
          ? { schemaVersion: 1, claim: "LEGACY_UNATTRIBUTED" }
          : null,
      batched: parts > 1,
      batch: batch + 1,
      available: sequence ? "infinity" : "now",
      transaction_time: true,
      linked_tickets: [TICKET],
    })),
  );
}

/** One existing row in the first or last group must fail the whole close and leave only that row. */
async function verifyPartialConflict(client, fixture) {
  const last = fixture.references.at(-1);
  for (const node of [
    `react:${createHash("sha256").update(fixture.references[0]).digest("hex")}`,
    `react:${createHash("sha256").update(last).digest("hex")}`,
  ]) {
    const receipt = await pinClose(client, fixture);
    await client.query(
      `INSERT INTO delivery_outbox(tenant_id,connection_id,group_binding_id,zammad_ticket_id,message_body,content_type,
         idempotency_key,state,delivery_origin,ticket_event_execution_id)
       VALUES($1,$2,$3,$4,'Earlier row','text/plain',$5,'QUEUED','TICKET',$6)`,
      [
        fixture.tenantId,
        fixture.connectionId,
        fixture.bindingId,
        TICKET,
        `ticket-event:${receipt.id}:${node}`,
        receipt.id,
      ],
    );
    await client.query("SAVEPOINT conflict");
    await assert.rejects(
      asApplication(client, fixture.tenantId, () =>
        enqueueTicketEventFeedback(client, closeInput(fixture, receipt)),
      ),
      /^Error: Ticket event effect exists without its completed execution$/u,
    );
    assert.equal(receipt.state, "PENDING");
    await client.query("ROLLBACK TO SAVEPOINT conflict");
    const rows = await readRows(client, fixture, receipt.id);
    assert.deepEqual(
      rows.map((row) => [row.message_body, row.linked_tickets]),
      [["Earlier row", []]],
    );
  }
}

async function verifyTenantScope(client, owner, other) {
  const receipt = await pinClose(client, owner);
  await client.query("SAVEPOINT scope");
  // The other workspace cannot read the pinned flow, so nothing is written for either one.
  await assert.rejects(
    asApplication(client, other.tenantId, () =>
      enqueueTicketEventFeedback(client, closeInput(owner, receipt)),
    ),
    /pinned ticket event version is unavailable/u,
  );
  await client.query("ROLLBACK TO SAVEPOINT scope");
  const visible = await asApplication(client, other.tenantId, () =>
    client.query(
      `SELECT count(*)::integer AS deliveries,
              (SELECT count(*)::integer FROM delivery_ticket_links) AS links,
              count(*) FILTER (WHERE tenant_id<>$1)::integer AS foreign_rows FROM delivery_outbox`,
      [other.tenantId],
    ),
  );
  assert.deepEqual(visible.rows, [
    { deliveries: 12, links: 12, foreign_rows: 0 },
  ]);
}

/** Seeds one workspace with an active close flow and accepted reference messages. The caller owns the transaction. */
export async function seedTicketEventFixture(client, provider, references) {
  const [tenantId, userId, connectionId, groupId, familyId] = Array.from(
    { length: 5 },
    () => randomUUID(),
  );
  const [bindingId, correlationId] = [randomUUID(), randomUUID()];
  const prefix = `feedback-${tenantId}`;
  await client.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Ticket feedback',$2,'ACTIVE')",
    [tenantId, prefix],
  );
  await client.query(
    "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,'Ticket feedback')",
    [userId, prefix, `${prefix}@example.invalid`],
  );
  await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
  await client.query(
    "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES($1,$2,'tenant_owner')",
    [tenantId, userId],
  );
  await client.query(
    `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
     VALUES($1,$2,'Ticket feedback',$3,$4,'WORKING',$5)`,
    [
      connectionId,
      tenantId,
      provider,
      provider === "WAHA" ? "GOWS" : "CLOUD_API",
      `secret://${tenantId}/connections/${connectionId}/${provider === "WAHA" ? "session" : "meta"}`,
    ],
  );
  await client.query(
    `INSERT INTO whatsapp_groups(id,tenant_id,connection_id,external_group_id,display_name)
     VALUES($1,$2,$3,$4,'Ticket feedback')`,
    [groupId, tenantId, connectionId, `${groupId}@g.us`],
  );
  await client.query(
    "INSERT INTO rule_families(id,tenant_id,name,created_by) VALUES($1,$2,'Ticket feedback',$3)",
    [familyId, tenantId, userId],
  );
  const ruleSetId = await asApplication(client, tenantId, async () => {
    const rules = [
      {
        name: "Reference",
        matcherType: "starts_with",
        pattern: "REF",
        matcherOptions: {},
        priority: 1,
        enabled: true,
        savedExamples: [],
      },
    ];
    return (
      await client.query(
        "SELECT id FROM app.create_rule_set_snapshot($1,'Ticket feedback',1,NULL,NULL,$2,$3::jsonb)",
        [familyId, userId, JSON.stringify(rules)],
      )
    ).rows[0].id;
  });
  await client.query(
    `INSERT INTO group_bindings(id,tenant_id,whatsapp_group_id,rule_set_id,zammad_group_id,default_priority,assignment_mode,
       acknowledgement_template,agent_prefix,retention_days,state)
     VALUES($1,$2,$3,$4,'Operations','normal','zammad_auto','Case {{tickets}}','Agent:',30,'PAUSED')`,
    [bindingId, tenantId, groupId, ruleSetId],
  );
  await client.query(
    `INSERT INTO case_correlations(id,tenant_id,group_binding_id,normalized_reference,zammad_ticket_id,zammad_ticket_number,state)
     VALUES($1,$2,$3,'REF',$4,$4,'RESOLVED')`,
    [correlationId, tenantId, bindingId, TICKET],
  );
  const flowVersionId = await asApplication(client, tenantId, async () => {
    const definition = {
      schemaVersion: 1,
      kind: "TICKET_EVENT",
      name: "Ticket feedback",
      event: "ticket_closed",
      start: "react",
      maxSteps: 4,
      nodes: [
        {
          id: "react",
          type: "reaction",
          emoji: "✅",
          quote: "REFERENCE_MESSAGES",
          next: "send",
        },
        {
          id: "send",
          type: "send_text",
          text: "Closed {{case.number}}",
          quote: "NONE",
          next: "done",
        },
        { id: "done", type: "end" },
      ],
    };
    const family = await client.query(
      "SELECT app.create_bot_flow_family('Ticket feedback',$1) AS id",
      [userId],
    );
    const version = (
      await client.query(
        "SELECT * FROM app.create_bot_flow_version($1,$2,NULL,$3)",
        [family.rows[0].id, definition, userId],
      )
    ).rows[0];
    await client.query(
      "SELECT * FROM app.activate_bot_flow_version($1,$2,NULL,$3)",
      [version.id, version.revision, userId],
    );
    return version.id;
  });
  const messages = Array.from(
    { length: references },
    (_, index) => `${prefix}-${index}`,
  );
  await seedReferences(client, messages, {
    tenantId,
    connectionId,
    provider,
    groupId,
    bindingId,
    ruleSetId,
    correlationId,
  });
  return {
    tenantId,
    connectionId,
    bindingId,
    correlationId,
    flowVersionId,
    provider,
    references: messages,
  };
}

async function seedReferences(client, messages, fixture) {
  if (!messages.length) return;
  const { tenantId, connectionId, bindingId, ruleSetId } = fixture;
  const ids = messages.map(() => randomUUID());
  await client.query(
    `INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,governing_rule_set_id)
     SELECT id,$1,$2,$3,external,'message','{}',repeat('0',64),'PROCESSED',$4 FROM unnest($5::uuid[],$6::text[]) AS message(id,external)`,
    [tenantId, connectionId, fixture.provider, ruleSetId, ids, messages],
  );
  await client.query(
    `INSERT INTO normalized_messages(id,tenant_id,event_inbox_id,connection_id,external_message_id,external_group_id,
       external_participant_id,message_text,provider_timestamp,processing_status)
     SELECT id,$1,id,$2,external,$3,'synthetic-participant','Synthetic reference',now()-interval '1 hour'+position*interval '1 millisecond','COMPLETE'
       FROM unnest($4::uuid[],$5::text[]) WITH ORDINALITY AS message(id,external,position)`,
    [tenantId, connectionId, `${fixture.groupId}@g.us`, ids, messages],
  );
  await client.query(
    `INSERT INTO message_links(tenant_id,connection_id,external_message_id,zammad_ticket_id,direction)
     SELECT $1,$2,external,$3,'INBOUND' FROM unnest($4::text[]) AS message(external)`,
    [tenantId, connectionId, TICKET, messages],
  );
  await client.query(
    `INSERT INTO rule_match_observations(tenant_id,event_inbox_id,group_binding_id,rule_set_id,trigger_rule_id,matched_reference_count,evaluated_at)
     SELECT $1,message.id,$2,$3,rule.id,1,now() FROM unnest($4::uuid[]) AS message(id)
       JOIN trigger_rules rule ON rule.tenant_id=$1 AND rule.rule_set_id=$3`,
    [tenantId, bindingId, ruleSetId, ids],
  );
  await client.query(
    `INSERT INTO ticket_event_executions(tenant_id,correlation_id,event,source_sha256,mode,state,completed_at)
     SELECT $1,$2,'reference_received',source,'LEGACY','SKIPPED',now() FROM unnest($3::text[]) AS execution(source)`,
    [
      tenantId,
      fixture.correlationId,
      messages.map((message) =>
        ticketEventSourceHash("INBOUND", connectionId, message),
      ),
    ],
  );
  // Without statistics the planner compares every reference message with every other one.
  await client.query(
    "ANALYZE event_inbox,normalized_messages,message_links,rule_match_observations,ticket_event_executions",
  );
}
