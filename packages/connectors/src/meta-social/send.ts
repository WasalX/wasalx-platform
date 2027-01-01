import { z } from "zod";
import {
  CanonicalMessageSchema,
  type CanonicalMessage,
} from "../../../core/src/messaging-contract.js";
import {
  fetchWithPool,
  getSharedOutboundHttpPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
import type { MetaSocialBinding, SocialConfig } from "./index.js";
import {
  account,
  DAY,
  fail,
  hash,
  mediaUrl,
  mid,
  SocialError,
  WEEK,
} from "./protocol.js";

const button = z.strictObject({
  title: z.string().min(1).max(20),
  payload: z.string().min(1).max(1000),
});
function content(m: CanonicalMessage, ig: boolean) {
  const { type, text, mediaAttachments: files, interactive } = m;
  if ((files && type !== "MEDIA") || (interactive && type !== "CHOICE"))
    fail("CONTENT");
  if (type === "MEDIA") {
    if (text || files?.length !== 1) return fail("MEDIA");
    const file = files[0];
    const kind = file.type === "DOCUMENT" ? "file" : file.type.toLowerCase();
    if (!["image", "audio", "video", "file"].includes(kind)) fail("MEDIA");
    return {
      attachment: { type: kind, payload: { url: mediaUrl.parse(file.url) } },
    };
  }
  if (!text?.trim() || Array.from(text).length > (ig ? 1000 : 2000))
    return fail("TEXT");
  if (type === "TEXT" || type === "COMMENT") return { text };
  if (type !== "CHOICE" || ig) return fail("CONTENT");
  const { kind, options } = z
    .strictObject({
      kind: z.enum(["QUICK_REPLY", "BUTTON"]),
      options: z.array(button).min(1).max(13),
    })
    .parse(interactive);
  if (kind === "QUICK_REPLY")
    return {
      text,
      quick_replies: options.map((o) => ({ content_type: "text", ...o })),
    };
  if (options.length > 3 || text.length > 640) fail("BUTTON");
  const buttons = options.map((o) => ({ type: "postback", ...o }));
  return {
    attachment: {
      type: "template",
      payload: { template_type: "button", text, buttons },
    },
  };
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
  if (
    metadata?.tag !== undefined ||
    (tag !== undefined && (ig || tag !== "HUMAN_AGENT"))
  )
    fail("TAG");
  const path = (pageId ?? accountId) + "/messages";
  if (commentId) {
    if (!ig || reply || !["COMMENT", "TEXT"].includes(type)) fail("COMMENT");
    const comment_id = account.parse(commentId);
    const message = content(m, ig);
    return type === "COMMENT"
      ? { path: comment_id + "/replies", body: { message: m.text } }
      : {
          path,
          body: { recipient: { comment_id }, message },
        };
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
    return {
      path,
      body: {
        recipient,
        sender_action: action,
        payload: { message_id: mid.parse(reply), reaction },
      },
    };
  }
  const messaging_type = ig ? undefined : tag ? "MESSAGE_TAG" : "RESPONSE";
  return {
    path,
    body: {
      recipient,
      messaging_type,
      tag,
      message: content(m, ig),
      reply_to: reply ? { mid: reply } : undefined,
    },
  };
}

export async function send(
  c: SocialConfig,
  binding: MetaSocialBinding,
  input: CanonicalMessage,
  token: () => Promise<string>,
) {
  let attempted = false;
  try {
    const m = CanonicalMessageSchema.parse(input);
    const { path, body } = request(m, c);
    const { commentId, conversationId, id: messageId } = m;
    const recipientId = m.recipients[0].value;
    const operation = !commentId
      ? "DM"
      : m.type === "COMMENT"
        ? "PUBLIC_REPLY"
        : "PRIVATE_REPLY";
    const host =
      c.authMode === "PAGE_OAUTH"
        ? "graph.facebook.com"
        : "graph.instagram.com";
    const url = `https://${host}/${c.graphVersion}/${path}`;
    const human = "tag" in body && body.tag === "HUMAN_AGENT";
    const saved = await c.authorizeAndSend(
      {
        ...binding,
        messageId,
        conversationId,
        recipientId,
        operation,
        commentId,
        humanAgentRequested: human,
        requestHash: hash(url, recipientId, body),
      },
      async (policy) => {
        const access = await token();
        const now = (c.now ?? Date.now)();
        const start = commentId
          ? policy.commentCreatedAtMs
          : policy.lastInboundAtMs;
        const seconds =
          operation === "PUBLIC_REPLY"
            ? Infinity
            : commentId || human
              ? WEEK
              : DAY;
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
        attempted = true;
        try {
          const response = await fetchWithPool(
            url,
            {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(15_000),
              headers: {
                Authorization: "Bearer " + access,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(body),
            },
            getSharedOutboundHttpPool("meta-social"),
            c.fetchImpl,
          );
          const bytes = await readBoundedBytes(
            response,
            65536,
            () => new Error(),
          );
          if (!response.ok)
            fail("GRAPH", response.status >= 400 && response.status < 500);
          const result = JSON.parse(UTF8_FATAL_DECODER.decode(bytes));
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
    return { ...m, externalId: mid.parse(saved) };
  } catch (error) {
    if (error instanceof SocialError) throw error;
    return fail(attempted ? "UNKNOWN_OUTCOME" : "INVALID_REQUEST", !attempted);
  }
}
