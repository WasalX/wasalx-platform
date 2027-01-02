import { z } from "zod";
import {
  CanonicalMessageSchema,
  type CanonicalMessage,
} from "../../../core/src/messaging-contract.js";
import * as http from "../../../core/src/http-pool.js";
import type { MetaSocialBinding, SocialConfig } from "./index.js";
import { normalizeMediaMime } from "../../../core/src/media.js";
import * as protocol from "./protocol.js";
const { account, DAY, fail, hash, mediaUrl, mid, SocialError, WEEK } = protocol;
const button = z.strictObject({
  title: z.string().min(1).max(20),
  payload: z.string().min(1).max(1000),
});
const instagramFormats: Record<string, RegExp> = {
  image: /^image\/(jpeg|png)$/u,
  audio: /^audio\/(aac|m4a|x-m4a|wav|x-wav|mp4)$/u,
  video: /^video\/(mp4|ogg|avi|x-msvideo|quicktime|webm)$/u,
  file: /^application\/pdf$/u,
};
function content(m: CanonicalMessage, ig: boolean) {
  const { type, text, mediaAttachments: files, interactive } = m;
  if ((files && type !== "MEDIA") || (interactive && type !== "CHOICE"))
    fail("CONTENT");
  if (type === "MEDIA") {
    if (text || files?.length !== 1) return fail("MEDIA");
    const file = files[0];
    const kind = file.type === "DOCUMENT" ? "file" : file.type.toLowerCase();
    const formats = instagramFormats[kind];
    if (!formats) fail("MEDIA");
    if (ig) {
      const max = kind === "image" ? 8_000_000 : 25_000_000;
      if ((file.sizeBytes ?? 0) > max) fail("MEDIA");
      const mime = normalizeMediaMime(file.mimeType ?? "");
      if ((kind === "file" || file.mimeType) && !formats.test(mime))
        fail("MEDIA");
    }
    const url = mediaUrl.parse(file.url);
    return { attachment: { type: kind, payload: { url } } };
  }
  if (!text?.trim()) return fail("TEXT");
  const bytes = ig && type !== "COMMENT";
  const length = bytes ? Buffer.byteLength(text) : Array.from(text).length;
  if (length > (ig ? 1000 : 2000)) fail("TEXT");
  if (type === "TEXT" || type === "COMMENT") return { text };
  if (type !== "CHOICE" || ig) return fail("CONTENT");
  const { kind, options } = z
    .strictObject({
      kind: z.enum(["QUICK_REPLY", "BUTTON"]),
      options: z.array(button).min(1).max(13),
    })
    .parse(interactive);
  if (kind === "QUICK_REPLY") {
    const quick_replies = options.map((o) => ({ content_type: "text", ...o }));
    return { text, quick_replies };
  }
  if (options.length > 3 || text.length > 640) fail("BUTTON");
  const buttons = options.map((o) => ({ type: "postback", ...o }));
  const payload = { template_type: "button", text, buttons };
  return { attachment: { type: "template", payload } };
}

function request(m: CanonicalMessage, c: SocialConfig) {
  const { accountId, provider, pageId } = c;
  const { sender, recipients, type, commentId, metadata } = m;
  const reply = m.replyToExternalId;
  const ig = provider === "instagram";
  if (
    m.provider !== provider ||
    m.direction !== "OUTBOUND" ||
    sender.type !== "EXTERNAL_ID" ||
    sender.value !== accountId ||
    recipients.length !== 1 ||
    recipients[0].type !== "EXTERNAL_ID"
  )
    fail("ADDRESS");
  const id = account.parse(recipients[0].value);
  const tag = metadata?.messageTag;
  // Meta retired event, account and post-purchase tags on April 27, 2026.
  if (metadata?.tag !== undefined) fail("TAG");
  if (tag !== undefined && (ig || tag !== "HUMAN_AGENT")) fail("TAG");
  const path = (pageId ?? accountId) + "/messages";
  if (commentId) {
    if (!ig || reply || !["COMMENT", "TEXT"].includes(type)) fail("COMMENT");
    const comment_id = account.parse(commentId);
    const message = content(m, ig);
    return type === "COMMENT"
      ? { path: comment_id + "/replies", body: { message: m.text } }
      : { path, body: { recipient: { comment_id }, message } };
  }
  if (type === "COMMENT") fail("COMMENT");
  const recipient = { id };
  if (ig && type === "REACTION") {
    if (m.text || m.mediaAttachments || m.interactive) fail("REACTION");
    const action = z.enum(["react", "unreact"]).parse(metadata?.action);
    const reaction =
      action === "react"
        ? z.string().min(1).max(32).parse(metadata?.reaction)
        : undefined;
    const payload = { message_id: mid.parse(reply), reaction };
    return { path, body: { recipient, sender_action: action, payload } };
  }
  const messaging_type = ig ? undefined : tag ? "MESSAGE_TAG" : "RESPONSE";
  const reply_to = reply ? { mid: reply } : undefined;
  const message = content(m, ig);
  return { path, body: { recipient, messaging_type, tag, message, reply_to } };
}

export async function send(
  c: SocialConfig,
  binding: MetaSocialBinding,
  input: CanonicalMessage,
  token: () => Promise<string>,
) {
  let attempted = false;
  let settled = false;
  try {
    c.signal?.throwIfAborted();
    const m = CanonicalMessageSchema.parse(input);
    const { path, body } = request(m, c);
    const { commentId, conversationId, id: messageId } = m;
    const recipientId = m.recipients[0].value;
    const isPublic = m.type === "COMMENT";
    const reply = isPublic ? "PUBLIC_REPLY" : "PRIVATE_REPLY";
    const operation = commentId ? reply : "DM";
    const site = c.authMode === "PAGE_OAUTH" ? "facebook" : "instagram";
    const url = `https://graph.${site}.com/${c.graphVersion}/${path}`;
    const human = "tag" in body && body.tag === "HUMAN_AGENT";
    const saved = await c.authorizeAndSend(
      {
        ...binding,
        messageId,
        conversationId,
        recipientId,
        operation,
        commentId,
        ...(m.replyToExternalId && { replyToExternalId: m.replyToExternalId }),
        ...(m.threadExternalId && { threadExternalId: m.threadExternalId }),
        humanAgentRequested: human,
        requestHash: hash(url, recipientId, body),
      },
      async (policy) => {
        if (settled) fail("POLICY");
        c.signal?.throwIfAborted();
        const access = await token();
        if (settled) fail("POLICY");
        const now = (c.now ?? Date.now)();
        const start = commentId
          ? policy.commentCreatedAtMs
          : policy.lastInboundAtMs;
        const seconds = isPublic ? Infinity : commentId || human ? WEEK : DAY;
        if (
          !Number.isSafeInteger(now) ||
          !start ||
          !Number.isSafeInteger(start) ||
          start < 0 ||
          now < start ||
          now - start >= seconds * 1000 ||
          (human && policy.humanAgentApproved !== true) ||
          (operation === "PRIVATE_REPLY" &&
            policy.privateReplyAvailable !== true)
        )
          fail("POLICY");
        if (attempted) fail("REPLAY", false);
        c.signal?.throwIfAborted();
        attempted = true;
        try {
          const pool = http.getSharedOutboundHttpPool("meta-social");
          const timeout = AbortSignal.timeout(15_000);
          const init = {
            method: "POST",
            redirect: "error" as const,
            signal: c.signal ? AbortSignal.any([c.signal, timeout]) : timeout,
            headers: {
              Authorization: "Bearer " + access,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          };
          const response = await http.fetchOnceWithPool(
            url,
            init,
            pool,
            c.fetchImpl,
          );
          const bytes = await http.readBoundedBytes(response, 65536, Error);
          init.signal.throwIfAborted();
          // A transport can surface 421 directly instead of attempting a replay.
          if (response.status === 421) fail("UNKNOWN_OUTCOME", false);
          if (!response.ok)
            fail("GRAPH", response.status >= 400 && response.status < 500);
          const result = JSON.parse(http.UTF8_FATAL_DECODER.decode(bytes));
          if (!result || result.error) fail("RESPONSE", false);
          if (operation === "PUBLIC_REPLY") return account.parse(result.id);
          if (result.recipient_id !== recipientId) fail("RESPONSE", false);
          if (m.type === "REACTION" && !result.message_id) return messageId;
          return mid.parse(result.message_id);
        } catch (error) {
          if (error instanceof SocialError) throw error;
          return fail("UNKNOWN_OUTCOME", false);
        }
      },
    );
    c.signal?.throwIfAborted();
    return { ...m, externalId: mid.parse(saved) };
  } catch (error) {
    if (c.signal?.aborted)
      return fail(attempted ? "UNKNOWN_OUTCOME" : "CANCELLED", !attempted);
    if (error instanceof SocialError) throw error;
    return fail(attempted ? "UNKNOWN_OUTCOME" : "INVALID_REQUEST", !attempted);
  } finally {
    // The policy transaction may no longer own the reservation once it settles.
    settled = true;
  }
}
