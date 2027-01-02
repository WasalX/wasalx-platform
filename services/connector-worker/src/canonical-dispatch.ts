import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { z } from "zod";
import type { MessagingAdapterRegistry } from "../../../packages/connectors/src/messaging-adapter-registry.js";
import { ProviderError } from "../../../packages/connectors/src/types.js";
import {
  backoffMs,
  DEFAULT_MAX_ATTEMPTS,
} from "../../../packages/core/src/delivery.js";
import {
  CanonicalMessageSchema,
  ChannelCapabilitiesSchema,
  ChannelTypeSchema,
  ParticipantAddressSchema,
  type ChannelCapabilities,
} from "../../../packages/core/src/messaging-contract.js";
import { renderOutboundText } from "../../../packages/core/src/outbound-text.js";
import { normalizeSmsE164 } from "../../../packages/core/src/sms.js";
import { settleAll } from "./settle.js";
import { smsSendingAllowed } from "./sms-suppression.js";

const sendTimeoutMs = 15_000;
const Binding = z.object({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  revisionId: z.uuid(),
  connectionVersion: z.string().regex(/^[1-9]\d*$/u),
  provider: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
  channelType: ChannelTypeSchema,
  configuration: z.record(z.string(), z.unknown()),
  secretReference: z.string().startsWith("secret://"),
  providerConnectionId: z.string().min(1).nullable(),
});
type SmsScope = { tenantId: string; connectionId: string; recipient: string };
/** Trusted composition only. Bind callbacks here, never pass the context to
 * an adapter. Transport must honor signal, make one bounded request and use
 * message.id as the stable delivery key. */
export type CanonicalRegistryFactory = (
  scope: Readonly<
    z.infer<typeof Binding> & {
      signal: AbortSignal;
      authorizeSend(input: SmsScope): Promise<boolean>;
    }
  >,
  context: Readonly<{
    client: CanonicalDispatchClient;
    job: Job;
    route: ReturnType<typeof projectRoute>;
  }>,
) => Promise<MessagingAdapterRegistry>;

const Route = Binding.extend({
  conversationId: CanonicalMessageSchema.shape.conversationId,
  direction: CanonicalMessageSchema.shape.direction,
  sender: ParticipantAddressSchema,
  recipients: z.array(ParticipantAddressSchema).length(1),
  messageType: CanonicalMessageSchema.shape.type,
  commentId: z.string().min(1).nullable(),
  threadExternalId: CanonicalMessageSchema.shape.threadExternalId
    .unwrap()
    .nullable(),
  sourceId: CanonicalMessageSchema.shape.externalId,
  sourceTime: z.iso.datetime({ offset: true }),
});
type Route = z.infer<typeof Route>;
type TenantTransaction = <T>(
  run: (client: PoolClient) => Promise<T>,
) => Promise<T>;
type Claim = { id: string; attempts: number };
type Job = Readonly<Claim & { lease: string }>;
type Delivery = {
  route: unknown;
  source_record_id: string;
  snapshot: unknown;
  message_body: string;
  content_type: string;
  reply_to_message_id: string | null;
  created_at: Date;
};

// Deliberately allowlist evidence. Revision configuration and secret references
// are only for setup. A locked source does not prove reply intent or approval.
function projectRoute(r: Route, sourceRecordId: string, messageId: string) {
  return Object.freeze({
    tenantId: r.tenantId,
    connectionId: r.connectionId,
    connectionVersion: r.connectionVersion,
    revisionId: r.revisionId,
    channelType: r.channelType,
    provider: r.provider,
    providerConnectionId: r.providerConnectionId,
    conversationId: r.conversationId,
    messageId,
    sourceRecordId,
    sourceId: r.sourceId,
    sourceTime: r.sourceTime,
    direction: r.direction,
    sender: Object.freeze(r.sender),
    recipients: Object.freeze(
      r.recipients.map((address) => Object.freeze(address)),
    ),
    messageType: r.messageType,
    threadExternalId: r.threadExternalId,
    commentId: r.commentId,
  });
}

export type CanonicalDispatchClient = Readonly<{
  getTransactionStatus: PoolClient["getTransactionStatus"];
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>>;
}>;

// Only descendants of this send may use the transaction. A detached factory
// continuation must not inherit access just because the send is in progress.
const currentSend = new AsyncLocalStorage<symbol>();
function callbackClient(client: PoolClient, signal: AbortSignal) {
  const key = Symbol();
  // Writers use sequential statements on one transaction. Never queue a
  // second statement which could start executing after cancellation.
  let pending: Promise<unknown> | undefined;
  const getTransactionStatus = () =>
    !signal.aborted && currentSend.getStore() === key
      ? client.getTransactionStatus()
      : null;
  const scoped: CanonicalDispatchClient = Object.freeze({
    getTransactionStatus,
    query<R extends QueryResultRow>(text: string, values?: unknown[]) {
      if (
        pending ||
        getTransactionStatus() !== "T" ||
        typeof text !== "string" ||
        (values !== undefined && !Array.isArray(values))
      )
        return Promise.reject(new Error("Canonical callback is unavailable"));
      const query = client.query<R>(text, values);
      pending = query;
      const settled = () => {
        pending = undefined;
      };
      query.then(settled, settled);
      return query;
    },
  });
  return {
    scoped,
    run<T>(send: () => Promise<T>) {
      return currentSend.run(key, send);
    },
    async drain() {
      if (pending) {
        await pending;
        throw new Error("Canonical callback left unsettled work");
      }
    },
  };
}

type Outcome = {
  state: "FAILED_TERMINAL" | "FAILED_RETRYABLE" | "OUTCOME_UNKNOWN" | "SENT";
  error?: string;
  externalId?: string;
};
const invalid: Outcome = {
  state: "FAILED_TERMINAL",
  error: "Canonical delivery binding or message is unavailable.",
};
const unknown: Outcome = {
  state: "OUTCOME_UNKNOWN",
  error: "Provider outcome is unknown. Verify the destination before retrying.",
};

function outbound(id: string, d: Delivery, r: Route, c: ChannelCapabilities) {
  const text = renderOutboundText({
    text: d.message_body,
    contentType: d.content_type,
  });
  const inbound = r.direction === "INBOUND";
  const original = r.recipients[0];
  let sender = inbound ? original : r.sender;
  let to = inbound ? r.sender : original;
  const chat =
    c.groups &&
    original.type === "EXTERNAL_ID" &&
    original.value === r.conversationId;
  if (
    !c.text ||
    ["UNSUPPORTED", "SYSTEM", "COMMENT"].includes(r.messageType) ||
    r.commentId ||
    (r.threadExternalId && !c.threads) ||
    !text.trim() ||
    !["text/plain", "text/html"].includes(d.content_type) ||
    (d.reply_to_message_id !== null && d.reply_to_message_id !== r.sourceId) ||
    (!inbound &&
      (c.userInitiatedOnly || c.customerServiceWindowSeconds !== null))
  )
    return;
  if (chat) {
    if (!r.providerConnectionId) return;
    sender = { type: "EXTERNAL_ID", value: r.providerConnectionId };
    to = original;
  } else if (!c.direct || c.groups) return; // No unambiguous private destination.
  if (
    r.channelType === "SMS" &&
    (chat ||
      r.threadExternalId ||
      d.reply_to_message_id ||
      sender.type !== "PHONE" ||
      to.type !== "PHONE" ||
      normalizeSmsE164(sender.value) !== sender.value ||
      normalizeSmsE164(to.value) !== to.value ||
      sender.value === to.value)
  )
    return;
  return CanonicalMessageSchema.safeParse({
    id,
    externalId: id,
    provider: r.provider,
    conversationId: r.conversationId,
    direction: "OUTBOUND",
    sender,
    recipients: [to],
    type: "TEXT",
    text,
    sentAt: d.created_at.toISOString(),
    threadExternalId: r.threadExternalId ?? undefined,
    replyToExternalId: d.reply_to_message_id ?? undefined,
  }).data;
}

async function dispatch(
  client: PoolClient,
  factory: CanonicalRegistryFactory,
  tenantId: string,
  job: Job,
  d: Delivery,
): Promise<Outcome> {
  const r = Route.safeParse(d.route).data;
  const caps = ChannelCapabilitiesSchema.safeParse(d.snapshot).data;
  if (
    !r ||
    !z.uuid().safeParse(d.source_record_id).success ||
    !z.uuid().safeParse(job.id).success ||
    !Number.isSafeInteger(job.attempts) ||
    job.attempts < 1 ||
    r.tenantId !== tenantId ||
    ["waha", "meta", "custom_http"].includes(r.provider) ||
    ["WHATSAPP", "EMAIL", "CUSTOM_HTTP"].includes(r.channelType) ||
    !caps ||
    !isDeepStrictEqual(caps, d.snapshot) ||
    !isDeepStrictEqual(r, d.route)
  )
    return invalid;
  const message = outbound(job.id, d, r, caps);
  if (!message) return invalid;

  const lifetime = new AbortController();
  const signal = AbortSignal.any([
    AbortSignal.timeout(sendTimeoutMs),
    lifetime.signal,
  ]);
  const callbacks = callbackClient(client, signal);
  const retry = job.attempts < DEFAULT_MAX_ATTEMPTS;
  const rejected = (error: string, again = true): Outcome => ({
    state: again && retry ? "FAILED_RETRYABLE" : "FAILED_TERMINAL",
    error,
  });
  let permission = false;
  const recipient = message.recipients[0].value;
  const authorizeSend = async (input: SmsScope) => {
    const allowed =
      permission &&
      callbacks.scoped.getTransactionStatus() === "T" &&
      input.tenantId === tenantId &&
      input.connectionId === r.connectionId &&
      input.recipient === recipient;
    permission = false;
    return allowed;
  };
  try {
    let registry;
    try {
      if (signal.aborted)
        return rejected("Canonical provider setup timed out.");
      const timeout = once(signal, "abort").then(() => null);
      registry = await Promise.race([
        factory(
          Object.freeze({ ...Binding.parse(r), signal, authorizeSend }),
          Object.freeze({
            client: callbacks.scoped,
            job,
            route: projectRoute(r, d.source_record_id, job.id),
          }),
        ),
        timeout,
      ]);
    } catch {
      return rejected("Canonical provider setup is unavailable.");
    }
    if (!registry) return rejected("Canonical provider setup timed out.");
    const adapter = registry.getCanonical(r.provider);
    if (
      !adapter ||
      adapter.channelType !== r.channelType ||
      adapter.provider !== r.provider ||
      adapter.canonicalDelegate?.channelType !== r.channelType ||
      adapter.canonicalDelegate.provider !== r.provider ||
      !isDeepStrictEqual(adapter.canonicalDelegate.capabilities, caps) ||
      !isDeepStrictEqual(adapter.capabilities, caps)
    )
      return invalid;
    // A custom adapter need not use the SMS gateway callback. Gate the actual
    // canonical call as well, regardless of provider, producer or attempt.
    if (r.channelType === "SMS") {
      if ((await smsSendingAllowed(client, tenantId, recipient)) !== true)
        return rejected("SMS sending is not authorized.", false);
    }
    const window = caps.customerServiceWindowSeconds;
    if (window !== null) {
      const check = await client.query(
        "SELECT clock_timestamp() <@ tstzrange($1::timestamptz,$1::timestamptz+make_interval(secs=>$2)) AS valid",
        [r.sourceTime, window],
      );
      if (check.rows[0]?.valid !== true) return invalid;
    }
    if (signal.aborted) return invalid;
    permission = r.channelType === "SMS";
    try {
      // Never detach an in-flight send from its suppression lock. A bound
      // transport aborts on signal and must settle before we can commit.
      const result = await callbacks.run(() =>
        adapter.sendCanonicalMessage(message),
      );
      if (signal.aborted) return unknown;
      if (
        result.id !== message.id ||
        result.direction !== "OUTBOUND" ||
        result.provider !== r.provider ||
        result.conversationId !== message.conversationId ||
        result.externalId === message.id ||
        !isDeepStrictEqual(result.sender, message.sender) ||
        !isDeepStrictEqual(result.recipients, message.recipients) ||
        result.type !== message.type ||
        result.commentId !== message.commentId ||
        result.threadExternalId !== message.threadExternalId ||
        result.replyToExternalId !== message.replyToExternalId ||
        /\p{Cc}/u.test(result.externalId)
      )
        return unknown;
      return { state: "SENT", externalId: result.externalId };
    } catch (error) {
      if (
        signal.aborted ||
        !(error instanceof ProviderError) ||
        error.outcomeKnown !== true ||
        error.code === "OUTCOME_UNKNOWN"
      )
        return unknown;
      return rejected(
        "Provider rejected the canonical delivery.",
        error.retryable,
      );
    }
  } finally {
    permission = false;
    lifetime.abort();
    await callbacks.drain();
  }
}

// Commit SENDING *before* any network I/O. A lost commit or worker crash
// leaves a lease for claim_delivery_jobs to quarantine, never a replayable send.
async function claim(client: PoolClient, tenantId: string, lease: string) {
  const { rows } = await client.query<Claim>(
    `WITH candidates AS (
      SELECT d.id FROM delivery_outbox d
      WHERE d.tenant_id=$1 AND d.connection_id IS NULL AND d.messaging_conversation_record_id IS NOT NULL
        AND (SELECT app.lock_current_active_tenant_for_event_admission())
        AND d.state IN ('QUEUED','FAILED_RETRYABLE') AND d.available_at<=now()
        AND d.content_redacted_at IS NULL AND d.lease_id IS NULL AND d.external_message_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM delivery_outbox prior WHERE prior.tenant_id=d.tenant_id
            AND prior.messaging_conversation_record_id=d.messaging_conversation_record_id
            AND prior.state IN ('QUEUED','FAILED_RETRYABLE','CLAIMED','SENDING','OUTCOME_UNKNOWN','BLOCKED')
            AND (prior.created_at,COALESCE(prior.batch_id,prior.id),prior.batch_sequence)
                <(d.created_at,COALESCE(d.batch_id,d.id),d.batch_sequence)
            AND NOT (prior.state='BLOCKED' AND EXISTS (SELECT 1 FROM delivery_outbox blocker
              WHERE blocker.tenant_id=d.tenant_id AND blocker.id=prior.blocked_by_delivery_id
                AND blocker.state='FAILED_TERMINAL' AND NOT blocker.manual_retry_allowed))
            AND NOT (prior.state IN ('OUTCOME_UNKNOWN','BLOCKED') AND app.delivery_no_further_attempts(prior.tenant_id,prior.id)))
      ORDER BY d.available_at,d.created_at,d.id LIMIT 5 FOR UPDATE OF d SKIP LOCKED
    ), sending AS (
      UPDATE delivery_outbox d SET state='SENDING',attempts=attempts+1,lease_id=$2,
        lease_expires_at=now()+interval '60 seconds',manual_retry_allowed=false,safe_error=NULL,updated_at=now()
      FROM candidates WHERE d.tenant_id=$1 AND d.id=candidates.id RETURNING d.id,d.attempts
    )
    INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state)
      SELECT $1,id,attempts,'SENDING' FROM sending RETURNING delivery_id AS id,attempt_number AS attempts`,
    [tenantId, lease],
  );
  return rows;
}

async function finish(
  client: PoolClient,
  tenantId: string,
  job: Job,
  result: Outcome,
) {
  const { state, externalId = null, error = null } = result;
  const delay =
    state === "FAILED_RETRYABLE" ? backoffMs(job.attempts) / 1000 : 0;
  const change = await client.query(
    `
    WITH finished AS (
      UPDATE delivery_outbox SET state=$5,lease_id=NULL,lease_expires_at=NULL,external_message_id=$6,
        safe_error=$7,updated_at=now(),available_at=now()+make_interval(secs=>$8)
      WHERE tenant_id=$1 AND id=$2 AND lease_id=$3 AND attempts=$4 AND state='SENDING'
        AND content_redacted_at IS NULL RETURNING id
    )
    UPDATE delivery_attempts SET state=$5,external_message_id=$6,safe_error=$7,finished_at=now()
    FROM finished WHERE tenant_id=$1 AND delivery_id=finished.id AND attempt_number=$4
      AND state='SENDING' AND finished_at IS NULL`,
    [
      tenantId,
      job.id,
      job.lease,
      job.attempts,
      state,
      externalId,
      error,
      delay,
    ],
  );
  if (change.rowCount !== 1)
    throw new Error("Canonical delivery attempt was lost");
  const status = [job.id, state, externalId, error];
  await client.query("SELECT app.project_delivery_status($1,$2,$3,$4)", status);
}

export async function drainCanonical(
  tenantId: string,
  transaction: TenantTransaction,
  factory: CanonicalRegistryFactory,
) {
  const lease = randomUUID();
  const jobs = await transaction((client) => claim(client, tenantId, lease));
  await settleAll(
    jobs.map(({ id, attempts }) =>
      transaction(async (client) => {
        const job = Object.freeze({ id, attempts, lease });
        const lock = await client.query(
          `SELECT id FROM delivery_outbox WHERE tenant_id=$1 AND id=$2 AND lease_id=$3
        AND state='SENDING' AND attempts=$4 AND lease_expires_at>clock_timestamp()
        AND app.lock_current_active_tenant_for_event_admission()
        AND pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||app.current_tenant_id()::text,0))
      FOR UPDATE`,
          [tenantId, job.id, job.lease, job.attempts],
        );
        if (lock.rowCount !== 1) return;
        const { rows } = await client.query<Delivery>(
          `SELECT binding.route,m.id AS source_record_id,d.messaging_capability_snapshot AS snapshot,d.message_body,d.content_type,
        d.reply_to_message_id,d.created_at
      FROM delivery_outbox d CROSS JOIN LATERAL app.lock_canonical_delivery_route(d) binding
      JOIN messaging_messages m ON m.tenant_id=d.tenant_id AND m.conversation_id=d.messaging_conversation_record_id
        AND m.external_message_id=binding.route->>'sourceId'
      WHERE d.tenant_id=$1 AND d.id=$2 AND d.canonical_route_digest=binding.binding
        AND d.lease_expires_at>clock_timestamp()+make_interval(secs=>$3)
        AND NOT app.delivery_has_active_privacy_target(d.id)
        AND d.batch_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM delivery_media media WHERE media.tenant_id=d.tenant_id AND media.delivery_id=d.id)
        AND EXISTS (SELECT 1 FROM delivery_attempts a WHERE a.tenant_id=d.tenant_id AND a.delivery_id=d.id
          AND a.attempt_number=d.attempts AND a.state='SENDING' AND a.finished_at IS NULL)
      FOR SHARE OF m`,
          [tenantId, job.id, sendTimeoutMs / 1000],
        );
        const result =
          rows.length === 1
            ? await dispatch(client, factory, tenantId, job, rows[0])
            : invalid;
        await finish(client, tenantId, job, result);
      }),
    ),
  );
  return jobs.length;
}
