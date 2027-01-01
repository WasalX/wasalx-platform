import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  maximumMediaBytes,
  type MediaRecord,
} from "../../../core/src/media.js";
import {
  cancelResponseBody,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
import { ProviderError } from "../types.js";

const base = "/2/media/upload";
const simpleLimit = 5_000_000;
const segmentSize = 4_000_000;
const day = 86_400_000;
const positive = z.int().positive();
const id = z.string().min(1).max(256).regex(/^\S+$/u);
const xId = z.string().regex(/^[1-9]\d{0,18}$/u);
const binding = z.strictObject({
  tenantId: id,
  connectionId: id,
  accountId: xId,
});
const owner = binding.extend({
  conversationId: id,
  assetId: id,
  mediaObjectId: id,
});
const target = z.strictObject({
  peerId: xId,
  route: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("dm") }),
    z.strictObject({ kind: z.literal("mention"), postId: xId }),
    z.strictObject({ kind: z.literal("mention-to-dm"), postId: xId }),
  ]),
});
export const xMediaGrant = z.strictObject({
  owner,
  target,
  mode: z.literal("approved"),
  meteredApproved: z.literal(true),
  subscriptionVerified: z.literal(true),
  scopes: z.array(z.string().min(1).max(128)).max(128),
  timeoutMs: positive.max(60_000).default(15_000),
});
const image = {
  dm: "dm_image",
  post: "tweet_image",
  limit: simpleLimit,
} as const;
const formats = {
  "image/jpeg": image,
  "image/png": image,
  "image/webp": image,
  "image/gif": { dm: "dm_gif", post: "tweet_gif", limit: 15_000_000 },
  "video/mp4": { dm: "dm_video", post: "tweet_video", limit: 512_000_000 },
} as const;
type Mime = keyof typeof formats;
const content = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  mimeType: z.enum(Object.keys(formats) as Mime[]),
  byteSize: positive,
});
const record = content.extend({
  id,
  tenantId: id,
  expiresAt: z.iso.datetime(),
  scanState: z.literal("CLEAN"),
});
const asset = z.strictObject({
  owner,
  record,
  durationMs: positive.optional(),
});
const receipt = z.strictObject({
  owner,
  target,
  content,
  category: z.enum(Object.values(formats).flatMap((f) => [f.dm, f.post])),
  uploadId: xId,
  startedAt: positive,
  expiresAt: positive,
});
const pending = receipt.extend({
  state: z.literal("processing"),
  checkAt: positive,
});
const ready = receipt.extend({ state: z.literal("ready") });

export type XMediaGrant = z.input<typeof xMediaGrant>;
export type XMediaAsset = {
  owner: z.infer<typeof owner>;
  record: Pick<MediaRecord, keyof z.infer<typeof record>>;
  durationMs?: number;
};
export type XMediaPending = z.infer<typeof pending>;
export type XMediaReady = z.infer<typeof ready>;
export type XMediaTransport = (
  request: z.infer<typeof binding> & {
    method: "GET" | "POST";
    path: string;
    body?: object;
    signal: AbortSignal;
  },
) => Promise<Response>;

const denied = () =>
  new ProviderError("X media access denied", false, "X_MEDIA_DENIED");
const unknown = () =>
  new ProviderError(
    "X media outcome unknown",
    false,
    "X_MEDIA_UNKNOWN",
    undefined,
    false,
  );

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw denied();
  return result.data;
}

// Both sides come from server reads: current dispatch approval and the
// independently resolved asset link plus its CLEAN MediaService record.
function authorize(input: XMediaGrant, source: XMediaAsset) {
  const { owner, target, scopes, timeoutMs } = validate(xMediaGrant, input);
  const { record, owner: link, durationMs } = validate(asset, source);
  const { accountId, tenantId, connectionId } = owner;
  const { peerId, route } = target;
  const post = route.kind === "mention";
  const expected = post
    ? `x:${accountId}:mention:${peerId}:${route.postId}`
    : `x:${accountId}:dm:${peerId}`;
  const required = post ? ["tweet.write"] : ["dm.read", "dm.write"];
  const { mimeType, byteSize, sha256 } = record;
  const video = mimeType === "video/mp4";
  const format = formats[mimeType];
  const expiresAt = Date.parse(record.expiresAt);
  if (
    !isDeepStrictEqual(owner, link) ||
    tenantId !== record.tenantId ||
    owner.mediaObjectId !== record.id ||
    peerId === accountId ||
    owner.conversationId !== expected ||
    !["users.read", "tweet.read", "media", ...required].every((s) =>
      scopes.includes(s),
    ) ||
    !(expiresAt > Date.now()) ||
    !(byteSize <= maximumMediaBytes(mimeType)) ||
    byteSize > format.limit ||
    (video &&
      (!durationMs ||
        durationMs < 500 ||
        durationMs > (post ? 1_200_000 : 140_000)))
  )
    throw denied();
  return {
    identity: { tenantId, connectionId, accountId },
    timeoutMs,
    expiresAt,
    scope: {
      owner,
      target,
      content: { mimeType, byteSize, sha256 },
      category: post ? format.post : format.dm,
    },
  };
}
type Context = ReturnType<typeof authorize>;

function match(ctx: Context, saved: z.infer<typeof receipt>) {
  const { startedAt, expiresAt } = saved;
  const now = Date.now();
  if (
    startedAt > now ||
    expiresAt <= now ||
    expiresAt > startedAt + day ||
    expiresAt > ctx.expiresAt ||
    !isDeepStrictEqual(saved.owner, ctx.scope.owner) ||
    !isDeepStrictEqual(saved.target, ctx.scope.target) ||
    !isDeepStrictEqual(saved.content, ctx.scope.content) ||
    saved.category !== ctx.scope.category
  )
    throw denied();
}

const processing = z.strictObject({
  state: z.enum(["pending", "in_progress", "failed", "succeeded"]),
  check_after_secs: z.int().nonnegative().optional(),
  progress_percent: z.int().min(0).max(100).optional(),
});
const lifetime = positive.max(Math.floor(Number.MAX_SAFE_INTEGER / 1000));
const initial = z.strictObject({
  id: xId,
  expires_after_secs: lifetime,
  media_key: z.string().optional(),
});
const result = initial.extend({
  expires_after_secs: lifetime.optional(),
  processing_info: processing.optional(),
  size: positive.optional(),
  image: z.object({}).optional(),
  video: z.object({}).optional(),
});
const appended = z.strictObject({ expires_at: lifetime });

// Bound transport and body reads together. No automatic replay of paid writes,
// including after non-cooperative transports time out.
async function request<T>(
  ctx: Context,
  transport: XMediaTransport,
  expiresAt: number,
  responseSchema: z.ZodType<T>,
  path: string,
  body?: object,
  method: "POST" | "GET" = "POST",
) {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0 || typeof transport !== "function") throw denied();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        controller.abort();
        reject(unknown());
      },
      Math.min(ctx.timeoutMs, remaining),
    );
  });
  let rejectedStatus: number | undefined;
  try {
    const response = await Promise.race([
      timeout,
      transport({
        ...ctx.identity,
        method,
        path,
        ...(body && { body }),
        signal: controller.signal,
      }),
    ]);
    const status = response.status;
    if (status !== 200 || response.redirected) {
      cancelResponseBody(response);
      if (
        !response.redirected &&
        status >= 400 &&
        status < 500 &&
        status !== 408
      )
        rejectedStatus = status;
    } else {
      const bytes = await Promise.race([
        timeout,
        readBoundedBytes(response, 64 * 1024, unknown),
      ]);
      return z
        .strictObject({ data: responseSchema })
        .parse(JSON.parse(UTF8_FATAL_DECODER.decode(bytes))).data;
    }
  } catch {
    throw unknown();
  } finally {
    clearTimeout(timer);
  }
  if (!rejectedStatus) throw unknown();
  throw new ProviderError(
    "X media rejected",
    false,
    "X_MEDIA_REJECTED",
    rejectedStatus,
  );
}

function outcome(
  ctx: Context,
  startedAt: number,
  expiresAt: number,
  at: number,
  data: z.infer<typeof result>,
  previousId?: string,
  checking = false,
): XMediaReady | XMediaPending {
  const { processing_info: info, id, expires_after_secs: ttl, size } = data;
  if (
    (previousId && id !== previousId) ||
    (size && size !== ctx.scope.content.byteSize) ||
    (!previousId && !ttl) ||
    (!info && (checking || ctx.scope.content.mimeType === "video/mp4"))
  )
    throw unknown();
  if (info?.state === "failed")
    throw new ProviderError(
      "X media processing failed",
      false,
      "X_MEDIA_FAILED",
    );
  const end = ttl ? Math.min(expiresAt, at + ttl * 1000) : expiresAt;
  if (end <= Date.now()) throw denied();
  const saved = { ...ctx.scope, uploadId: id, startedAt, expiresAt: end };
  if (!info || info.state === "succeeded") return { ...saved, state: "ready" };
  if (!info.check_after_secs) throw unknown();
  const checkAt = Date.now() + info.check_after_secs * 1000;
  if (checkAt >= end) throw denied();
  return { ...saved, state: "processing", checkAt };
}

export async function uploadXMedia(
  grant: XMediaGrant,
  source: XMediaAsset,
  input: Uint8Array,
  transport: XMediaTransport,
): Promise<XMediaReady | XMediaPending> {
  const ctx = authorize(grant, source);
  const { content, category } = ctx.scope;
  const { byteSize, mimeType, sha256 } = content;
  if (!(input instanceof Uint8Array) || input.byteLength !== byteSize)
    throw denied();
  // Snapshot before hashing. Subsequent chunks must use exactly the scanned bytes.
  const bytes = Buffer.from(input);
  if (createHash("sha256").update(bytes).digest("hex") !== sha256)
    throw denied();
  const startedAt = Date.now();
  let end = Math.min(ctx.expiresAt, startedAt + day);
  if (mimeType !== "video/mp4" && byteSize <= simpleLimit) {
    const data = await request(ctx, transport, end, result, base, {
      media_category: category,
      media: bytes.toString("base64"),
    });
    return outcome(ctx, startedAt, end, startedAt, data);
  }
  const init = await request(
    ctx,
    transport,
    end,
    initial,
    `${base}/initialize`,
    {
      media_category: category,
      media_type: mimeType,
      total_bytes: byteSize,
    },
  );
  end = Math.min(end, startedAt + init.expires_after_secs * 1000);
  const session = `${base}/${init.id}`;
  for (let offset = 0; offset < byteSize; offset += segmentSize) {
    const ack = await request(
      ctx,
      transport,
      end,
      appended,
      `${session}/append`,
      {
        segment_index: offset / segmentSize,
        media: bytes.toString("base64", offset, offset + segmentSize),
      },
    );
    end = Math.min(end, ack.expires_at * 1000);
  }
  const at = Date.now();
  const data = await request(
    ctx,
    transport,
    end,
    result,
    `${session}/finalize`,
  );
  return outcome(ctx, startedAt, end, at, data, init.id);
}

/** Resume only from protected server storage. One GET, no polling loop. */
export async function checkXMedia(
  grant: XMediaGrant,
  source: XMediaAsset,
  stored: XMediaPending,
  transport: XMediaTransport,
): Promise<XMediaReady | XMediaPending> {
  const ctx = authorize(grant, source);
  const saved = validate(pending, stored);
  match(ctx, saved);
  const at = Date.now();
  if (saved.checkAt > at || saved.checkAt <= saved.startedAt) throw denied();
  const path = `${base}?command=STATUS&media_id=${saved.uploadId}`;
  const data = await request(
    ctx,
    transport,
    saved.expiresAt,
    result,
    path,
    undefined,
    "GET",
  );
  return outcome(
    ctx,
    saved.startedAt,
    saved.expiresAt,
    at,
    data,
    saved.uploadId,
    true,
  );
}

/** Revalidate against the current trusted dispatch and asset before sending. */
export function xMediaForDispatch(
  grant: XMediaGrant,
  source: XMediaAsset,
  stored: XMediaReady,
) {
  const ctx = authorize(grant, source);
  const saved = validate(ready, stored);
  match(ctx, saved);
  return {
    target: { ...ctx.scope.target, mediaId: saved.uploadId },
    attachment: {
      type:
        saved.content.mimeType === "video/mp4"
          ? ("VIDEO" as const)
          : ("IMAGE" as const),
      providerMediaId: saved.uploadId,
    },
  };
}
