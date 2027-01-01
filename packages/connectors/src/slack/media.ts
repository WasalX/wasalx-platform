import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { z } from "zod";
import {
  cancelResponseBody,
  createOutboundHttpPool,
  fetchOnceWithPool,
  readBoundedBytes,
} from "../../../core/src/http-pool.js";
import {
  maximumMediaBytes,
  normalizeMediaMime,
  safeMediaFilename,
} from "../../../core/src/media.js";
import type {
  CanonicalMediaAttachment,
  CanonicalMessage,
} from "../../../core/src/messaging-contract.js";
import { resolveAndValidate } from "../custom-http/ssrf.js";
import type { ResolveDns } from "../provider-endpoint-policy.js";
import {
  ProviderError,
  type PreparedProviderMedia,
  type SendMessage,
} from "../types.js";
import { fileId, invalidSend } from "./canonical.js";
import type { ConnectorConnectionContext } from "./index.js";

type FileDescription = Required<
  Pick<CanonicalMediaAttachment, "type" | "fileName" | "mimeType" | "sizeBytes">
>;

/** One worker-owned dispatch. Both closures capture the same locked CLEAN
 * attachment and lease. No storage locator or database handle crosses here. */
export type SlackFileAttempt = Readonly<
  ConnectorConnectionContext & {
    messageId: string;
    conversationId: string;
    threadExternalId?: string;
    replyToExternalId?: string;
    attachment: Readonly<FileDescription>;
    sha256: string;
    signal: AbortSignal;
    /** Atomically consume the durable claim. Refuse previously started attempts. */
    claimBytes(): Promise<Uint8Array | undefined>;
    /** Return true only after a durable conditional write for this claim. */
    recordUploaded(providerMediaId: string): Promise<boolean>;
  }
>;

type UploadTransport = {
  reserve: (body: URLSearchParams) => Promise<unknown>;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDns;
  timeoutMs: number;
  signal?: AbortSignal;
};

export function unverifiedUpload() {
  return new ProviderError(
    "Slack file upload could not be verified",
    false,
    "SLACK_UPLOAD_UNVERIFIED",
    undefined,
    false,
  );
}

function validateDescription(
  filename?: string,
  mimeType?: string,
  size?: number,
) {
  const limit =
    typeof mimeType === "string" && mimeType.length <= 256
      ? maximumMediaBytes(mimeType)
      : undefined;
  if (
    typeof filename !== "string" ||
    filename.length > 512 ||
    filename === "." ||
    /[\p{Cs}\p{Zl}\p{Zp}]/u.test(filename) ||
    safeMediaFilename(filename) !== filename ||
    typeof limit !== "number" ||
    typeof size !== "number" ||
    size < 1 ||
    size > limit
  )
    throw new ProviderError(
      "Slack media is invalid or exceeds the upload limit",
      false,
      "SLACK_MEDIA_INVALID",
    );
}

export function validateSlackMedia(
  media: SendMessage["media"],
  sha256?: string,
) {
  const { filename, bytes, mimeType, providerMediaId } = media ?? {};
  if (
    providerMediaId !== undefined ||
    !(bytes instanceof Uint8Array) ||
    !filename
  )
    throw new ProviderError(
      "Slack media is invalid",
      false,
      "SLACK_MEDIA_INVALID",
    );
  validateDescription(filename, mimeType, bytes.byteLength);
  // Copy only the caller's view, keeping the reserved length and POST in sync.
  const snapshot = new Uint8Array(bytes);
  if (
    sha256 !== undefined &&
    createHash("sha256").update(snapshot).digest("hex") !== sha256
  )
    invalidSend();
  return { filename, bytes: snapshot };
}

export function validateFileAttempt(
  attempt: SlackFileAttempt,
  scope: ConnectorConnectionContext,
  message: CanonicalMessage,
) {
  const file = message.mediaAttachments?.[0];
  const { attachment, signal } = attempt;
  if (
    !(signal instanceof AbortSignal) ||
    signal.aborted ||
    typeof attempt.claimBytes !== "function" ||
    typeof attempt.recordUploaded !== "function" ||
    attempt.tenantId !== scope.tenantId ||
    attempt.connectionId !== scope.connectionId ||
    attempt.messageId !== message.id ||
    attempt.conversationId !== message.conversationId ||
    attempt.threadExternalId !== message.threadExternalId ||
    attempt.replyToExternalId !== message.replyToExternalId ||
    typeof attempt.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(attempt.sha256) ||
    !attachment ||
    !file ||
    file.metadata !== undefined ||
    file.type !== attachment.type ||
    file.fileName !== attachment.fileName ||
    file.mimeType !== attachment.mimeType ||
    file.sizeBytes !== attachment.sizeBytes ||
    !file.mimeType ||
    file.mimeType !== normalizeMediaMime(file.mimeType) ||
    (file.type !== "FILE" &&
      file.type !== "DOCUMENT" &&
      !file.mimeType.startsWith(file.type.toLowerCase() + "/"))
  )
    invalidSend();
  validateDescription(file.fileName, file.mimeType, file.sizeBytes);
}

export async function claimSlackMedia(attempt: SlackFileAttempt) {
  const { signal, attachment } = attempt;
  if (signal.aborted) invalidSend();
  let bytes;
  try {
    bytes = await attempt.claimBytes();
  } catch {
    throw unverifiedUpload();
  }
  // An unavailable claim can indicate an earlier, ambiguous attempt.
  if (bytes === undefined) throw unverifiedUpload();
  if (
    signal.aborted ||
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength !== attachment.sizeBytes
  )
    invalidSend();
  return {
    filename: attachment.fileName,
    mimeType: attachment.mimeType,
    bytes,
  };
}

const ReservationSchema = z.object({
  ok: z.literal(true),
  error: z.never().optional(),
  file_id: z.string().regex(fileId),
  upload_url: z.string().max(2_048),
});

function reservation(value: unknown) {
  const parsed = ReservationSchema.safeParse(value);
  if (!parsed.success) throw unverifiedUpload();
  const { upload_url, file_id } = parsed.data;
  const url = URL.parse(upload_url);
  if (
    !url ||
    url.href !== upload_url ||
    url.protocol !== "https:" ||
    url.host !== "files.slack.com" ||
    url.href !== url.origin + url.pathname ||
    !/^\/upload\/v1\/[A-Za-z0-9_-]+$/u.test(url.pathname)
  )
    throw unverifiedUpload();
  return { url, providerMediaId: file_id };
}

async function upload(
  url: URL,
  bytes: Uint8Array<ArrayBuffer>,
  { resolveDns, fetchImpl, timeoutMs, signal }: UploadTransport,
) {
  // Use the same public-address policy as the API and pin the validated
  // answers to this connection so the upload cannot re-resolve its host.
  signal?.throwIfAborted();
  const addresses = await resolveAndValidate(
    url.hostname,
    resolveDns ?? ((host) => lookup(host, { all: true })),
  );
  signal?.throwIfAborted();
  const dispatcher = createOutboundHttpPool("slack-upload", {
    connect: {
      lookup: (_host, options, callback) => {
        const first = addresses[0]!;
        if (options.all) callback(null, addresses);
        else callback(null, first.address, first.family);
      },
    },
  });
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const init: RequestInit = {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
      credentials: "omit",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    };
    const response = await fetchOnceWithPool(url, init, dispatcher, fetchImpl);
    if (response.status !== 200 || response.redirected) {
      cancelResponseBody(response);
      throw unverifiedUpload();
    }
    // Slack specifies HTTP 200 for raw uploads and may acknowledge the byte count.
    const receipt = await readBoundedBytes(response, 64, unverifiedUpload);
    const length = response.headers.get("content-length");
    if (
      length !== null &&
      !response.headers.has("content-encoding") &&
      length !== String(receipt.byteLength)
    )
      throw unverifiedUpload();
    if (
      receipt.length &&
      Buffer.from(receipt)
        .toString("utf8")
        .replace(/\r?\n$/u, "") !== `OK - ${bytes.byteLength}`
    )
      throw unverifiedUpload();
  } finally {
    await dispatcher.destroy();
  }
}

export async function prepareSlackMedia(
  { filename, bytes }: ReturnType<typeof validateSlackMedia>,
  transport: UploadTransport,
): Promise<PreparedProviderMedia> {
  const body = new URLSearchParams({
    filename,
    length: String(bytes.byteLength),
  });
  try {
    const { url, providerMediaId } = reservation(await transport.reserve(body));
    await upload(url, bytes, transport);
    transport.signal?.throwIfAborted();
    return { providerMediaId };
  } catch {
    // Never propagate provider bodies, signed URLs or resolver/transport errors.
    throw unverifiedUpload();
  }
}
