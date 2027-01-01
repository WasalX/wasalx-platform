import { z } from "zod";
import type { CanonicalMessage } from "../../../core/src/messaging-contract.js";
import { buttonId, identifier, instant, localId, mediaId } from "./webhook.js";

import { tiktokReplySeconds as windowSeconds } from "../../../core/src/messaging-providers.js";
const nonBlank = (limit: number) => z.string().max(limit).regex(/\S/u);
const card = (type: "QA_BUTTON_CARD" | "QA_LINK_CARD", limit: number) =>
  z.strictObject({
    type: z.literal(type),
    title: nonBlank(40),
    buttons: z
      .array(
        z.strictObject({
          type: z.literal("REPLY"),
          title: nonBlank(limit),
          id: buttonId,
        }),
      )
      .min(1)
      .max(3),
  });
const template = z.discriminatedUnion("type", [
  card("QA_BUTTON_CARD", 20),
  card("QA_LINK_CARD", 40),
]);
const attachment = z.union([
  z.strictObject({
    type: z.literal("IMAGE"),
    metadata: z.strictObject({ mediaObjectId: mediaId }),
  }),
  z.strictObject({ type: z.literal("IMAGE"), providerMediaId: mediaId }),
  z.strictObject({
    type: z.literal("OTHER"),
    providerMediaId: mediaId,
    metadata: z.strictObject({ kind: z.literal("SHARE_POST") }),
  }),
]);

export function replyContent(m: CanonicalMessage, businessId: string) {
  const [peer] = m.recipients;
  if (
    m.provider !== "tiktok" ||
    m.direction !== "OUTBOUND" ||
    m.sender.type !== "EXTERNAL_ID" ||
    m.sender.value !== businessId ||
    m.recipients.length !== 1 ||
    peer.type !== "EXTERNAL_ID" ||
    peer.value === businessId ||
    m.threadExternalId ||
    m.commentId ||
    m.replyToExternalId ||
    [m.text, m.mediaAttachments, m.interactive].filter((x) => x !== undefined)
      .length !== 1
  )
    return null;
  switch (m.type) {
    case "TEXT":
      return {
        message_type: "TEXT",
        text: { body: nonBlank(6000).parse(m.text) },
      } as const;
    case "TEMPLATE":
      return {
        message_type: "TEMPLATE",
        template: template.parse(m.interactive),
      } as const;
    case "MEDIA": {
      const [media] = z.tuple([attachment]).parse(m.mediaAttachments);

      if (media.type === "IMAGE")
        return {
          message_type: "IMAGE",
          asset:
            "providerMediaId" in media
              ? { source: "UPLOADED" as const, id: media.providerMediaId }
              : { source: "LOCAL" as const, id: media.metadata.mediaObjectId },
        } as const;
      return {
        message_type: "SHARE_POST",
        share_post: { item_id: media.providerMediaId },
      } as const;
    }
    default:
      return null;
  }
}

export const binding = z.object({
  revisionId: identifier,
  version: z.int().positive().optional(),
  routeId: identifier.optional(),
  routeVersion: z
    .string()
    .regex(/^[1-9]\d{0,18}$/u)
    .optional(),
  tenantId: identifier,
  connectionId: identifier,
  appId: identifier,
  businessId: identifier,
});
export const target = binding.extend({
  conversationId: localId,
  peerId: identifier,
  messageId: localId,
});
type ReplyTarget = z.infer<typeof target>;
export type ReplyRequest = ReplyTarget & {
  kind: NonNullable<ReturnType<typeof replyContent>>["message_type"];
  assetId?: string;
  imageSource?: "LOCAL" | "UPLOADED";
};
export const conversationType = z.enum(["SINGLE", "STRANGER"]);
const imageEvidence = z.object({
  conversationType,
  approved: z.literal(true),
  scanState: z.literal("CLEAN"),
  expiresAtMs: instant,
  asset: z.discriminatedUnion("source", [
    z.strictObject({ source: z.literal("UPLOADED"), uploadedAtMs: instant }),
    z.strictObject({
      source: z.literal("LOCAL"),
      mediaObjectId: mediaId,
      mimeType: z.enum(["image/jpeg", "image/png"]),
      byteSize: z.int().positive().max(3_000_000),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      bytes: z.instanceof(Uint8Array),
    }),
  ]),
});
export const reservation = target.extend({
  image: imageEvidence.optional(),
  kind: identifier,
  userInitiated: z.literal(true),
  peerRegionAllowed: z.literal(true),
  lastInboundAtMs: instant,
  // One-based slot allocated atomically, including pending sends.
  slot: z.int().min(1).max(10),
  imageSend: z.boolean().optional(),
  ownedAssetId: identifier.optional(),
});

export type ReplyReservation = z.infer<typeof reservation>;

export function eligible(
  request: ReplyRequest,
  grant: ReplyReservation,
  now: number,
) {
  const age = now - grant.lastInboundAtMs;
  return (
    (Object.keys(target.shape) as (keyof ReplyTarget)[]).every(
      (key) => grant[key] === request[key],
    ) &&
    request.kind === grant.kind &&
    age >= 0 &&
    age < windowSeconds * 1000 &&
    (request.kind !== "IMAGE" ||
      (grant.imageSend === true &&
        grant.image &&
        grant.image.expiresAtMs > now &&
        grant.image.asset.source === request.imageSource &&
        (grant.image.asset.source === "LOCAL"
          ? grant.image.asset.mediaObjectId === request.assetId
          : now >= grant.image.asset.uploadedAtMs &&
            now - grant.image.asset.uploadedAtMs < 30 * 86_400_000))) &&
    (!request.assetId || grant.ownedAssetId === request.assetId)
  );
}
