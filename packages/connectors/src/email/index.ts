import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { normalizeRoutingEmail } from "../../../core/src/client-routing.js";
import { registerCanonicalAdapter } from "../messaging-adapter-registry.js";
import {
  CanonicalMessageSchema,
  ChannelCapabilitiesSchema,
  type CanonicalMessage,
  type CanonicalMessagingAdapter,
} from "../../../core/src/messaging-contract.js";

const nativeId = z
  .string()
  .regex(/^[1-9][0-9]{0,15}$/u)
  .refine((value) => Number.isSafeInteger(Number(value)));
const address = z
  .string()
  .max(254)
  .transform((value, ctx) => {
    try {
      // Routing accepts display whitespace and URL-normalized domains. Only a
      // single bare mailbox may cross the canonical participant boundary.
      const normalized = normalizeRoutingEmail(value);
      if (normalized === value.toLowerCase()) return normalized;
    } catch {
      // Never include a rejected address or header in diagnostics.
    }
    ctx.addIssue({ code: "custom", message: "Invalid mailbox" });
    return z.NEVER;
  });
const reference = z.strictObject({ ticketId: nativeId, articleId: nativeId });
const connectionFields = {
  connectionId: z.uuid(),
  revisionId: z.uuid(),
  connectionVersion: z
    .string()
    .refine(
      (value) =>
        /^[1-9][0-9]{0,18}$/u.test(value) &&
        BigInt(value) <= BigInt("9223372036854775807"),
    ),
};
// Only these verified identifiers may accompany the message into storage.
const admissionSchema = z.object({
  ...connectionFields,
  ticketId: reference.shape.ticketId,
  mailboxId: nativeId,
  teamId: nativeId,
});
const bindingSchema = z.strictObject({
  ...admissionSchema.shape,
  articleId: reference.shape.articleId,
  tenantId: z.uuid(),
  instanceId: z.uuid(),
  conversationId: z
    .string()
    .refine((value) => value === value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value))
    .pipe(CanonicalMessageSchema.shape.conversationId),
  mailboxEmail: address,
  requesterId: nativeId,
  requesterEmail: address,
});
const claimsSchema = z.object({
  tenantId: z.uuid(),
  instanceId: z.uuid(),
  subject: z.uuid(),
  expiresAt: z.int().positive(),
});
const articleSchema = z.strictObject({
  id: nativeId,
  ticket_id: nativeId,
  type: z.literal("email"),
  internal: z.literal(false),
  sender: z.enum(["Customer", "Agent"]),
  from: address,
  to: address,
  content_type: z.literal("text/plain"),
  body_complete: z.literal(true),
  body: CanonicalMessageSchema.shape.text
    .unwrap()
    .refine(
      (value) => !/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\t\r\n]/gu, "")),
    ),
  created_at: CanonicalMessageSchema.shape.sentAt,
  attachments: z.array(z.object({ id: nativeId })).max(16),
  delivery: z
    .object({ state: z.literal("SENT"), notice: z.literal(false) })
    .nullish(),
});
/** The bridge projects authenticated native records into this shape.
 * Parsing alone does not authorize an event. Match it against EmailBinding. */
export const EmailArticleEvidenceSchema = z.strictObject({
  tenantId: z.uuid(),
  instanceId: z.uuid(),
  instanceState: z.literal("WORKING"),
  ...connectionFields,
  connectionState: z.literal("WORKING"),
  conversationId: bindingSchema.shape.conversationId,
  handoffState: z.literal("OPEN"),
  teamActive: z.literal(true),
  mailbox: z.strictObject({
    id: nativeId,
    active: z.literal(true),
    email: address,
    team_id: nativeId,
  }),
  ticket: z.strictObject({
    id: nativeId,
    channel: z.literal("email"),
    team_id: nativeId,
    customer_id: nativeId,
    customer_email: address,
    closed: z.literal(false),
  }),
  article: articleSchema,
});

export type EmailBinding = Readonly<z.input<typeof bindingSchema>>;
export type EmailArticleEvidence = z.input<typeof EmailArticleEvidenceSchema>;
export type EmailArticleReader = (
  scope: EmailBinding,
) => Promise<EmailArticleEvidence | null>;
type VerifiedClaims = Omit<z.input<typeof claimsSchema>, "expiresAt"> & {
  expiresAt?: number;
};

function unavailable(): never {
  throw new Error("Verified email article unavailable");
}

// Do not key a replay by mutable ticket assignments, headers or mail content.
export function emailArticleId(binding: EmailBinding) {
  const { tenantId, instanceId, connectionId, ticketId, articleId } = binding;
  return createHash("sha256")
    .update(
      JSON.stringify([
        "email:v1",
        tenantId,
        instanceId,
        connectionId,
        ticketId,
        articleId,
      ]),
    )
    .digest("hex");
}

/**
 * Register once per request after ServiceAuthService.verify has checked the
 * service scope and request body. Resolve binding from the open handoff and
 * current active team/mailbox, never from webhook fields. readArticle must
 * independently read the current, authenticated native projection, including
 * the full plain-text body and parsed single addresses. No SMTP or grant access.
 */
export function createEmailAdapter(
  binding: EmailBinding,
  verifiedClaims: VerifiedClaims,
  readArticle: EmailArticleReader,
): CanonicalMessagingAdapter {
  return prepareEmailAdapter(binding, verifiedClaims, readArticle).adapter;
}

function prepareEmailAdapter(
  binding: EmailBinding,
  verifiedClaims: VerifiedClaims,
  readArticle: EmailArticleReader,
) {
  const scope = bindingSchema.safeParse(binding).data;
  const claims = claimsSchema.safeParse(verifiedClaims).data;
  if (
    !scope ||
    !claims ||
    claims.tenantId !== scope.tenantId ||
    claims.instanceId !== scope.instanceId ||
    claims.subject !== scope.instanceId ||
    typeof readArticle !== "function"
  )
    unavailable();
  const pin = Object.freeze(scope);
  const live = () => Date.now() / 1000 < claims.expiresAt;
  const id = emailArticleId(pin);

  async function nativeMessage(): Promise<CanonicalMessage> {
    if (!live()) unavailable();
    let result: unknown;
    try {
      result = await readArticle(pin);
    } catch {
      // Native errors may carry credentials, headers or message bodies.
      unavailable();
    }
    const current = EmailArticleEvidenceSchema.safeParse(result).data;
    if (
      !current ||
      !live() ||
      current.tenantId !== pin.tenantId ||
      current.instanceId !== pin.instanceId ||
      current.connectionId !== pin.connectionId ||
      current.revisionId !== pin.revisionId ||
      current.connectionVersion !== pin.connectionVersion ||
      current.conversationId !== pin.conversationId ||
      current.mailbox.id !== pin.mailboxId ||
      current.mailbox.email !== pin.mailboxEmail ||
      current.mailbox.team_id !== pin.teamId ||
      current.ticket.team_id !== pin.teamId ||
      current.ticket.id !== pin.ticketId ||
      current.ticket.customer_id !== pin.requesterId ||
      current.ticket.customer_email !== pin.requesterEmail ||
      current.article.ticket_id !== pin.ticketId ||
      current.article.id !== pin.articleId
    )
      unavailable();
    const { article } = current;
    const inbound = article.sender === "Customer";
    if (
      article.from === article.to ||
      (inbound
        ? article.from !== pin.requesterEmail ||
          article.to !== pin.mailboxEmail ||
          article.delivery != null
        : article.from !== pin.mailboxEmail ||
          article.to !== pin.requesterEmail ||
          !article.delivery)
    )
      unavailable();
    const attachments = article.attachments.map(({ id: attachment }) => ({
      type: "FILE" as const,
      providerMediaId: `${id}:${attachment}`,
    }));
    if (
      (!article.body.trim() && !attachments.length) ||
      new Set(attachments.map((item) => item.providerMediaId)).size !==
        attachments.length
    )
      unavailable();
    return {
      id,
      externalId: id,
      conversationId: pin.conversationId,
      provider: "email",
      direction: inbound ? "INBOUND" : "OUTBOUND",
      sender: { type: "EMAIL", value: article.from },
      recipients: [{ type: "EMAIL", value: article.to }],
      sentAt: article.created_at,
      type: attachments.length ? "MEDIA" : "TEXT",
      ...(article.body.trim() ? { text: article.body } : {}),
      ...(attachments.length ? { mediaAttachments: attachments } : {}),
    };
  }

  async function inboundMessage(payload: unknown) {
    const requested = reference.safeParse(payload).data;
    if (
      !requested ||
      requested.ticketId !== pin.ticketId ||
      requested.articleId !== pin.articleId
    )
      unavailable();
    const message = await nativeMessage();
    if (message.direction !== "INBOUND") unavailable();
    return message;
  }

  const adapter: CanonicalMessagingAdapter = {
    provider: "email",
    channelType: "EMAIL",
    capabilities: ChannelCapabilitiesSchema.parse({
      text: true,
      media: true,
      direct: true,
      location: false,
      choices: "NONE",
      templates: false,
      flows: false,
      reactions: false,
      groups: false,
      customerServiceWindowSeconds: null,
      authModes: ["IMAP_SMTP", "OAUTH2"],
    }),
    async verifyWebhook(payload) {
      try {
        await inboundMessage(payload);
        return true;
      } catch {
        return false;
      }
    },
    async normalizeWebhookEvents(payload) {
      // A successful verifyWebhook is never a reusable authorization.
      return [{ type: "MESSAGE", message: await inboundMessage(payload) }];
    },
    async sendCanonicalMessage(input) {
      // Zammad alone delivers. Reconcile only that exact, already sent article.
      const message = CanonicalMessageSchema.safeParse(input).data;
      if (
        !message ||
        message.direction !== "OUTBOUND" ||
        message.id !== id ||
        message.externalId !== id ||
        message.conversationId !== pin.conversationId ||
        message.provider !== "email"
      )
        unavailable();
      const sent = await nativeMessage();
      if (!isDeepStrictEqual(message, sent)) unavailable();
      return sent;
    },
  };
  return { adapter, pin, claims };
}

/**
 * For an authenticated native event that already has an open handoff.
 * Inject control-api's admitZammadMessage to keep the tenant transaction in
 * the service. Only its inserted result authorizes downstream publication.
 */
export async function admitEmailArticle<Database, Result>(
  db: Database,
  verifiedClaims: VerifiedClaims,
  binding: EmailBinding,
  readArticle: EmailArticleReader,
  admitZammadMessage: (
    db: Database,
    claims: VerifiedClaims,
    binding: Readonly<z.output<typeof admissionSchema>>,
    message: CanonicalMessage,
  ) => Promise<Result>,
): Promise<Result> {
  const { adapter, pin, claims } = prepareEmailAdapter(
    binding,
    verifiedClaims,
    readArticle,
  );
  const admission = Object.freeze(admissionSchema.parse(pin));
  const registered = registerCanonicalAdapter(adapter);
  const [event] = await registered.normalizeWebhookEvents(
    { ticketId: pin.ticketId, articleId: pin.articleId },
    new Headers(),
  );
  if (event?.type !== "MESSAGE") unavailable();
  return admitZammadMessage(db, claims, admission, event.message);
}
