import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { verifyHmac } from "../../../core/src/security.js";
import { isOwnedSecretReference } from "../../../core/src/secret-reference.js";
import {
  CanonicalMessagingEventsSchema,
  ChannelCapabilitiesSchema,
  type CanonicalMessagingAdapter,
} from "../../../core/src/messaging-contract.js";
import { normalize } from "./webhooks.js";
import { send } from "./send.js";
import { DAY, WEEK, account, fail } from "./protocol.js";

type Account = { tenantId: string; connectionId: string; accountId: string };
export type MetaSocialBinding = Account & {
  provider: "instagram" | "messenger";
};
export type MetaSocialPolicy = {
  lastInboundAtMs?: number;
  commentCreatedAtMs?: number;
  privateReplyAvailable?: boolean;
  /** Approved user-initiated, non-promotional manual support only. */
  humanAgentApproved?: boolean;
};
export type MetaSocialSendScope = MetaSocialBinding & {
  messageId: string;
  conversationId: string;
  recipientId: string;
  operation: "PUBLIC_REPLY" | "PRIVATE_REPLY" | "DM";
  commentId?: string;
  humanAgentRequested: boolean;
  requestHash: string;
};
type SecretField = "accessToken" | "appSecret" | "verifyToken";
export type Runtime = {
  signal?: AbortSignal;
  resolveSecret: (
    reference: string,
    binding: MetaSocialBinding,
    field: SecretField,
  ) => Promise<Partial<Record<SecretField, string>>>;
  /**
   * Atomically authorize the bound peer/comment, dedupe messageId + verify
   * requestHash, and reserve private replies once per account/comment.
   * Dispatch with persisted policy facts only. Return the saved Graph ID
   * on replay. Reconcile unknown outcomes before allowing any further POST.
   */
  authorizeAndSend: (
    scope: MetaSocialSendScope,
    dispatch: (policy: MetaSocialPolicy) => Promise<string>,
  ) => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
};
type Settings = z.infer<typeof settings> & { pageId?: string };
export type MetaSocialConfig = Settings & Runtime;
export type SocialConfig = MetaSocialConfig & MetaSocialBinding;
const segment = z.string().regex(/^[\w-]{1,128}$/u);
export const settings = z.strictObject({
  tenantId: segment,
  connectionId: segment,
  accountId: account,
  graphVersion: z.string().regex(/^v\d{1,3}\.\d{1,3}$/u),
  secretRef: z.string(),
  authMode: z.enum(["INSTAGRAM_LOGIN", "PAGE_OAUTH"]),
});
const digest = (s: string) => createHash("sha256").update(s).digest();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function socialProvider<T extends Settings>(
  provider: MetaSocialBinding["provider"],
  schema: z.ZodType<T>,
) {
  const ig = provider === "instagram";
  function validate(input: unknown) {
    const { data } = schema.safeParse(input);
    if (!data) return fail("CONFIG");
    const owner = { ...data, kind: "meta-connection" as const };
    if (!isOwnedSecretReference(data.secretRef, owner)) fail("CONFIG");
    return data;
  }
  const capabilities = Object.freeze(
    ChannelCapabilitiesSchema.parse({
      text: true,
      media: true,
      location: false,
      choices: ig ? "NONE" : "BUTTONS",
      templates: false,
      flows: false,
      reactions: ig,
      groups: false,
      direct: true,
      customerServiceWindowSeconds: DAY,
      storyReplies: ig,
      publicComments: ig,
      publicCommentReplies: ig,
      privateReplyFromCommentWindowSeconds: ig ? WEEK : null,
      readReceipts: true,
      deliveryReceipts: !ig,
      userInitiatedOnly: true,
      messageTags: !ig,
      authModes: ig ? ["INSTAGRAM_LOGIN", "PAGE_OAUTH"] : ["PAGE_OAUTH"],
    }),
  );
  Object.freeze(capabilities.authModes);
  function create(options: T & Runtime) {
    const {
      resolveSecret,
      authorizeAndSend,
      now,
      fetchImpl,
      signal,
      ...input
    } = options;
    if (typeof resolveSecret !== "function") fail("CONFIG");
    if (typeof authorizeAndSend !== "function") fail("CONFIG");
    const runtime = { resolveSecret, authorizeAndSend, now, fetchImpl, signal };
    const config = { ...validate(input), provider, ...runtime };
    const { tenantId, connectionId, accountId, secretRef } = config;
    const scope = { tenantId, connectionId, provider, accountId };
    const binding = Object.freeze(scope);
    async function secret(field: SecretField) {
      try {
        signal?.throwIfAborted();
        const value = (await resolveSecret(secretRef, binding, field))[field];
        signal?.throwIfAborted();
        return z.string().regex(/^\S+$/u).parse(value);
      } catch {
        return fail("CREDENTIAL");
      }
    }
    async function verified(payload: unknown, headers: Headers) {
      const provided = headers.get("x-hub-signature-256");
      if (!provided || !/^sha256=[a-f0-9]{64}$/u.test(provided)) return null;
      // Fatal UTF-8 + preserving BOM ensures verifyHmac re-encodes the exact bytes.
      if (typeof payload !== "string" && !(payload instanceof Uint8Array))
        return null;
      if (Buffer.byteLength(payload) > 2_000_000) return null;
      let rawBody: string;
      try {
        rawBody =
          typeof payload === "string" ? payload : decoder.decode(payload);
      } catch {
        return null;
      }
      if (!rawBody || /[\uD800-\uDFFF]/u.test(rawBody)) return null;
      const key = await secret("appSecret");
      const { valid } = await verifyHmac({ rawBody, secret: key, provided });
      return valid ? rawBody : null;
    }
    return {
      provider,
      channelType: ig ? "INSTAGRAM" : "MESSENGER",
      capabilities,
      async verifyChallenge(query: URLSearchParams) {
        function unique(key: string) {
          const values = query.getAll("hub." + key);
          return values.length === 1 ? values[0] : "";
        }
        const token = unique("verify_token"),
          challenge = unique("challenge");
        if (unique("mode") !== "subscribe" || !token) return null;
        if (!/^\d{1,128}$/u.test(challenge)) return null;
        const expected = digest(await secret("verifyToken"));
        return timingSafeEqual(digest(token), expected) ? challenge : null;
      },
      async verifyWebhook(payload, headers) {
        return (await verified(payload, headers)) !== null;
      },
      async normalizeWebhookEvents(payload, headers) {
        const raw = await verified(payload, headers);
        if (!raw) return fail("SIGNATURE");
        try {
          const events = normalize(binding, JSON.parse(raw));
          return CanonicalMessagingEventsSchema.parse(events);
        } catch {
          return fail("PAYLOAD");
        }
      },
      sendCanonicalMessage(message) {
        return send(config, binding, message, () => secret("accessToken"));
      },
    } satisfies CanonicalMessagingAdapter & {
      verifyChallenge(query: URLSearchParams): Promise<string | null>;
    };
  }
  return { create, validate, capabilities };
}
