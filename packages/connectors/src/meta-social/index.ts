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

export type MetaSocialBinding = {
  tenantId: string;
  connectionId: string;
  accountId: string;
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
export type MetaSocialConfig = Omit<MetaSocialBinding, "provider"> & {
  graphVersion: string;
  secretRef: string;
  resolveSecret: (
    reference: string,
    binding: MetaSocialBinding,
  ) => Promise<{ appSecret: string; verifyToken: string; accessToken: string }>;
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
export type SocialConfig = MetaSocialConfig &
  MetaSocialBinding & {
    authMode: "INSTAGRAM_LOGIN" | "PAGE_OAUTH";
    pageId?: string;
  };
const version = z.string().regex(/^v\d{1,3}\.\d{1,3}$/u);
const segment = z.string().regex(/^[\w-]{1,128}$/u);
const digest = (s: string) => createHash("sha256").update(s).digest();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function socialAdapter(input: SocialConfig) {
  const config = Object.freeze({ ...input });
  const { accountId, tenantId, connectionId, provider } = config;
  const { authMode, pageId, secretRef, resolveSecret } = config;
  const ig = provider === "instagram";
  const linked = ig && authMode === "PAGE_OAUTH";
  const binding = Object.freeze({
    tenantId,
    connectionId,
    provider,
    accountId,
  });
  if (
    !segment.safeParse(tenantId).success ||
    !segment.safeParse(connectionId).success ||
    !account.safeParse(accountId).success ||
    !(authMode === "PAGE_OAUTH" || (ig && authMode === "INSTAGRAM_LOGIN")) ||
    (linked ? !account.safeParse(pageId).success : pageId !== undefined) ||
    !version.safeParse(config.graphVersion).success ||
    typeof config.authorizeAndSend !== "function" ||
    typeof resolveSecret !== "function" ||
    typeof secretRef !== "string" ||
    !isOwnedSecretReference(secretRef, {
      kind: "meta-connection",
      tenantId,
      connectionId,
    })
  )
    fail("CONFIG");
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
  async function secret(field: "accessToken" | "appSecret" | "verifyToken") {
    try {
      return z
        .string()
        .regex(/^\S+$/u)
        .parse((await resolveSecret(secretRef, binding))[field]);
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
      rawBody = typeof payload === "string" ? payload : decoder.decode(payload);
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
      const [mode, token, challenge] = [
        "mode",
        "verify_token",
        "challenge",
      ].map((key) => query.getAll("hub." + key));
      if (
        mode.length !== 1 ||
        mode[0] !== "subscribe" ||
        token.length !== 1 ||
        challenge.length !== 1 ||
        !/^\d{1,128}$/u.test(challenge[0])
      )
        return null;
      return timingSafeEqual(
        digest(token[0]),
        digest(await secret("verifyToken")),
      )
        ? challenge[0]
        : null;
    },
    async verifyWebhook(payload, headers) {
      return (await verified(payload, headers)) !== null;
    },
    async normalizeWebhookEvents(payload, headers) {
      const raw = await verified(payload, headers);
      if (!raw) return fail("SIGNATURE");
      try {
        return CanonicalMessagingEventsSchema.parse(
          normalize(binding, JSON.parse(raw)),
        );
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
