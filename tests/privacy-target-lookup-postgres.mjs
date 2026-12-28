import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { assertDeniedCommandSource } from "../packages/core/dist/ticket-command-guards.js";
import {
  findTicketMessage,
  resolveTicketReferenceMessages,
  ticketEventSourceHash,
} from "../packages/core/dist/ticket-event-runtime.js";
import { InboundRepository } from "../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";

const INDEX = "privacy_job_targets_target_lookup_idx";
const WORKER = "wasalx_connector_worker";
const OTHER_TARGETS = 4_000;
// One lookup may read the targets of the one item it asks about, never those of other items.
const ROW_LIMIT = 1;
const GROUP = "120363000000271@g.us";
const PARTICIPANT = "12025550171@c.us";
const TICKET = "27100";

/** Each case is one message, one media file and one person with this target. */
const cases = {
  pending: { state: "PENDING", selected: true, running: true },
  external: { state: "EXTERNAL_COMPLETE", selected: true, running: true },
  finished: { state: "COMPLETE", selected: true },
  cancelled: { state: "SKIPPED", selected: false },
  untouched: { selected: false },
  foreign: { state: "PENDING", selected: false, foreign: true },
  otherType: { state: "PENDING", selected: false, type: "DELIVERY" },
};
const names = Object.keys(cases);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** Everything runs in one transaction that is rolled back, so later scenarios see no change. */
export async function verifyPrivacyTargetLookup({ adminUrl }) {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query("BEGIN");
    const fixture = await seed(admin);
    const nullIdEquivalent = await asRole(admin, fixture.tenant, WORKER, () =>
      nullTargetIdEquivalent(admin, fixture),
    );
    assert.equal(
      nullIdEquivalent,
      true,
      "NULL target ids keep the same answer",
    );
    const answers = await readAnswers(admin, fixture);
    assertAnswers(answers);
    const rows = await readRows(admin, fixture);
    for (const [lookup, count] of Object.entries(rows))
      assert(
        count <= ROW_LIMIT,
        `${lookup} read ${count} privacy targets to check one item`,
      );

    await admin.query(`DROP INDEX ${INDEX}`);
    assert.deepEqual(
      await readAnswers(admin, fixture),
      answers,
      "the index must not change any answer",
    );
    const without = await readRows(admin, fixture);
    for (const [lookup, count] of Object.entries(without))
      assert(
        count > ROW_LIMIT,
        `${lookup} read ${count} privacy targets without the index, so this scenario proves nothing`,
      );
    return { cases: names.length, rows, without };
  } finally {
    await admin.query("ROLLBACK").catch(() => {});
    await admin.end();
  }
}

async function nullTargetIdEquivalent(client, { tenant }) {
  const { rows } = await client.query(
    `SELECT
       NOT EXISTS (SELECT 1 FROM privacy_job_targets target
         WHERE target.tenant_id=$1 AND target.target_type='NORMALIZED_MESSAGE'
           AND target.target_id=NULL::text AND target.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE')) AS direct,
       NOT EXISTS (SELECT 1 FROM privacy_job_targets target
         WHERE target.tenant_id=$1 AND target.target_type='NORMALIZED_MESSAGE'
           AND target.target_id=(SELECT NULL::text) AND target.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE') OFFSET 0) AS rewritten`,
    [tenant],
  );
  assert.equal(rows[0]?.direct, true);
  assert.equal(rows[0]?.rewritten, true);
  return rows[0]?.direct === rows[0]?.rewritten;
}

function assertAnswers(answers) {
  const pick = (keep) => names.filter((name) => keep(cases[name]));
  const available = pick(({ selected }) => !selected);
  for (const lookup of [
    "referenceMessages",
    "ticketMessage",
    "deniedCommand",
    "mediaFind",
    "mediaReserve",
    "mediaPromote",
    "mediaLink",
  ])
    assert.deepEqual(answers[lookup], available, `${lookup}: usable items`);
  assert.deepEqual(
    answers.authorizedDeletion,
    pick(({ running }) => running),
    "only an unfinished target of a running job authorizes a deletion",
  );
  // A person's cutoff counts in every state, but only in its own workspace and as its own type.
  for (const role of ["worker", "api"])
    assert.deepEqual(
      answers[`${role}Capture`],
      pick(({ state, foreign, type }) => state && !foreign && !type),
      `${role}: people blocked from Business app capture`,
    );
}

/** The names of the cases each product lookup accepts, as the role that runs it. */
async function readAnswers(admin, fixture) {
  const { tenant, connection, items } = fixture;
  const repository = repositoryIn(admin);
  const accepted = async (role, check) => {
    const found = [];
    for (const name of names)
      if (await asRole(admin, tenant, role, () => check(items[name])))
        found.push(name);
    return found;
  };
  const succeeds = (operation, refusal) => async (item) => {
    try {
      await operation(item);
      return true;
    } catch (error) {
      assert.match(error.message, refusal);
      return false;
    }
  };
  const group = {
    tenantId: tenant,
    connectionId: connection,
    groupId: GROUP,
    ticketId: TICKET,
  };
  const eligible = await asRole(admin, tenant, WORKER, () =>
    resolveTicketReferenceMessages(admin, {
      ...group,
      correlationId: fixture.correlation,
      executionId: fixture.closed,
    }),
  );
  return {
    referenceMessages: names.filter((name) =>
      eligible.includes(items[name].external),
    ),
    ticketMessage: await accepted(
      WORKER,
      async (item) =>
        (await ticketMessage(admin, fixture, item)) === item.external,
    ),
    deniedCommand: await accepted(
      WORKER,
      succeeds(
        (item) => deniedCommand(admin, fixture, item),
        /Denied command source is unavailable/u,
      ),
    ),
    mediaFind: await accepted(
      WORKER,
      async ({ media }) =>
        (await repository.findByHash(tenant, media.sha256))?.id === media.id,
    ),
    mediaReserve: await accepted(
      WORKER,
      succeeds(
        ({ media }) => repository.reserve(media),
        /could not be persisted/u,
      ),
    ),
    mediaPromote: await accepted(
      WORKER,
      succeeds(
        ({ media }) => repository.promote(media),
        /could not be promoted/u,
      ),
    ),
    mediaLink: await accepted(
      WORKER,
      succeeds(
        (item) =>
          repository.linkMediaObject(
            { tenantId: tenant, id: item.event, connectionId: connection },
            { messageId: item.external },
            item.media.id,
            "synthetic.png",
            "image/png",
          ),
        /media link could not be persisted/u,
      ),
    ),
    authorizedDeletion: await accepted(WORKER, (item) =>
      authorized(admin, item),
    ),
    workerCapture: await accepted(WORKER, (item) =>
      captureBlocked(admin, fixture, item),
    ),
    apiCapture: await accepted("wasalx_app", (item) =>
      captureBlocked(admin, fixture, item),
    ),
  };
}

/** How many privacy targets one check reads for an item nobody selected, which is the usual case. */
async function readRows(admin, fixture) {
  const item = fixture.items.untouched;
  const { tenant } = fixture;
  const repository = repositoryIn(admin);
  const count = (role, check, expected = false) =>
    asRole(admin, tenant, role, async () => {
      const before = await targetRowsRead(admin);
      assert.equal(await check(), expected);
      return (await targetRowsRead(admin)) - before;
    });
  return {
    workerCapture: await count(WORKER, () =>
      captureBlocked(admin, fixture, item),
    ),
    apiCapture: await count("wasalx_app", () =>
      captureBlocked(admin, fixture, item),
    ),
    authorizedDeletion: await count(WORKER, () => authorized(admin, item)),
    ticketMessage: await count(
      WORKER,
      () => ticketMessage(admin, fixture, item),
      item.external,
    ),
    deniedCommand: await count(
      WORKER,
      async () => {
        await deniedCommand(admin, fixture, item);
        return "accepted";
      },
      "accepted",
    ),
    mediaFind: await count(
      WORKER,
      async () => (await repository.findByHash(tenant, item.media.sha256))?.id,
      item.media.id,
    ),
  };
}

/** The repository opens its own transaction. The scenario's transaction is already open. */
function repositoryIn(admin) {
  return new InboundRepository({
    connect: async () => ({
      query: async (sql, values) =>
        /^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(sql)
          ? { rows: [], rowCount: 0 }
          : admin.query(sql, values),
      release() {},
    }),
  });
}

function ticketMessage(client, { tenant, connection }, { external }) {
  return findTicketMessage(client, {
    tenantId: tenant,
    connectionId: connection,
    groupId: GROUP,
    ticketId: TICKET,
    requested: external,
    direct: true,
  });
}

function deniedCommand(client, { tenant, connection }, { external, event }) {
  return assertDeniedCommandSource(client, {
    tenant_id: tenant,
    connection_id: connection,
    message_id: external,
    external_group_id: GROUP,
    participant_id: PARTICIPANT,
    quoted_message_id: "quoted",
    command_text: "/close",
    original_inbox_id: event,
  });
}

async function targetRowsRead(client) {
  const { rows } = await client.query(
    `SELECT COALESCE(seq_tup_read,0)+COALESCE(idx_tup_fetch,0) AS count
       FROM pg_stat_xact_user_tables WHERE relid='public.privacy_job_targets'::regclass`,
  );
  return Number(rows[0].count);
}

async function captureBlocked(client, { context }, { subject }) {
  const { rows } = await client.query(
    "SELECT app.meta_coexistence_subject_blocked($1,$2,'HISTORY',now()) AS blocked",
    [context, subject],
  );
  return rows[0].blocked;
}

async function authorized(client, { message }) {
  const { rows } = await client.query(
    "SELECT app.meta_direct_privacy_target_authorized('NORMALIZED_MESSAGE',$1) AS authorized",
    [message],
  );
  return rows[0].authorized;
}

/** Runs one lookup under row-level security and undoes what it wrote. */
async function asRole(client, tenant, role, operation) {
  await client.query("SAVEPOINT lookup");
  try {
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    await client.query(`SET LOCAL ROLE ${role}`);
    return await operation();
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT lookup");
    await client.query("RELEASE SAVEPOINT lookup");
  }
}

async function seed(admin) {
  const [tenant, foreign, connection, group, binding, ruleSet, rule] =
    Array.from({ length: 7 }, () => randomUUID());
  const [correlation, closed, context] = Array.from({ length: 3 }, () =>
    randomUUID(),
  );
  const items = Object.fromEntries(
    names.map((name, index) => {
      const hash = sha256(`media-${name}-${tenant}`);
      return [
        name,
        {
          message: randomUUID(),
          event: randomUUID(),
          external: `privacy-lookup-${name}-${tenant}`,
          subject: `1202555018${index}`,
          media: {
            id: randomUUID(),
            tenantId: tenant,
            sha256: hash,
            objectKey: `${tenant}/sha256/${hash.slice(0, 2)}/${hash}`,
            mimeType: "image/png",
            byteSize: 10,
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            createdAt: new Date().toISOString(),
          },
        },
      ];
    }),
  );
  // Finished history cannot be written through the guards that protect a live deletion job.
  await admin.query("SET LOCAL session_replication_role=replica");
  await admin.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
  for (const id of [tenant, foreign])
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Privacy lookup',$2,'ACTIVE')",
      [id, `privacy-lookup-${id}`],
    );
  await admin.query(
    `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
     VALUES($1,$2,'Privacy lookup','WAHA','GOWS','WORKING',$3)`,
    [
      connection,
      tenant,
      `secret://${tenant}/connections/${connection}/session`,
    ],
  );
  await admin.query(
    "INSERT INTO whatsapp_groups(id,tenant_id,connection_id,external_group_id,display_name) VALUES($1,$2,$3,$4,'Privacy lookup')",
    [group, tenant, connection, GROUP],
  );
  await admin.query(
    `INSERT INTO group_bindings(id,tenant_id,whatsapp_group_id,rule_set_id,zammad_group_id,default_priority,
       assignment_mode,acknowledgement_template,agent_prefix,retention_days,state,routing_provider,routing_group_id)
     VALUES($1,$2,$3,$4,'Operations','normal','zammad_auto','Case {{tickets}}','Agent:',30,'PAUSED','CUSTOM','Operations')`,
    [binding, tenant, group, ruleSet],
  );
  await admin.query(
    "INSERT INTO trigger_rules(id,tenant_id,rule_set_id,name,matcher_type,pattern,priority) VALUES($1,$2,$3,'Rule','contains','x',1)",
    [rule, tenant, ruleSet],
  );
  await admin.query(
    `INSERT INTO case_correlations(id,tenant_id,group_binding_id,normalized_reference,zammad_ticket_id,zammad_ticket_number,state)
     VALUES($1,$2,$3,'PRIVACY-LOOKUP',$4,$4,'RESOLVED')`,
    [correlation, tenant, binding, TICKET],
  );
  await admin.query(
    `INSERT INTO ticket_event_executions(id,tenant_id,correlation_id,event,source_sha256,mode)
     VALUES($1,$2,$3,'ticket_closed',$4,'LEGACY')`,
    [closed, tenant, correlation, sha256("closed")],
  );
  await admin.query(
    `INSERT INTO meta_coexistence_contexts(id,tenant_id,connection_id,provider_session_id,signup_attempt_id,app_id,phone_id,waba_id,
       graph_version,credential_fingerprint,consent_history,consent_contacts,consent_echoes,consent_version,first_launch_at,
       contacts_request,history_request)
     VALUES($1,$2,$3,gen_random_uuid(),gen_random_uuid(),'1234567','7654321','1112223','v1',$4,true,true,true,'2026-10-07',now(),
       '{"state":"NOT_REQUESTED"}','{"state":"NOT_REQUESTED"}')`,
    [context, tenant, connection, sha256("credential")],
  );
  const jobs = {
    running: await addJob(admin, tenant, true),
    finished: await addJob(admin, tenant, false),
    foreign: await addJob(admin, foreign, true),
  };
  for (const [index, name] of names.entries())
    await addItem(admin, {
      tenant,
      foreign,
      connection,
      binding,
      ruleSet,
      rule,
      correlation,
      context,
      jobs,
      index,
      item: items[name],
      target: cases[name],
    });
  // Everyone else's targets: old cutoffs, and messages the running job still has to delete.
  for (const [job, type, state] of [
    [jobs.finished, "META_COEXISTENCE_SUBJECT_CUTOFF", "COMPLETE"],
    [jobs.running, "NORMALIZED_MESSAGE", "PENDING"],
    [jobs.finished, "MEDIA_OBJECT", "COMPLETE"],
  ])
    await admin.query(
      `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256,state)
       SELECT $1,$2,$3,value,encode(sha256(convert_to(value,'UTF8')),'hex'),$4
         FROM (SELECT gen_random_uuid()::text AS value FROM generate_series(1,$5::integer)) other`,
      [tenant, job, type, state, OTHER_TARGETS],
    );
  await admin.query("SET LOCAL session_replication_role=origin");
  await admin.query(
    "ANALYZE privacy_job_targets,privacy_jobs,meta_coexistence_contexts",
  );
  return { tenant, connection, correlation, closed, context, items };
}

async function addJob(admin, tenant, running) {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key,state,stage,
       lease_id,lease_expires_at,completed_at,unmatched_diagnostic_hours_snapshot)
     VALUES($1,$2,'RETENTION_SWEEP','TENANT',$2::uuid::text,'RETENTION_DELETE',$1::uuid::text,$3,$4,$5,
       CASE WHEN $5::uuid IS NOT NULL THEN now()+interval '1 hour' END,CASE WHEN $5::uuid IS NULL THEN now() END,24)`,
    [
      id,
      tenant,
      running ? "RUNNING" : "SUCCEEDED",
      running ? "LOCAL" : "DONE",
      running ? randomUUID() : null,
    ],
  );
  return id;
}

async function addItem(admin, options) {
  const { tenant, connection, item, target, jobs, index } = options;
  const { media } = item;
  await admin.query(
    `INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,provider_event_id_sha256,event_type,payload,
       payload_sha256,status,processed_at,governing_rule_set_id)
     VALUES($1,$2,$3,'WAHA',$4,$5,'message','{}',$5,'PROCESSED',now(),$6)`,
    [
      item.event,
      tenant,
      connection,
      item.external,
      sha256(item.external),
      options.ruleSet,
    ],
  );
  await admin.query(
    `INSERT INTO normalized_messages(id,tenant_id,event_inbox_id,connection_id,external_message_id,external_group_id,
       external_participant_id,message_text,quoted_external_message_id,provider_timestamp,processing_status)
     VALUES($1,$2,$3,$4,$5,$6,$7,'/close','quoted',now()+$8*interval '1 second','COMPLETE')`,
    [
      item.message,
      tenant,
      item.event,
      connection,
      item.external,
      GROUP,
      PARTICIPANT,
      index,
    ],
  );
  await admin.query(
    "INSERT INTO message_links(tenant_id,connection_id,external_message_id,zammad_ticket_id,direction) VALUES($1,$2,$3,$4,'INBOUND')",
    [tenant, connection, item.external, TICKET],
  );
  await admin.query(
    `INSERT INTO rule_match_observations(tenant_id,event_inbox_id,group_binding_id,rule_set_id,trigger_rule_id,matched_reference_count,evaluated_at)
     VALUES($1,$2,$3,$4,$5,1,now())`,
    [tenant, item.event, options.binding, options.ruleSet, options.rule],
  );
  await admin.query(
    `INSERT INTO ticket_event_executions(tenant_id,correlation_id,event,source_sha256,mode,state,completed_at)
     VALUES($1,$2,'reference_received',$3,'LEGACY','APPLIED',now())`,
    [
      tenant,
      options.correlation,
      ticketEventSourceHash("INBOUND", connection, item.external),
    ],
  );
  await admin.query(
    `INSERT INTO media_objects(id,tenant_id,sha256,object_key,mime_type,byte_size,scan_state,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,'CLEAN',$7)`,
    [
      media.id,
      tenant,
      media.sha256,
      media.objectKey,
      media.mimeType,
      media.byteSize,
      media.expiresAt,
    ],
  );
  if (!target.state) return;
  const digest = (
    await admin.query(
      `SELECT app.meta_coexistence_subject_digest(app_id,phone_id,$2) AS value
         FROM meta_coexistence_contexts WHERE id=$1`,
      [options.context, item.subject],
    )
  ).rows[0].value;
  for (const [type, id] of [
    ["NORMALIZED_MESSAGE", item.message],
    ["MEDIA_OBJECT", media.id],
    ["META_COEXISTENCE_SUBJECT_CUTOFF", digest],
  ])
    await admin.query(
      `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256,state)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [
        target.foreign ? options.foreign : tenant,
        target.foreign
          ? jobs.foreign
          : target.running
            ? jobs.running
            : jobs.finished,
        target.type ?? type,
        id,
        sha256(id),
        target.state,
      ],
    );
}
