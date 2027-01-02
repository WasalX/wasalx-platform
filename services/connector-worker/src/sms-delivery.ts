import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { z } from "zod";
import { smsPresetIdentities } from "../../../packages/connectors/src/sms-presets.js";
import {
  twilioMessageSid,
  type TwilioSmsDependencies,
} from "../../../packages/connectors/src/sms/twilio.js";
import {
  unifonicMessageId,
  unifonicProvider,
  type decodeUnifonicDlr,
} from "../../../packages/connectors/src/sms/unifonic.js";
import type { UnifonicSmsDependencies } from "../../../packages/connectors/src/sms/unifonic-adapter.js";
import type { VonageSmsDependencies } from "../../../packages/connectors/src/sms/vonage-adapter.js";
import { vonageId } from "../../../packages/connectors/src/sms/vonage-webhook.js";
import {
  vonagePartStatus,
  vonageProvider,
  type VonageSubmission,
} from "../../../packages/connectors/src/sms/vonage.js";
import {
  CanonicalReceiptSchema,
  type CanonicalMessage,
  type CanonicalReceipt,
} from "../../../packages/core/src/messaging-contract.js";
import { normalizeSmsE164 } from "../../../packages/core/src/sms.js";

type Scope = { tenantId: string; connectionId: string };
type Binding = Scope & {
  revisionId: string;
  connectionVersion: string;
  provider: string;
};
type Route = Binding & { routeId: string; routeVersion: string };
type Work<T> = (client: PoolClient) => Promise<T>;
type Transaction = <T>(run: Work<T>) => Promise<T>;
type AdmitMessage = (
  client: PoolClient,
  message: CanonicalMessage,
) => Promise<unknown>;
type PersistWebhook = VonageSmsDependencies["persistWebhook"];
type ResolveDelivery = TwilioSmsDependencies["resolveDelivery"];
type Part = {
  external_id: string;
  status: "SENT" | "DELIVERED" | "FAILED" | null;
};
const twilioProvider = smsPresetIdentities.twilioSms!.id;
const outcomes = z.enum(["ACCEPTED", "PARTIAL", "UNKNOWN", "REJECTED"]);
const partIds = new Map([
  [vonageProvider, vonageId],
  [twilioProvider, twilioMessageSid],
  [unifonicProvider, unifonicMessageId],
]);

function invalid(): never {
  throw new Error("SMS delivery binding unavailable");
}

function checkScope(scope: Scope, input: Scope) {
  if (
    scope.tenantId !== input.tenantId ||
    scope.connectionId !== input.connectionId
  )
    invalid();
}

// Read the exact outbound addresses from the original canonical handoff.
// The handoff may carry the row UUID or the carrier ID. Reject a collision
// before filtering redacted/expired rows, including during receipt lookup.
const smsSource = `
  JOIN messaging_conversations v ON v.tenant_id=delivery.tenant_id AND v.id=delivery.messaging_conversation_record_id
    AND v.connection_id=delivery.messaging_connection_id AND v.external_conversation_id=delivery.messaging_conversation_id
  JOIN messaging_messages m ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id
    AND m.id=(SELECT min(src.id::text)::uuid FROM messaging_messages src
      WHERE src.tenant_id=v.tenant_id AND src.conversation_id=v.id
        AND (src.external_message_id=delivery.messaging_message_id OR
          src.id=CASE WHEN delivery.messaging_message_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
                      THEN delivery.messaging_message_id::uuid END)
      HAVING count(*)=1)
  JOIN messaging_participant_addresses a ON a.tenant_id=m.tenant_id AND a.conversation_id=v.id
    AND a.id=m.sender_address_id`;
const smsRecipient = `CASE WHEN m.direction='INBOUND' THEN a.address_value
  ELSE m.recipient_addresses#>>'{0,value}' END`;
const activeSource = `
  AND delivery.channel_type='SMS' AND delivery.connection_id IS NULL AND delivery.content_redacted_at IS NULL
  AND a.address_sha256=encode(sha256(convert_to(a.address_value,'UTF8')),'hex')
  AND a.address_type='PHONE' AND jsonb_array_length(m.recipient_addresses)=1
  AND m.recipient_addresses#>>'{0,type}'='PHONE' AND m.redacted_at IS NULL
  AND (coalesce(least(m.retention_expires_at,v.retention_expires_at,a.retention_expires_at),'infinity')>clock_timestamp())
  AND NOT app.delivery_has_active_privacy_target(delivery.id)
  AND NOT EXISTS (SELECT 1 FROM privacy_job_targets t WHERE t.tenant_id=delivery.tenant_id
    AND (t.target_type,t.target_id) IN (('MESSAGING_CONVERSATION',v.id::text),
      ('MESSAGING_MESSAGE',m.id::text),('MESSAGING_PARTICIPANT_ADDRESS',a.id::text))
    AND t.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
  FOR UPDATE OF delivery FOR SHARE OF v,m,a`;
type Source = {
  id: string;
  source: string;
  attempt: string;
  sender: string;
  recipient: string;
  state: string;
};
const addresses = `delivery.id,m.id AS source,t.id AS attempt,
  CASE WHEN delivery.attempts=t.attempt_number THEN delivery.state ELSE 'OUTCOME_UNKNOWN' END AS state,${smsRecipient} AS recipient,
  CASE WHEN m.direction='INBOUND' THEN m.recipient_addresses#>>'{0,value}' ELSE a.address_value END AS sender`;

// The dispatcher's send-only client exposes no connection lifecycle methods.
type SubmissionClient = {
  getTransactionStatus: PoolClient["getTransactionStatus"];
  query<T extends QueryResultRow>(
    sql: string,
    args: unknown[],
  ): Promise<QueryResult<T>>;
};

async function lockBinding(
  client: SubmissionClient,
  b: Binding,
  route?: Route,
) {
  if (client.getTransactionStatus() !== "T" || !partIds.has(b.provider))
    invalid();
  const result = await client.query(
    `SELECT 1 WHERE $1=app.current_tenant_id() AND app.lock_sms_binding($2,$3,$4,$5)
      AND current_setting('transaction_isolation')='read committed'
      AND pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||app.current_tenant_id()::text,0))
      AND ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM messaging_webhook_routes
        WHERE tenant_id=$1 AND connection_id=$2 AND id=$6 AND version=$7 AND state='ACTIVE' FOR SHARE))`,
    [
      b.tenantId,
      b.connectionId,
      b.revisionId,
      b.connectionVersion,
      b.provider,
      route?.routeId,
      route?.routeVersion,
    ],
  );
  if (result.rowCount !== 1) invalid();
}

function validateSubmission(provider: string, s: VonageSubmission) {
  const schema = partIds.get(provider);
  const { partIds: ids, outcome, errorCodes } = s;
  if (
    !schema ||
    !outcomes.safeParse(outcome).success ||
    !s.recipient ||
    normalizeSmsE164(s.recipient) !== s.recipient ||
    s.retryable !== false ||
    !Array.isArray(ids) ||
    new Set(ids).size !== ids.length ||
    !ids.every((id) => schema.safeParse(id).success) ||
    !Array.isArray(errorCodes) ||
    !errorCodes.every(
      (code) => typeof code === "string" && /^[1-9]\d{0,4}$/u.test(code),
    ) ||
    (provider !== vonageProvider &&
      (ids.length > 1 || outcome === "PARTIAL")) ||
    (outcome === "REJECTED" && ids.length) ||
    (outcome === "ACCEPTED" && (!ids.length || errorCodes.length)) ||
    (outcome === "PARTIAL" && (!ids.length || !errorCodes.length))
  )
    invalid();
}

/** Supply only inside the dispatcher transaction holding the SENDING lease.
 * Any failed write leaves the attempt uncertain. Never call transport here. */
export function createSmsSubmissionWriter(
  client: SubmissionClient,
  binding: Binding,
  job: { id: string; attempts: number; lease: string },
): VonageSmsDependencies["recordSubmission"] {
  return async (input) => {
    checkScope(binding, input);
    if (input.messageId !== job.id) invalid();
    const { tenantId, connectionId, revisionId, provider } = binding;
    const { submission: s, sender } = input;
    validateSubmission(provider, s);
    await lockBinding(client, binding);
    const source = (
      await client.query<Source>(
        `SELECT ${addresses} FROM delivery_outbox delivery ${smsSource}
       JOIN delivery_attempts t ON t.tenant_id=delivery.tenant_id AND t.delivery_id=delivery.id
       WHERE delivery.tenant_id=$1 AND delivery.messaging_connection_id=$2 AND delivery.id=$3 AND delivery.lease_id=$4
         AND delivery.state='SENDING' AND delivery.attempts=$5 AND t.attempt_number=$5
         AND t.state='SENDING' AND t.finished_at IS NULL ${activeSource}`,
        [tenantId, connectionId, job.id, job.lease, job.attempts],
      )
    ).rows[0];
    if (!source || source.sender !== sender || source.recipient !== s.recipient)
      invalid();
    const saved = await client.query(
      `WITH added AS (
         INSERT INTO sms_submissions (tenant_id,id,connection_id,revision_id,source_id,provider,outcome,error_codes,recipient_binding,attempt_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,app.sms_recipient_binding($2,$10),$11)
         ON CONFLICT (tenant_id,attempt_id) DO NOTHING RETURNING id
       ), parts AS (
         INSERT INTO sms_delivery_parts (tenant_id,connection_id,delivery_id,external_id,position,attempt_id)
         SELECT $1,$3,added.id,p.external_id,p.n,$11 FROM added
           CROSS JOIN unnest($9::text[]) WITH ORDINALITY p(external_id,n)
       )
       SELECT id FROM added UNION ALL
       SELECT id FROM sms_submissions WHERE tenant_id=$1 AND id=$2 AND connection_id=$3 AND revision_id=$4
         AND attempt_id=$11 AND source_id=$5 AND provider=$6 AND outcome=$7 AND error_codes=$8
         AND recipient_binding=app.sms_recipient_binding($2,$10)
         AND ARRAY(SELECT external_id FROM sms_delivery_parts WHERE tenant_id=$1 AND attempt_id=$11 ORDER BY position)=$9`,
      [
        tenantId,
        job.id,
        connectionId,
        revisionId,
        source.source,
        provider,
        s.outcome,
        s.errorCodes,
        s.partIds,
        s.recipient,
        source.attempt,
      ],
    );
    if (saved.rowCount !== 1) invalid();
  };
}

async function lockSubmission(
  client: PoolClient,
  route: Route,
  externalId: string,
) {
  const { tenantId, connectionId, revisionId, provider } = route;
  const {
    rows: [stored],
  } = await client.query<
    Source & {
      outcome: VonageSubmission["outcome"];
      error_codes: string[];
      external_message_id: string | null;
    }
  >(
    `SELECT ${addresses},delivery.external_message_id,s.outcome,s.error_codes
     FROM sms_delivery_parts p JOIN sms_submissions s
       ON s.tenant_id=p.tenant_id AND s.connection_id=p.connection_id AND s.id=p.delivery_id AND s.attempt_id=p.attempt_id
     JOIN delivery_outbox delivery ON delivery.tenant_id=s.tenant_id AND delivery.id=s.id AND delivery.messaging_connection_id=s.connection_id
     JOIN delivery_attempts t ON t.tenant_id=s.tenant_id AND t.id=s.attempt_id AND t.delivery_id=delivery.id
     ${smsSource}
     WHERE p.tenant_id=$1 AND p.connection_id=$2 AND p.external_id=$3
       AND s.revision_id=$4 AND s.provider=$5 AND s.source_id=m.id
       AND s.recipient_binding=app.sms_recipient_binding(s.id,${smsRecipient}) ${activeSource}`,
    [tenantId, connectionId, externalId, revisionId, provider],
  );
  // A callback may beat the commit of a successful send. Roll back its nonce.
  if (!stored) throw new Error("Missing SMS submission");
  // Fresh snapshot after taking the delivery lock, including sibling updates
  // that committed while this transaction waited for the lock.
  const { rows: parts } = await client.query<Part>(
    "SELECT external_id,status FROM sms_delivery_parts WHERE tenant_id=$1 AND attempt_id=$2 ORDER BY position",
    [tenantId, stored.attempt],
  );
  if (
    !parts.some((p) => p.external_id === externalId) ||
    (stored.outcome === "ACCEPTED" &&
      stored.state !== "OUTCOME_UNKNOWN" &&
      stored.external_message_id !== parts[0].external_id)
  )
    invalid();
  const submission: VonageSubmission = {
    recipient: stored.recipient,
    // A timeout can quarantine an otherwise accepted response. Preserve
    // its part evidence without promoting the uncertain aggregate.
    outcome:
      stored.state === "OUTCOME_UNKNOWN" && stored.outcome === "ACCEPTED"
        ? "UNKNOWN"
        : stored.outcome,
    partIds: parts.map((p) => p.external_id),
    errorCodes: stored.error_codes,
    retryable: false,
  };
  return {
    tenantId,
    connectionId,
    messageId: stored.id,
    attempt: stored.attempt,
    sender: stored.sender,
    submission,
    deliveredPartIds: parts
      .filter((p) => p.status === "DELIVERED")
      .map((p) => p.external_id),
    failed:
      stored.state === "FAILED_TERMINAL" ||
      parts.some((p) => p.status === "FAILED"),
    state: stored.state,
  };
}

async function apply(
  client: PoolClient,
  stored: Awaited<ReturnType<typeof lockSubmission>>,
  externalId: string,
  status: NonNullable<Part["status"]>,
  receivedAt: string,
  receipt?: CanonicalReceipt,
) {
  const { tenantId, messageId, submission } = stored;
  // A failed multipart send may still have outstanding siblings. Record
  // their evidence without ever reopening the aggregate.
  if (!["SENT", "OUTCOME_UNKNOWN", "FAILED_TERMINAL"].includes(stored.state))
    return false;
  const changed = await client.query(
    `UPDATE sms_delivery_parts SET status=$4,received_at=$5
      WHERE tenant_id=$1 AND attempt_id=$2 AND external_id=$3
        AND (status IS NULL OR (status='SENT' AND $4<>'SENT') OR (status='DELIVERED' AND $4='FAILED'))`,
    [tenantId, stored.attempt, externalId, status, receivedAt],
  );
  if (
    !receipt ||
    submission.outcome !== "ACCEPTED" ||
    stored.state !== "SENT" ||
    !changed.rowCount
  )
    return false;
  if (
    receipt.messageId !== messageId ||
    receipt.externalMessageId !== submission.partIds[0] ||
    receipt.status !== status
  )
    invalid();
  if (status === "SENT") return true;
  const state = status === "FAILED" ? "FAILED_TERMINAL" : "DELIVERED";
  const error = status === "FAILED" ? "SMS delivery failed." : null;
  const result = await client.query(
    `UPDATE delivery_outbox SET state=$3,safe_error=$4,manual_retry_allowed=false,updated_at=now()
      WHERE tenant_id=$1 AND id=$2 AND state='SENT' AND external_message_id=$5`,
    [tenantId, messageId, state, error, receipt.externalMessageId],
  );
  if (result.rowCount !== 1) invalid();
  await client.query("SELECT app.project_delivery_status($1,$2,$3,$4)", [
    messageId,
    state,
    receipt.externalMessageId,
    error,
  ]);
  return true;
}

/** Use only with the authenticated route and the adapter's verified callbacks.
 * transaction must commit before resolving and roll back on every throw. */
export function createSmsWebhookStore(
  transaction: Transaction,
  route: Route,
  admitMessage: AdmitMessage,
) {
  const { tenantId, connectionId, provider } = route;
  const run = <T>(fn: Work<T>) =>
    transaction(async (client) => {
      if (!route.routeId || !route.routeVersion) invalid();
      await lockBinding(client, route, route);
      return fn(client);
    });
  const persistWebhook: PersistWebhook = async (input, normalize) => {
    checkScope(route, input);
    if (provider !== vonageProvider) invalid();
    const { event } = input;
    return run(async (client) => {
      const result = await client.query<{ claimed: boolean }>(
        `SELECT app.claim_sms_nonce($1,$2,$3,to_timestamp($4::double precision/1000)) AS claimed`,
        [tenantId, connectionId, event.nonce, event.replayUntilMs],
      );
      if (result.rows[0]?.claimed === false) return false;
      if (result.rows[0]?.claimed !== true) invalid();
      if (event.type === "MESSAGE") {
        const events = normalize();
        if (events.length !== 1 || events[0].type !== "MESSAGE") invalid();
        await admitMessage(client, events[0].message);
      } else {
        const { externalId, timestamp } = event;
        const stored = await lockSubmission(client, route, externalId);
        const events = normalize(stored);
        const [aggregate] = events;
        if (events.length > 1 || (aggregate && aggregate.type !== "RECEIPT"))
          invalid();
        const status = vonagePartStatus(event.status);
        const receipt = aggregate?.receipt;
        if (status)
          await apply(client, stored, externalId, status, timestamp, receipt);
      }
      return true;
    });
  };

  const resolveDelivery: ResolveDelivery = async (input) => {
    checkScope(route, input);
    if (provider !== twilioProvider) invalid();
    return run(async (client) => {
      const { externalMessageId } = input;
      const stored = await lockSubmission(client, route, externalMessageId);
      return {
        tenantId,
        connectionId,
        externalMessageId,
        messageId: stored.messageId,
        recipient: stored.submission.recipient,
      };
    });
  };
  async function persistReceipt(
    input: CanonicalReceipt | ReturnType<typeof decodeUnifonicDlr>,
  ) {
    const unifonic = "receipt" in input;
    if (provider !== (unifonic ? unifonicProvider : twilioProvider)) invalid();
    return run(async (client) => {
      const { externalMessageId: externalId } = unifonic
        ? input.receipt
        : input;
      const stored = await lockSubmission(client, route, externalId);
      if (unifonic && input.recipient !== stored.submission.recipient)
        invalid();
      const receipt = CanonicalReceiptSchema.safeParse(
        unifonic ? { ...input.receipt, messageId: stored.messageId } : input,
      ).data;
      if (
        !receipt ||
        receipt.provider !== provider ||
        receipt.messageId !== stored.messageId ||
        receipt.status === "READ" ||
        (unifonic && receipt.status === "SENT")
      )
        invalid();
      const { status, receivedAt } = receipt;
      return apply(client, stored, externalId, status, receivedAt, receipt);
    });
  }

  // Bind accountId from the same active revision used to authenticate the
  // header. Locking the delivery serializes conflicting terminal reports
  // even when they carry different dedupe keys or reference an old attempt.
  function persistUnifonicWebhook(
    accountId: string,
  ): UnifonicSmsDependencies["persistWebhook"] {
    return async (input, normalize, evidence) => {
      checkScope(route, input);
      if (
        provider !== unifonicProvider ||
        input.provider !== provider ||
        !accountId ||
        input.accountId !== accountId
      )
        invalid();
      return run(async (client) => {
        const { externalMessageId } = input;
        const stored = await lockSubmission(client, route, externalMessageId);
        const { submission, messageId, state, failed, deliveredPartIds } =
          stored;
        if (
          submission.recipient !== input.recipient ||
          submission.partIds.length !== 1
        )
          invalid();
        // An older attempt has no authority over the current delivery.
        if (state === "OUTCOME_UNKNOWN") {
          if (
            submission.outcome !== "UNKNOWN" ||
            evidence.provider !== provider ||
            evidence.externalMessageId !== externalMessageId ||
            (evidence.status !== "DELIVERED" && evidence.status !== "FAILED")
          )
            invalid();
          if (failed || deliveredPartIds.length) return false;
          const { status, receivedAt } = evidence;
          return apply(client, stored, externalMessageId, status, receivedAt);
        }
        if (
          submission.outcome !== "ACCEPTED" ||
          !["SENT", "DELIVERED", "FAILED_TERMINAL"].includes(state)
        )
          invalid();
        const prior = failed
          ? "FAILED"
          : state === "DELIVERED" || deliveredPartIds.length
            ? "DELIVERED"
            : "SENT";
        const events = normalize({
          tenantId,
          connectionId,
          accountId,
          provider,
          externalMessageId,
          recipient: submission.recipient,
          messageId,
          status: prior,
        });
        if (prior !== "SENT") return false;
        const [event] = events;
        if (events.length !== 1 || event.type !== "RECEIPT") invalid();
        const receipt = CanonicalReceiptSchema.safeParse(event.receipt).data;
        if (
          !receipt ||
          receipt.provider !== provider ||
          receipt.messageId !== messageId ||
          receipt.externalMessageId !== externalMessageId ||
          (receipt.status !== "DELIVERED" && receipt.status !== "FAILED")
        )
          invalid();
        const { status, receivedAt } = receipt;
        return apply(
          client,
          stored,
          externalMessageId,
          status,
          receivedAt,
          receipt,
        );
      });
    };
  }
  return {
    persistWebhook,
    resolveDelivery,
    persistReceipt,
    persistUnifonicWebhook,
  };
}
