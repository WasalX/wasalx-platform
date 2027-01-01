import { createHash } from "node:crypto";
import { z } from "zod";
import {
  cancelResponseBody,
  readBoundedBytes,
} from "../../../core/src/http-pool.js";
import {
  maximumMediaBytes,
  MediaService,
  normalizeMediaMime,
} from "../../../core/src/media.js";
import type { CanonicalMessage } from "../../../core/src/messaging-contract.js";
import {
  binding,
  conversationType,
  target,
  type ReplyReservation,
} from "./reply.js";
import type { MessageApi } from "./transport.js";
import { identifier, mediaId } from "./webhook.js";

const capability = z.tuple([
  z.object({
    capability_type: z.literal("IMAGE_SEND"),
    capability_result: z.literal(true),
  }),
]);

async function requireImages(
  api: MessageApi,
  scope: z.infer<typeof target>,
  type: z.infer<typeof conversationType>,
) {
  const params = new URLSearchParams({
    business_id: scope.businessId,
    conversation_id: scope.conversationId,
    conversation_type: type,
    capability_types: JSON.stringify(["IMAGE_SEND"]),
  });
  capability.parse(
    (await api.request("capabilities/get/", params)).capability_infos,
  );
}

export async function prepareImage(
  api: MessageApi,
  grant: ReplyReservation,
  checkReply: () => void,
) {
  const { asset, conversationType } = grant.image!;
  let form;
  if (asset.source === "LOCAL") {
    if (asset.bytes.byteLength !== asset.byteSize)
      throw new Error("Invalid image size");
    // Snapshot before awaiting I/O and compare with the approved CLEAN record.
    const bytes = new Uint8Array(asset.bytes);
    const prefix =
      asset.mimeType === "image/png" ? "89504e470d0a1a0a" : "ffd8ff";
    if (
      Buffer.from(bytes.subarray(0, prefix.length / 2)).toString("hex") !==
        prefix ||
      createHash("sha256").update(bytes).digest("hex") !== asset.sha256
    )
      throw new Error("Invalid image digest");
    form = new FormData();
    form.set("business_id", grant.businessId);
    form.set("media_type", "IMAGE");
    form.set(
      "file",
      new Blob([bytes], { type: asset.mimeType }),
      asset.mimeType === "image/png" ? "image.png" : "image.jpg",
    );
  }
  await requireImages(api, grant, conversationType);
  if (!form) return grant.ownedAssetId!;
  checkReply();
  return mediaId.parse((await api.request("media/upload/", form)).media_id);
}

const inbound = target.extend({
  assetId: mediaId,
  kind: z.enum(["IMAGE", "VIDEO"]),
});
const claim = inbound.extend({
  peerRegionAllowed: z.literal(true),
  userInitiated: z.literal(true),
  conversationType,
  retentionDays: z.int().min(1).max(3650),
});
type Inbound = z.infer<typeof inbound>;
type ClaimMedia = (
  request: Readonly<Inbound>,
  signal: AbortSignal,
) => Promise<z.infer<typeof claim> | null>;

export const inboundMedia = z.strictObject({
  claim: z.custom<ClaimMedia>((fn) => typeof fn === "function"),
  service: z.instanceof(MediaService),
  // The API does not publish a fixed CDN origin. Pin a reviewed server value.
  downloadOrigin: z
    .string()
    .max(256)
    .refine((origin) => {
      const url = URL.parse(origin);
      return (
        url?.origin === origin &&
        url.protocol === "https:" &&
        !url.port &&
        /^([a-z0-9-]+\.)+(tiktok|tiktokcdn)\.com$/u.test(url.hostname)
      );
    }),
});

const formats = {
  IMAGE: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  VIDEO: z.literal("video/mp4"),
};

export async function ingestMedia(
  api: MessageApi,
  config: z.infer<typeof inboundMedia>,
  account: z.infer<typeof binding>,
  message: CanonicalMessage,
) {
  const [file] = message.mediaAttachments ?? [];
  const request = Object.freeze(
    inbound.parse({
      ...binding.parse(account),
      conversationId: message.conversationId,
      peerId: message.sender.value,
      messageId: message.externalId,
      assetId: file?.providerMediaId,
      kind: file?.type,
    }),
  );
  const proof = claim.parse(await config.claim(request, api.signal));
  if (
    (Object.keys(inbound.shape) as (keyof Inbound)[]).some(
      (key) => proof[key] !== request[key],
    )
  )
    throw new Error("Invalid TikTok media claim");
  if (proof.kind === "IMAGE")
    await requireImages(api, proof, proof.conversationType);
  const data = await api.request("media/download/", {
    business_id: proof.businessId,
    conversation_id: proof.conversationId,
    message_id: proof.messageId,
    media_id: proof.assetId,
    media_type: proof.kind,
  });
  const raw = z.string().max(8192).parse(data.download_url);
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.origin !== config.downloadOrigin ||
    url.username ||
    url.password ||
    raw.includes("#") ||
    url.href !== raw
  )
    throw new Error("Invalid TikTok download URL");
  const response = await api.download(url);
  const mime = formats[proof.kind].safeParse(
    normalizeMediaMime(response.headers.get("content-type") ?? ""),
  );
  const length = response.headers.get("content-length");
  if (!mime.success || (length !== null && !/^[1-9]\d*$/u.test(length))) {
    cancelResponseBody(response);
    throw new Error("Invalid TikTok content type");
  }
  const bytes = await readBoundedBytes(
    response,
    maximumMediaBytes(mime.data),
    () => new Error("Oversized TikTok media"),
    api.signal,
  );
  if (!bytes.length || (length !== null && bytes.length !== Number(length)))
    throw new Error("Invalid TikTok content length");
  api.check();
  const { record } = await config.service.ingest({
    tenantId: proof.tenantId,
    bytes,
    declaredMime: mime.data,
    filename: "attachment." + mime.data.split("/")[1],
    retentionDays: proof.retentionDays,
    issueSignedUrl: false,
  });
  api.check();
  if (
    record.tenantId !== proof.tenantId ||
    record.scanState !== "CLEAN" ||
    record.mimeType !== mime.data ||
    record.byteSize !== bytes.length ||
    record.sha256 !== createHash("sha256").update(bytes).digest("hex")
  )
    throw new Error("Invalid TikTok ingestion result");
  return { mediaObjectId: identifier.parse(record.id) };
}
