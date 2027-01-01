import { lookup } from "node:dns/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  cancelResponseBody,
  createOutboundHttpPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
  type PooledRequestInit,
} from "../../core/src/http-pool.js";
import {
  maximumMediaBytes,
  normalizeMediaMime,
  safeMediaFilename,
} from "../../core/src/media.js";
import {
  CanonicalMessageSchema,
  type CanonicalMediaAttachment,
  type CanonicalMessage,
} from "../../core/src/messaging-contract.js";
import { resolveAndValidate, type ResolveDns } from "./custom-http/ssrf.js";
import { ProviderError } from "./types.js";

export const scope = z.strictObject({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
});
const request = scope.extend({
  messageId: z.string().min(1).max(256),
  attachmentIndex: z.int().min(0).max(15),
});
type Request = z.infer<typeof request>;
type Connection = z.infer<typeof scope> & { secretReference: string };

export type MediaDependencies = {
  /** Trusted repository read of the admitted message AND its admitting installation identity. */
  loadAdmittedMessage(key: Omit<Request, "attachmentIndex">): Promise<unknown>;
  resolve(
    reference: string,
    owner: { kind: "exact"; expectedReference: string },
  ): Promise<unknown>;
  fetchImpl?: typeof fetch;
  resolveDns?: ResolveDns;
  timeoutMs?: number;
};

class Unavailable extends Error {}
function failure(retryable = false) {
  return new ProviderError(
    "Inbound media could not be verified",
    retryable,
    retryable ? "INBOUND_MEDIA_UNAVAILABLE" : "INBOUND_MEDIA_INVALID",
  );
}

export function requireMedia(valid: unknown): asserts valid {
  if (!valid) throw failure();
}

export function mediaLimit(mime: string, attachment: CanonicalMediaAttachment) {
  const mimeType = normalizeMediaMime(mime);
  const limit = maximumMediaBytes(mimeType);
  requireMedia(
    typeof limit === "number" &&
      (attachment.mimeType === undefined ||
        normalizeMediaMime(attachment.mimeType) === mimeType) &&
      (attachment.type === "FILE" ||
        attachment.type === "DOCUMENT" ||
        mimeType.startsWith(attachment.type.toLowerCase() + "/")) &&
      (attachment.sizeBytes === undefined ||
        (attachment.sizeBytes > 0 && attachment.sizeBytes <= limit)),
  );
  return { mimeType, limit };
}

export function mediaDownloader<T extends Connection>(
  provider: "slack" | "telegram",
  config: unknown,
  schema: z.ZodType<T>,
  deps: MediaDependencies,
  retrieve: (context: {
    binding: Readonly<T>;
    message: CanonicalMessage;
    attachment: CanonicalMediaAttachment;
    http: MediaHttp;
    credential(): Promise<unknown>;
  }) => Promise<{ bytes: Uint8Array; mimeType: string; filename: string }>,
) {
  const parsed = schema.safeParse(config);
  requireMedia(parsed.success);
  const binding = Object.freeze(parsed.data);
  const { tenantId, connectionId, secretReference } = binding;
  const prefix = `secret://${tenantId}/connections/${connectionId}/${provider}/`;
  const { timeoutMs = 20_000 } = deps;
  requireMedia(
    secretReference.startsWith(prefix) &&
      z.uuidv4().safeParse(secretReference.slice(prefix.length)).success &&
      Number.isInteger(timeoutMs) &&
      timeoutMs >= 1_000 &&
      timeoutMs <= 60_000,
  );

  return async (input: Request) => {
    const controller = new AbortController();
    const { signal } = controller;
    // One deadline includes lookup, secret resolution, DNS and both response streams.
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    async function download() {
      const key = request.parse(input);
      requireMedia(
        key.tenantId === tenantId && key.connectionId === connectionId,
      );
      const row = z.record(z.string(), z.unknown()).parse(
        await deps.loadAdmittedMessage({
          tenantId,
          connectionId,
          messageId: key.messageId,
        }),
      );
      const message = CanonicalMessageSchema.parse(row.message);
      // Admitted IDs are opaque. Schema trimming must not turn another ID into a match.
      requireMedia(isDeepStrictEqual(row.message, message));
      const attachment = message.mediaAttachments?.[key.attachmentIndex];
      requireMedia(
        message.id === key.messageId &&
          message.direction === "INBOUND" &&
          message.provider === provider &&
          (row.provider === undefined || row.provider === provider) &&
          message.type === "MEDIA" &&
          message.recipients.length === 1 &&
          message.recipients[0].type === "EXTERNAL_ID" &&
          message.recipients[0].value === message.conversationId &&
          message.sender.type === "EXTERNAL_ID" &&
          message.metadata?.eventId === message.id &&
          (message.metadata.eventKind === "MESSAGE" ||
            message.metadata.eventKind === "EDITED") &&
          attachment?.providerMediaId &&
          message.mediaAttachments?.every(
            (item) => !item.url && item.providerMediaId,
          ),
      );
      for (const [field, value] of Object.entries(binding)) {
        if (field !== "secretReference" || field in row)
          requireMedia(row[field] === value);
        for (const evidence of [message.metadata, attachment.metadata]) {
          if (evidence && field in evidence)
            requireMedia(evidence[field] === value);
        }
      }
      if (attachment.mimeType) mediaLimit(attachment.mimeType, attachment);
      signal.throwIfAborted();
      return retrieve({
        binding,
        message,
        attachment,
        http: new MediaHttp(deps, signal),
        credential: () =>
          deps.resolve(secretReference, {
            kind: "exact",
            expectedReference: secretReference,
          }),
      });
    }
    try {
      return await Promise.race([
        download(),
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Unavailable()), {
            once: true,
          }),
        ),
      ]);
    } catch (error) {
      // Resolver, validation and network exceptions can contain tokens, URLs or personal data.
      throw failure(error instanceof Unavailable);
    } finally {
      clearTimeout(timer);
    }
  };
}

class MediaHttp {
  constructor(
    private readonly deps: MediaDependencies,
    private readonly signal: AbortSignal,
  ) {}

  async metadata(
    url: URL,
    body: URLSearchParams,
    bearer?: string,
  ): Promise<unknown> {
    const bytes = await this.read(
      url,
      "application/json",
      256_000,
      bearer,
      body,
    );
    return JSON.parse(UTF8_FATAL_DECODER.decode(bytes));
  }

  async file(
    url: URL,
    mimeType: string,
    size: number,
    attachment: CanonicalMediaAttachment,
    bearer?: string,
  ) {
    const { limit } = mediaLimit(mimeType, attachment);
    requireMedia(
      Number.isSafeInteger(size) &&
        size > 0 &&
        size <= limit &&
        (attachment.sizeBytes === undefined || size === attachment.sizeBytes),
    );
    const filename = safeMediaFilename(attachment.fileName ?? "attachment");
    requireMedia(filename !== "." && !/[:\p{Cs}\p{Zl}\p{Zp}]/u.test(filename));
    const bytes = await this.read(url, mimeType, size, bearer);
    requireMedia(bytes.byteLength === size);
    return { bytes, mimeType, filename };
  }

  private async read(
    url: URL,
    mime: string,
    maximum: number,
    bearer?: string,
    body?: URLSearchParams,
  ) {
    const { resolveDns, fetchImpl = fetch } = this.deps;
    const signal = this.signal;
    signal.throwIfAborted();
    const addresses = await resolveAndValidate(
      url.hostname,
      resolveDns ?? ((host) => lookup(host, { all: true })),
    );
    signal.throwIfAborted();
    // Pin the validated answers for this request, including dual-stack lookups.
    const dispatcher = createOutboundHttpPool("inbound-media", {
      connect: {
        lookup: (_host, options, callback) => {
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0].address, addresses[0].family);
        },
      },
    });
    let response: Response | undefined;
    try {
      const init: PooledRequestInit = {
        dispatcher,
        signal,
        method: body ? "POST" : "GET",
        body,
        redirect: "error",
        credentials: "omit",
        headers: {
          accept: mime,
          "accept-encoding": "identity",
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
      };
      response = await fetchImpl(url, init).catch(() => {
        throw new Unavailable();
      });
      const { status, headers } = response;
      if (status === 408 || status === 429 || status >= 500)
        throw new Unavailable();
      const type = normalizeMediaMime(headers.get("content-type") ?? "");
      const length = headers.get("content-length");
      requireMedia(
        status === 200 &&
          !response.redirected &&
          !headers.has("content-range") &&
          (!headers.has("content-encoding") ||
            headers.get("content-encoding") === "identity") &&
          (type === mime || (!body && type === "application/octet-stream")) &&
          (length === null ||
            (/^[1-9]\d*$/u.test(length) &&
              Number(length) <= maximum &&
              (body || Number(length) === maximum))),
      );
      const bytes = await readBoundedBytes(response, maximum, failure);
      requireMedia(
        bytes.byteLength &&
          (length === null || String(bytes.byteLength) === length),
      );
      return bytes;
    } finally {
      if (response) cancelResponseBody(response);
      await dispatcher.destroy();
    }
  }
}
