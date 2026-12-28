import type { PoolClient } from "pg";
import {
  coexistenceHash,
  coexistenceSubjectDigest,
  type CoexistenceUnit,
} from "../../../packages/core/src/meta-coexistence.js";
import type { InboundEvent } from "./types.js";

const COEXISTENCE_BATCH_SIZE = 100;

type MessageState = {
  id: string;
  external_message_id: string;
  subject_digest: string;
  direction: string;
  content_sha256: string;
  message_type: string;
  media_id: string | null;
  message_text?: string | null;
};

type MessageInsert = {
  externalMessageId: string;
  subjectDigest: string;
  subjectPhone: string;
  direction: string;
  source: string;
  timestamp: number;
  messageType: string;
  messageText: string | null;
  mediaId: string | null;
  quotedId: string | null;
  contentSha256: string;
  phase: number | null;
  chunkOrder: number | null;
};

type ContactWrite = {
  subjectDigest: string;
  subjectPhone: string | null;
  displayName: string | null;
  action: string;
  timestamp: number;
  contentSha256: string;
  redacted: boolean;
};

/** Inert projection only. This module has no provider, bot, delivery or native identity dependencies. */
export async function projectCoexistence(
  client: PoolClient,
  event: InboundEvent,
  leaseId: string,
  appId: string,
) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `privacy:${event.tenantId}`,
  ]);
  const inbox = (
    await client.query<{
      payload: CoexistenceUnit;
      payload_sha256: string;
      context_id: string;
      received_at: Date;
    }>(
      `SELECT inbox.payload,inbox.payload_sha256,
    inbox.meta_coexistence_admission->>'contextId' AS context_id,inbox.received_at
    FROM event_inbox inbox WHERE tenant_id=$1 AND id=$2 AND connection_id=$3 AND provider='META'
      AND event_type=$4 AND status='PROCESSING' AND lease_id=$5 AND lease_expires_at>=clock_timestamp()
      AND meta_coexistence_admission->>'appId'=$6
      AND meta_coexistence_admission->>'sourceSha256'=payload_sha256
      AND meta_coexistence_admission->>'typedSha256'=encode(sha256(convert_to(payload::text,'UTF8')),'hex') FOR UPDATE`,
      [
        event.tenantId,
        event.id,
        event.connectionId,
        event.eventType,
        leaseId,
        appId,
      ],
    )
  ).rows[0];
  if (!inbox) throw new Error("Business app inbox lease or admission changed");
  const unit = inbox.payload;
  const context = (
    await client.query<{
      id: string;
      app_id: string;
      phone_id: string;
      consent_history: boolean;
      consent_contacts: boolean;
      consent_echoes: boolean;
      history_observation: string;
      resolved_case_days: number;
      unmatched_diagnostic_hours: number;
      retention_state: string;
    }>(
      `SELECT context.*,
      policy.resolved_case_days,policy.unmatched_diagnostic_hours,policy.state AS retention_state
    FROM meta_coexistence_contexts context JOIN retention_policies policy ON policy.tenant_id=context.tenant_id
    JOIN connections connection ON connection.tenant_id=context.tenant_id AND connection.id=context.connection_id
    JOIN provider_sessions session ON session.tenant_id=context.tenant_id AND session.id=context.provider_session_id
    JOIN webhook_routes route ON route.tenant_id=context.tenant_id AND route.connection_id=context.connection_id AND route.reservation_release_id IS NULL
    WHERE context.tenant_id=$1 AND context.id=$2 AND context.connection_id=$3 AND context.app_id=$4
      AND context.phone_id=$5 AND context.waba_id=$6 AND context.business_phone=$7
      AND connection.state='WORKING' AND session.state='WORKING' AND session.ownership_state='ACTIVE'
      AND session.opaque_session_id=context.phone_id AND session.provider_state_data->>'wabaId'=context.waba_id
      AND session.provider_state_data->'metaAccountProof'->>'credentialFingerprint'=context.credential_fingerprint
      AND route.state='ACTIVE' AND route.external_key=context.phone_id AND context.consent_echoes
      AND EXISTS(SELECT 1 FROM app.meta_lifecycle_guard(context.connection_id,session.id,context.phone_id,context.waba_id,context.app_id,
        COALESCE((session.provider_state_data->'metaLifecycle'->>'revision')::integer,0)) WHERE revision_matches AND NOT unresolved_hold)
    FOR UPDATE OF context`,
      [
        event.tenantId,
        inbox.context_id,
        event.connectionId,
        appId,
        unit.phoneId,
        unit.wabaId,
        unit.businessPhone,
      ],
    )
  ).rows[0];
  if (
    !context ||
    (unit.kind === "CONTACTS"
      ? !context.consent_contacts
      : unit.kind !== "ECHO" && !context.consent_history)
  ) {
    await finish(
      client,
      event,
      leaseId,
      "IGNORED",
      "META_COEXISTENCE_CAPTURE_STOPPED",
    );
    return;
  }
  if (
    unit.schemaVersion !== 1 ||
    event.eventType !== `meta.coexistence.${unit.kind.toLowerCase()}` ||
    !Array.isArray(unit.messages) ||
    !Array.isArray(unit.contacts)
  ) {
    throw new Error("Business app typed admission is invalid");
  }
  await client.query("SAVEPOINT coexistence_projection");
  let pending = false,
    conflict = false;
  if (
    context.history_observation === "DECLINED" &&
    ["HISTORY", "HISTORY_MEDIA"].includes(unit.kind)
  )
    conflict = true;
  const messageDecisions = await loadSubjectDecisions(
    client,
    context.id,
    unit.kind,
    unit.messages,
    context.retention_state === "ACTIVE",
    context.resolved_case_days,
  );
  const eligibleMessages = messageDecisions.filter(
    (row) => !row.blocked && !row.expired,
  );
  const messageIds = [
    ...new Set(eligibleMessages.map((row) => row.message.id)),
  ];
  const normalizedConflicts = new Set<string>(
    (
      await client.query<{ external_message_id: string }>(
        `SELECT requested.external_message_id
       FROM unnest($3::text[]) requested(external_message_id)
       JOIN normalized_messages live ON live.tenant_id=$1 AND live.connection_id=$2
        AND live.external_message_id=requested.external_message_id
      JOIN jsonb_to_recordset($4::jsonb) input(external_message_id text,direction text,subject text,message_type text,message_text text)
        ON input.external_message_id=live.external_message_id
      WHERE live.from_me<> (input.direction='OUTBOUND')
        OR NOT app.meta_direct_participant_matches($2,live.external_participant_id,input.subject)
        OR (input.message_type='text' AND live.message_text IS DISTINCT FROM input.message_text)
      ORDER BY requested.external_message_id`,
        [
          event.tenantId,
          event.connectionId,
          messageIds,
          JSON.stringify(
            eligibleMessages.map(({ message }) => ({
              external_message_id: message.id,
              direction: message.direction,
              subject: message.subject,
              message_type: message.type,
              message_text: message.text,
            })),
          ),
        ],
      )
    ).rows.map((row) => row.external_message_id),
  );
  const existingMessages = new Map<string, MessageState>(
    (
      await client.query<MessageState>(
        `SELECT id,external_message_id,subject_digest,direction,content_sha256,message_type,media_id,message_text
       FROM meta_coexistence_messages
      WHERE tenant_id=$1 AND context_id=$2 AND external_message_id=ANY($3::text[])
      ORDER BY external_message_id,id FOR UPDATE`,
        [event.tenantId, context.id, messageIds],
      )
    ).rows.map((row) => [row.external_message_id, row]),
  );
  const inserts: MessageInsert[] = [],
    mediaUpdates: MessageState[] = [],
    echoUpdates: string[] = [],
    echoExternalUpdates: string[] = [];
  for (const decision of messageDecisions) {
    if (decision.blocked || decision.expired) continue;
    const message = decision.message,
      subject = coexistenceSubjectDigest(
        event.tenantId,
        context.app_id,
        context.phone_id,
        message.subject,
      ),
      hash = coexistenceHash(message);
    if (normalizedConflicts.has(message.id)) {
      conflict = true;
      continue;
    }
    const existing = existingMessages.get(message.id);
    if (unit.kind === "HISTORY_MEDIA") {
      if (!existing) {
        pending = true;
        continue;
      }
      if (
        existing.subject_digest !== subject ||
        (existing.message_type !== "media_placeholder" &&
          existing.media_id !== message.mediaId)
      ) {
        conflict = true;
        continue;
      }
      if (existing.message_type === "media_placeholder") {
        existing.media_id = message.mediaId;
        existing.message_type = message.type;
        existing.message_text = message.text;
        mediaUpdates.push(existing);
      }
      continue;
    }
    if (existing) {
      if (
        existing.subject_digest !== subject ||
        existing.direction !== message.direction ||
        existing.content_sha256 !== hash
      )
        conflict = true;
      else if (unit.kind === "ECHO") {
        if (existing.id.startsWith("pending:"))
          echoExternalUpdates.push(message.id);
        else echoUpdates.push(existing.id);
      }
      continue;
    }
    const insert: MessageInsert = {
      externalMessageId: message.id,
      subjectDigest: subject,
      subjectPhone: message.subject,
      direction: message.direction,
      source: unit.kind === "ECHO" ? "ECHO" : "HISTORY",
      timestamp: message.timestamp,
      messageType: message.type,
      messageText: message.text,
      mediaId: message.mediaId,
      quotedId: message.quotedId,
      contentSha256: hash,
      phase: unit.phase,
      chunkOrder: unit.chunkOrder,
    };
    inserts.push(insert);
    existingMessages.set(message.id, {
      id: `pending:${message.id}`,
      external_message_id: message.id,
      subject_digest: subject,
      direction: message.direction,
      content_sha256: hash,
      message_type: message.type,
      media_id: message.mediaId,
      message_text: message.text,
    });
  }
  if (inserts.length)
    await writeMessageInserts(
      client,
      event,
      context,
      inbox.payload_sha256,
      inserts,
    );
  if (mediaUpdates.length)
    await writeMediaUpdates(client, event.tenantId, mediaUpdates);
  if (echoUpdates.length)
    await client.query(
      "UPDATE meta_coexistence_messages SET echo_observed=true WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
      [event.tenantId, echoUpdates],
    );
  if (echoExternalUpdates.length)
    await client.query(
      "UPDATE meta_coexistence_messages SET echo_observed=true WHERE tenant_id=$1 AND context_id=$2 AND external_message_id=ANY($3::text[])",
      [event.tenantId, context.id, echoExternalUpdates],
    );

  const contactDecisions = await loadContactDecisions(
    client,
    context.id,
    unit.contacts,
    context.retention_state === "ACTIVE",
    context.resolved_case_days,
  );
  const eligibleContacts = contactDecisions.filter((row) => !row.blocked);
  const contactDigests = [
    ...new Set(
      eligibleContacts.map(({ contact }) =>
        coexistenceSubjectDigest(
          event.tenantId,
          context.app_id,
          context.phone_id,
          contact.subject,
        ),
      ),
    ),
  ];
  const oldContacts = new Map<
    string,
    { provider_timestamp: Date; content_sha256: string }
  >(
    (
      await client.query<{
        subject_digest: string;
        provider_timestamp: Date;
        content_sha256: string;
      }>(
        `SELECT subject_digest,provider_timestamp,content_sha256 FROM meta_coexistence_contacts
      WHERE tenant_id=$1 AND context_id=$2 AND subject_digest=ANY($3::text[])
      ORDER BY subject_digest FOR UPDATE`,
        [event.tenantId, context.id, contactDigests],
      )
    ).rows.map((row) => [row.subject_digest, row]),
  );
  const contactWrites: ContactWrite[] = [];
  for (const decision of eligibleContacts) {
    const contact = decision.contact,
      digest = coexistenceSubjectDigest(
        event.tenantId,
        context.app_id,
        context.phone_id,
        contact.subject,
      ),
      hash = coexistenceHash(contact),
      old = oldContacts.get(digest);
    if (old && old.provider_timestamp.getTime() >= contact.timestamp * 1000) {
      if (
        old.provider_timestamp.getTime() === contact.timestamp * 1000 &&
        old.content_sha256 !== hash
      )
        conflict = true;
      continue;
    }
    const write: ContactWrite = {
      subjectDigest: digest,
      subjectPhone: decision.expired ? null : contact.subject,
      displayName: decision.expired ? null : contact.name,
      action: contact.action,
      timestamp: contact.timestamp,
      contentSha256: hash,
      redacted: decision.expired,
    };
    contactWrites.push(write);
    oldContacts.set(digest, {
      provider_timestamp: new Date(contact.timestamp * 1000),
      content_sha256: hash,
    });
  }
  if (contactWrites.length)
    await writeContactUpserts(client, event, context.id, contactWrites);
  if (pending || conflict) {
    await client.query("ROLLBACK TO SAVEPOINT coexistence_projection");
    const expiredPending =
      Date.now() - inbox.received_at.getTime() >=
        context.unmatched_diagnostic_hours * 3_600_000 || event.attempts >= 8;
    if (pending && !conflict && !expiredPending) {
      await client.query(
        `UPDATE event_inbox SET status='FAILED_RETRYABLE',available_at=clock_timestamp()+interval '5 minutes',
        safe_error='META_COEXISTENCE_MEDIA_PENDING',lease_id=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
        WHERE tenant_id=$1 AND id=$2 AND lease_id=$3`,
        [event.tenantId, event.id, leaseId],
      );
      return;
    }
    await client.query(
      `UPDATE meta_coexistence_contexts SET history_observation='PARTIAL',hold_reason=$3,last_activity_at=clock_timestamp()
      WHERE tenant_id=$1 AND id=$2`,
      [
        event.tenantId,
        context.id,
        conflict ? "REVIEW_REQUIRED" : "MEDIA_UNAVAILABLE",
      ],
    );
    await finish(
      client,
      event,
      leaseId,
      "IGNORED",
      conflict
        ? "META_COEXISTENCE_CONFLICT"
        : "META_COEXISTENCE_MEDIA_UNAVAILABLE",
    );
    return;
  }
  await client.query(
    `UPDATE meta_coexistence_contexts SET history_observation=CASE
      WHEN $3='DECLINED' THEN 'DECLINED' WHEN history_observation IN('DECLINED','PARTIAL') THEN history_observation
      WHEN $4=100 THEN 'PROVIDER_FINISHED' WHEN $3='HISTORY' AND history_observation='WAITING' THEN 'RECEIVING' ELSE history_observation END,
    provider_progress=CASE WHEN $4::integer IS NULL THEN provider_progress ELSE GREATEST(COALESCE(provider_progress,0),$4) END,
    processed_chunks=processed_chunks+CASE WHEN $3='HISTORY' THEN 1 ELSE 0 END,last_activity_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND id=$2`,
    [event.tenantId, context.id, unit.kind, unit.progress],
  );
  await finish(client, event, leaseId, "PROCESSED", null);
}
async function loadSubjectDecisions(
  client: PoolClient,
  contextId: string,
  kind: string,
  messages: CoexistenceUnit["messages"],
  retentionActive: boolean,
  resolvedCaseDays: number,
) {
  if (!messages.length)
    return [] as {
      message: CoexistenceUnit["messages"][number];
      blocked: boolean;
      expired: boolean;
    }[];
  const values = JSON.stringify(
    messages.map((message) => ({
      subject: message.subject,
      timestamp: message.timestamp,
    })),
  );
  const rows = (
    await client.query<{
      subject: string;
      timestamp: number;
      blocked: boolean;
      expired: boolean;
    }>(
      `WITH decisions AS (
       SELECT input.subject,input.timestamp,
         COALESCE(app.meta_coexistence_subject_blocked($1,input.subject,$2,to_timestamp(input.timestamp)),true) AS blocked
         FROM jsonb_to_recordset($5::jsonb) input(subject text,timestamp bigint)
     ) SELECT decisions.subject,decisions.timestamp,decisions.blocked,
       ($3::boolean AND NOT decisions.blocked AND to_timestamp(decisions.timestamp)<clock_timestamp()-make_interval(days=>$4)
         AND NOT app.has_applicable_privacy_hold('PARTICIPANT',decisions.subject)) AS expired
       FROM decisions ORDER BY decisions.subject,decisions.timestamp`,
      [contextId, kind, retentionActive, resolvedCaseDays, values],
    )
  ).rows;
  const byKey = new Map(
    rows.map((row) => [`${row.subject}\0${row.timestamp}`, row]),
  );
  return messages.map((message) => {
    const row = byKey.get(`${message.subject}\0${message.timestamp}`);
    return {
      message,
      blocked: row?.blocked !== false,
      expired: row?.expired === true,
    };
  });
}

async function loadContactDecisions(
  client: PoolClient,
  contextId: string,
  contacts: CoexistenceUnit["contacts"],
  retentionActive: boolean,
  resolvedCaseDays: number,
) {
  if (!contacts.length)
    return [] as {
      contact: CoexistenceUnit["contacts"][number];
      blocked: boolean;
      expired: boolean;
    }[];
  const rows = (
    await client.query<{
      subject: string;
      timestamp: number;
      blocked: boolean;
      expired: boolean;
    }>(
      `WITH decisions AS (
       SELECT input.subject,input.timestamp,
         COALESCE(app.meta_coexistence_subject_blocked($1,input.subject,'CONTACTS',to_timestamp(input.timestamp)),true) AS blocked
         FROM jsonb_to_recordset($4::jsonb) input(subject text,timestamp bigint)
     ) SELECT decisions.subject,decisions.timestamp,decisions.blocked,
       ($2::boolean AND NOT decisions.blocked AND to_timestamp(decisions.timestamp)<clock_timestamp()-make_interval(days=>$3)
         AND NOT app.has_applicable_privacy_hold('PARTICIPANT',decisions.subject)) AS expired
       FROM decisions ORDER BY decisions.subject,decisions.timestamp`,
      [
        contextId,
        retentionActive,
        resolvedCaseDays,
        JSON.stringify(
          contacts.map((contact) => ({
            subject: contact.subject,
            timestamp: contact.timestamp,
          })),
        ),
      ],
    )
  ).rows;
  const byKey = new Map(
    rows.map((row) => [`${row.subject}\0${row.timestamp}`, row]),
  );
  return contacts.map((contact) => {
    const row = byKey.get(`${contact.subject}\0${contact.timestamp}`);
    return {
      contact,
      blocked: row?.blocked !== false,
      expired: row?.expired === true,
    };
  });
}

async function writeMessageInserts(
  client: PoolClient,
  event: InboundEvent,
  context: { id: string },
  sourceSha256: string,
  writes: MessageInsert[],
) {
  for (
    let offset = 0;
    offset < writes.length;
    offset += COEXISTENCE_BATCH_SIZE
  ) {
    const batch = writes.slice(offset, offset + COEXISTENCE_BATCH_SIZE);
    await client.query(
      `INSERT INTO meta_coexistence_messages(tenant_id,context_id,connection_id,external_message_id,subject_digest,subject_phone,
      direction,source,provider_timestamp,message_type,message_text,media_id,quoted_id,content_sha256,source_event_id,source_sha256,phase,chunk_order)
      SELECT $1,$2,$3,input.external_message_id,input.subject_digest,input.subject_phone,input.direction,input.source,to_timestamp(input.timestamp),input.message_type,
        input.message_text,input.media_id,input.quoted_id,input.content_sha256,$4,$5,input.phase,input.chunk_order
      FROM jsonb_to_recordset($6::jsonb) input(external_message_id text,subject_digest text,subject_phone text,direction text,source text,timestamp bigint,message_type text,message_text text,media_id text,quoted_id text,content_sha256 text,phase integer,chunk_order integer)`,
      [
        event.tenantId,
        context.id,
        event.connectionId,
        event.id,
        sourceSha256,
        JSON.stringify(batch),
      ],
    );
  }
}

async function writeMediaUpdates(
  client: PoolClient,
  tenantId: string,
  updates: MessageState[],
) {
  for (
    let offset = 0;
    offset < updates.length;
    offset += COEXISTENCE_BATCH_SIZE
  ) {
    const batch = updates.slice(offset, offset + COEXISTENCE_BATCH_SIZE);
    await client.query(
      `UPDATE meta_coexistence_messages message SET media_id=input.media_id,message_type=input.message_type,message_text=input.message_text
      FROM jsonb_to_recordset($2::jsonb) input(id uuid,media_id text,message_type text,message_text text)
      WHERE message.tenant_id=$1 AND message.id=input.id`,
      [tenantId, JSON.stringify(batch)],
    );
  }
}

async function writeContactUpserts(
  client: PoolClient,
  event: InboundEvent,
  contextId: string,
  writes: ContactWrite[],
) {
  for (
    let offset = 0;
    offset < writes.length;
    offset += COEXISTENCE_BATCH_SIZE
  ) {
    const batch = writes.slice(offset, offset + COEXISTENCE_BATCH_SIZE);
    await client.query(
      `INSERT INTO meta_coexistence_contacts(tenant_id,context_id,subject_digest,subject_phone,display_name,action,provider_timestamp,content_sha256,source_event_id,redacted_at)
      SELECT $1,$2,input.subject_digest,input.subject_phone,input.display_name,input.action,to_timestamp(input.timestamp),input.content_sha256,$3,CASE WHEN input.redacted THEN clock_timestamp() END
      FROM jsonb_to_recordset($4::jsonb) input(subject_digest text,subject_phone text,display_name text,action text,timestamp bigint,content_sha256 text,redacted boolean)
      ON CONFLICT(tenant_id,context_id,subject_digest) DO UPDATE SET subject_phone=EXCLUDED.subject_phone,display_name=EXCLUDED.display_name,
        action=EXCLUDED.action,provider_timestamp=EXCLUDED.provider_timestamp,content_sha256=EXCLUDED.content_sha256,source_event_id=EXCLUDED.source_event_id,redacted_at=EXCLUDED.redacted_at`,
      [event.tenantId, contextId, event.id, JSON.stringify(batch)],
    );
  }
}
async function finish(
  client: PoolClient,
  event: InboundEvent,
  leaseId: string,
  status: string,
  reason: string | null,
) {
  const result = await client.query(
    `UPDATE event_inbox SET status=$4,payload='{}',provider_event_id='redacted:'||provider_event_id_sha256,
    safe_error=$5,processed_at=clock_timestamp(),lease_id=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND id=$2 AND lease_id=$3`,
    [event.tenantId, event.id, leaseId, status, reason],
  );
  if (result.rowCount !== 1)
    throw new Error("Business app inbox lease was lost");
}
