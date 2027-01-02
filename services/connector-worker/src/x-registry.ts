import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import { MessagingAdapterRegistry } from "../../../packages/connectors/src/messaging-adapter-registry.js";
import { ProviderError } from "../../../packages/connectors/src/types.js";
import {
  dmConversation,
  xId,
} from "../../../packages/connectors/src/x/activity.js";
import { xOAuthAccessToken } from "../../../packages/connectors/src/x/oauth.js";
import { createAuthenticatedXAdapter } from "../../../packages/connectors/src/x/transport.js";
import {
  CanonicalMessageSchema,
  type CanonicalMessage,
} from "../../../packages/core/src/messaging-contract.js";
import { renderOutboundText } from "../../../packages/core/src/outbound-text.js";
import { messagingSecretOwner } from "../../../packages/core/src/secret-reference.js";
import { authorizeChannelGrant } from "./channel-active-grants.js";
import {
  channelRevision,
  dispatchBinding,
  xSubscriptionBinding,
} from "./channel-subscriptions.js";
import type { SecretResolver } from "./secrets.js";

const identity = dispatchBinding.extend({
  provider: z.literal("x"),
  channelType: z.literal("X"),
  providerConnectionId: xId,
});
const setup = identity
  .extend({
    configuration: channelRevision,
    secretReference: z.string(),
  })
  .strip();
const address = z.strictObject({ type: z.literal("EXTERNAL_ID"), value: xId });
const projection = identity.extend({
  messageId: z.uuid(),
  sourceRecordId: z.uuid(),
  sourceId: xId,
  sourceTime: z.iso.datetime({ offset: true }),
  conversationId: CanonicalMessageSchema.shape.conversationId,
  direction: z.literal("INBOUND"),
  messageType: z.literal("TEXT"),
  sender: address,
  recipients: z.tuple([address]),
  threadExternalId: z.null(),
  commentId: z.null(),
});
const attempt = z.strictObject({
  id: z.uuid(),
  lease: z.uuid(),
  attempts: z.int().positive(),
});
const primary = z.strictObject({ accessToken: xOAuthAccessToken });
type Client = Parameters<typeof authorizeChannelGrant>[0];
type Dependencies = {
  apps: Parameters<typeof authorizeChannelGrant>[1];
  secrets: SecretResolver;
  fetchImpl?: typeof fetch;
};
type Context = Readonly<{
  client: Client;
  job: z.infer<typeof attempt>;
  route: unknown;
}>;
type Scope = Readonly<
  z.infer<typeof dispatchBinding> & {
    signal: AbortSignal;
    configuration: Record<string, unknown>;
    secretReference: string;
    providerConnectionId: string | null;
  }
>;

function denied(): never {
  throw new ProviderError(
    "X private reply unavailable",
    false,
    "X_SEND_BLOCKED",
  );
}

function check(value: unknown): asserts value {
  if (!value) denied();
}

// Reproduce the complete pinned ticket route. Its digest binds the exact
// handoff, source message, article and body, even across identical snapshots.
async function lockReply(
  client: Client,
  job: Context["job"],
  {
    messageId,
    sourceRecordId,
    ...route
  }: z.infer<typeof projection> & z.infer<typeof setup>,
  message: CanonicalMessage,
) {
  const { rows } = await client.query(
    `SELECT pinned.route,d.message_body,d.content_type,d.created_at
       FROM delivery_outbox d
       JOIN delivery_attempts a ON a.tenant_id=d.tenant_id AND a.delivery_id=d.id AND a.attempt_number=d.attempts
       CROSS JOIN LATERAL app.lock_canonical_delivery_route(d) pinned
       JOIN messaging_messages m ON m.tenant_id=d.tenant_id AND m.conversation_id=d.messaging_conversation_record_id
         AND m.id=$5 AND m.external_message_id=pinned.route->>'sourceId'
      WHERE d.tenant_id=app.current_tenant_id() AND d.tenant_id=$1 AND d.id=$2 AND d.lease_id=$3 AND d.attempts=$4
        AND d.canonical_route_digest=pinned.binding AND d.state='SENDING' AND d.external_message_id IS NULL
        AND d.external_message_id_sha256 IS NULL AND d.blocked_by_delivery_id IS NULL
        AND isfinite(d.lease_expires_at) AND d.lease_expires_at>clock_timestamp()
        AND d.channel_type='X' AND d.delivery_origin='TICKET' AND d.bot_content IS NULL
        AND d.reply_to_message_id IS NULL AND d.content_type IN ('text/plain','text/html') AND d.batch_id IS NULL
        AND NOT EXISTS (SELECT FROM delivery_media media WHERE media.tenant_id=d.tenant_id AND media.delivery_id=d.id)
        AND NOT app.delivery_has_active_privacy_target(d.id)
        AND m.direction='INBOUND' AND m.message_type='TEXT' AND m.content='{}'::jsonb
        AND m.text_content ~ '[^[:space:]]' AND isfinite(m.sent_at)
        AND m.sent_at<=d.created_at AND m.sent_at<=clock_timestamp() AND m.redacted_at IS NULL
        AND a.state='SENDING' AND a.finished_at IS NULL AND a.external_message_id IS NULL
        AND d.attempts-1=(SELECT count(*) FROM delivery_attempts history
          WHERE history.tenant_id=d.tenant_id AND history.delivery_id=d.id
            AND history.attempt_number BETWEEN 1 AND d.attempts-1)
        AND NOT EXISTS (SELECT FROM delivery_attempts prior WHERE prior.tenant_id=d.tenant_id
          AND prior.delivery_id=d.id AND prior.id<>a.id AND (prior.state<>'FAILED_RETRYABLE'
            OR prior.finished_at IS NULL OR prior.external_message_id IS NOT NULL))
      FOR UPDATE OF d,a FOR SHARE OF m`,
    [route.tenantId, messageId, job.lease, job.attempts, sourceRecordId],
  );
  const row = z
    .object({
      route: z.unknown(),
      message_body: z.string(),
      content_type: z.enum(["text/plain", "text/html"]),
      created_at: z.date(),
    })
    .parse(rows[0]);
  check(
    rows.length === 1 &&
      equal(row.route, route) &&
      message.sentAt === row.created_at.toISOString() &&
      message.text ===
        renderOutboundText({
          text: row.message_body,
          contentType: row.content_type,
        }),
  );
}

function privateReply(
  raw: CanonicalMessage,
  route: z.infer<typeof projection>,
) {
  const message = CanonicalMessageSchema.parse(raw);
  check(
    message.id === route.messageId &&
      message.externalId === route.messageId &&
      message.provider === route.provider &&
      message.conversationId === route.conversationId &&
      message.direction === "OUTBOUND" &&
      message.type === "TEXT" &&
      message.text?.trim() &&
      equal(message.sender, route.recipients[0]) &&
      equal(message.recipients, [route.sender]) &&
      message.threadExternalId === undefined &&
      message.commentId === undefined &&
      message.replyToExternalId === undefined &&
      message.metadata === undefined &&
      message.mediaAttachments === undefined &&
      message.interactive === undefined,
  );
  return message;
}

/** Bind once per canonical attempt. Setup projects capabilities without SQL.
 * Only the dispatcher's scoped send callback can read a grant or credential. */
export function createXRegistryFactory({
  apps,
  secrets,
  fetchImpl,
}: Dependencies) {
  return async (scope: Scope, { client, job: raw, route: source }: Context) => {
    const registry = new MessagingAdapterRegistry();
    const job = attempt.safeParse(raw).data;
    const projected = projection.safeParse(source).data;
    const bound = setup.safeParse(scope).data;
    const { signal } = scope;
    // An empty registry is a terminal unsupported route in canonical dispatch.
    if (
      !job ||
      !projected ||
      !bound ||
      !equal(projected, source) ||
      !(signal instanceof AbortSignal) ||
      signal.aborted ||
      job.id !== projected.messageId ||
      !equal(identity.strip().parse(projected), identity.strip().parse(bound))
    )
      return registry;
    const {
      providerConnectionId: accountId,
      configuration,
      secretReference,
      ...binding
    } = bound;
    const { oauth } = configuration;
    const peerId = projected.sender.value;
    if (
      oauth.provider !== "x" ||
      oauth.accountId !== accountId ||
      !oauth.scopes.includes("dm.read") ||
      !oauth.scopes.includes("dm.write") ||
      peerId === accountId ||
      projected.recipients[0].value !== accountId ||
      projected.conversationId !== dmConversation(accountId, peerId)
    )
      return registry;
    let projectionProof;
    try {
      projectionProof = apps.projectXDispatch(binding, configuration);
    } catch {
      return registry;
    }
    const { context, proof } = projectionProof;
    if (!proof.subscription.events.includes("dm.received")) return registry;
    const { grant } = xSubscriptionBinding(context, oauth, proof);
    const route = { ...projected, ...bound };
    function active() {
      check(
        !signal.aborted &&
          client.getTransactionStatus() === "T" &&
          Date.now() < proof.expiresAtMs,
      );
    }
    const authorize = async (message: CanonicalMessage) => {
      active();
      await lockReply(client, job, route, message);
      active();
      const current = await authorizeChannelGrant(
        client,
        apps,
        context,
        signal,
      );
      active();
      check(
        current.primaryReference === secretReference &&
          equal(current.proof, proof) &&
          equal(current.expected, { context, ...configuration }),
      );
    };
    let used = false;
    registry.registerCanonicalAdapter({
      provider: binding.provider,
      channelType: binding.channelType,
      capabilities: proof.capabilities,
      async verifyWebhook() {
        return false;
      },
      async normalizeWebhookEvents() {
        return denied();
      },
      async sendCanonicalMessage(input) {
        check(!used);
        used = true;
        let adapter, message;
        try {
          message = privateReply(input, projected);
          await authorize(message);
          active();
          const owner = messagingSecretOwner(bound);
          const { accessToken } = primary.parse(
            await secrets.resolve(secretReference, owner, {
              bypassCache: true,
              signal,
            }),
          );
          check(accessToken !== oauth.clientId);
          // Finish both SQL sequences before entering transport. A cancellation
          // race in HTTP must never leave work queued on the scoped client.
          await authorize(message);
          active();
          const approved = {
            meteredApproved: true,
            subscriptionVerified: true,
          } as const;
          adapter = createAuthenticatedXAdapter(
            {
              tenantId: binding.tenantId,
              connectionId: binding.connectionId,
              accountId,
              sendOnly: true,
              access: {
                mode: "approved",
                ...approved,
                scopes: grant.scopes,
                subscribedEventTypes: proof.subscription.events,
                target: { peerId, route: { kind: "dm" } },
              },
            },
            {
              grant,
              signal,
              fetchImpl,
              async resolveAccess(expected, operation) {
                active();
                check(!operation.aborted && equal(expected, grant));
                return {
                  ...grant,
                  ...approved,
                  accessToken,
                  expiresAt: proof.expiresAtMs,
                };
              },
            },
          );
        } catch {
          return denied();
        }
        try {
          return await adapter.sendCanonicalMessage(message);
        } catch (error) {
          // Canonical dispatch currently ignores X's retry-after/reset hints.
          // Preserve diagnostics, but never schedule an early second POST.
          if (
            error instanceof ProviderError &&
            error.status === 429 &&
            error.outcomeKnown
          )
            throw Object.assign(
              new ProviderError(error.message, false, error.code, error.status),
              { rate: "rate" in error ? error.rate : {} },
            );
          throw error;
        }
      },
    });
    return registry;
  };
}
