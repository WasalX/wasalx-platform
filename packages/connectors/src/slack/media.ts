import { lookup } from "node:dns/promises";
import { z } from "zod";
import {
  cancelResponseBody,
  createOutboundHttpPool,
  readBoundedBytes,
  type PooledRequestInit,
} from "../../../core/src/http-pool.js";
import {
  maximumMediaBytes,
  safeMediaFilename,
} from "../../../core/src/media.js";
import { resolveAndValidate } from "../custom-http/ssrf.js";
import type { ResolveDns } from "../provider-endpoint-policy.js";
import {
  ProviderError,
  type PreparedProviderMedia,
  type SendMessage,
} from "../types.js";

type UploadTransport = {
  reserve: (body: URLSearchParams) => Promise<unknown>;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDns;
  timeoutMs: number;
};

function unverifiedUpload() {
  return new ProviderError(
    "Slack file upload could not be verified",
    false,
    "SLACK_UPLOAD_UNVERIFIED",
    undefined,
    false,
  );
}

export function validateSlackMedia(media: SendMessage["media"]) {
  const { filename, bytes, mimeType, providerMediaId } = media ?? {};
  const limit =
    typeof mimeType === "string" && mimeType.length <= 256
      ? maximumMediaBytes(mimeType)
      : undefined;
  if (
    providerMediaId !== undefined ||
    typeof filename !== "string" ||
    filename.length > 512 ||
    filename === "." ||
    /[\p{Cs}\p{Zl}\p{Zp}]/u.test(filename) ||
    safeMediaFilename(filename) !== filename ||
    !(bytes instanceof Uint8Array) ||
    typeof limit !== "number" ||
    bytes.byteLength < 1 ||
    bytes.byteLength > limit
  )
    throw new ProviderError(
      "Slack media is invalid or exceeds the upload limit",
      false,
      "SLACK_MEDIA_INVALID",
    );
  // Copy only the caller's view, keeping the reserved length and POST in sync.
  return { filename, bytes: new Uint8Array(bytes) };
}

const ReservationSchema = z.object({
  ok: z.literal(true),
  error: z.never().optional(),
  file_id: z.string().regex(/^F[A-Z0-9]{1,63}$/u),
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
  { resolveDns, fetchImpl = fetch, timeoutMs }: UploadTransport,
) {
  // Use the same public-address policy as the API and pin the validated
  // answers to this connection so the upload cannot re-resolve its host.
  const addresses = await resolveAndValidate(
    url.hostname,
    resolveDns ?? ((host) => lookup(host, { all: true })),
  );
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
    const init: PooledRequestInit = {
      dispatcher,
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMs),
    };
    const response = await fetchImpl(url, init);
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
    return { providerMediaId };
  } catch {
    // Never propagate provider bodies, signed URLs or resolver/transport errors.
    throw unverifiedUpload();
  }
}
