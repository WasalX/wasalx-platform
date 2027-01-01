import type { Agent } from "undici";
import {
  OutboundRequestError,
  defaultResolveDns,
  pinnedDispatcher,
  resolveAndValidate,
  validateUrl,
  type ResolveDns,
} from "../../../core/src/custom-http-transport.js";
export {
  isBlockedAddress,
  OutboundRequestError,
  pingCustomProvider,
  resolveAndValidate,
  type ResolveDns,
  type ProviderPingResult,
} from "../../../core/src/custom-http-transport.js";
import type { CustomProviderDefinition } from "../../../core/src/custom-http.js";
import { MappingError, prepareOutbound } from "../../../core/src/custom-http-mapping.js";

const formMediaType = "application/x-www-form-urlencoded";

export type OutboundState = "SENT" | "FAILED" | "OUTCOME_UNKNOWN";
export type OutboundResult = {
  state: OutboundState;
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  attempts: number;
};

async function readBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new OutboundRequestError(
          "RESPONSE_TOO_LARGE",
          "response exceeded size limit",
        );
      }
      chunks.push(value);
      if (signal.aborted)
        throw new OutboundRequestError("TIMEOUT", "request timed out");
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
async function fetchOAuthToken(
  auth: CustomProviderDefinition["auth"],
  secretResolver: (reference: string) => Promise<string> | string,
  fetchImpl: typeof fetch,
  resolve: ResolveDns,
): Promise<string> {
  if (!auth.tokenUrl || !auth.clientId || !auth.clientSecret)
    throw new OutboundRequestError(
      "AUTH_FAILED",
      "OAuth configuration is incomplete",
    );
  const tokenUrl = validateUrl(auth.tokenUrl);
  const addresses = await resolveAndValidate(tokenUrl.hostname, resolve);
  const pinned = addresses[0];
  if (!pinned)
    throw new OutboundRequestError(
      "DNS_FAILED",
      "token endpoint has no usable address",
    );
  const dispatcher = pinnedDispatcher(pinned);
  const body = new URLSearchParams({ grant_type: "client_credentials" });
  if (auth.scopes?.length) body.set("scope", auth.scopes.join(" "));
  const signal = AbortSignal.timeout(10_000);
  let token: unknown;
  try {
    const response = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${await secretResolver(auth.clientId)}:${await secretResolver(auth.clientSecret)}`).toString("base64")}`,
        "content-type": formMediaType,
      },
      body,
      redirect: "error",
      signal,
      dispatcher,
    } as RequestInit & { dispatcher: Agent });
    const bytes = await readBounded(response, 65_536, signal);
    if (response.ok)
      token = JSON.parse(new TextDecoder().decode(bytes))?.access_token;
  } catch {
    // A failed token exchange cannot leave a message in flight.
    throw new OutboundRequestError("AUTH_FAILED", "OAuth token request failed");
  } finally {
    await dispatcher.close();
  }
  if (typeof token !== "string" || !token || /[^!-~]/u.test(token))
    throw new OutboundRequestError("AUTH_FAILED", "OAuth token request failed");
  return token;
}
function retryDelay(response: Response, timeoutMs: number): number {
  // Only an explicit rate-limit rejection with a bounded delay permits replay.
  if (response.status !== 429) return 0;
  const seconds = response.headers.get("retry-after") ?? "";
  if (!/^[0-9]+$/u.test(seconds)) return 0;
  const delayMs = Number(seconds) * 1000;
  return delayMs <= timeoutMs ? delayMs : 0;
}

function parseResponse(bytes: Uint8Array, response: Response): unknown {
  const text = new TextDecoder().decode(bytes);
  if (!text) return undefined;
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

function isContentType(name?: string): boolean {
  return name?.toLowerCase() === "content-type";
}

function requestEncoding({
  outbound,
  auth,
}: CustomProviderDefinition): "form" | "json" {
  // Neither mapped data nor headers added later by the transport may select the encoder.
  const names = Object.keys(outbound.headers).filter(isContentType);
  if (
    names.length > 1 ||
    isContentType(outbound.idempotencyHeader) ||
    (auth.scheme === "API_KEY_HEADER" && isContentType(auth.header)) ||
    (auth.scheme === "HMAC" &&
      (isContentType(auth.signatureHeader) ||
        isContentType(auth.timestampHeader)))
  )
    throw new MappingError("INVALID_VALUE", "outbound", "");
  if (!names.length) return "json";
  const type = outbound.headers[names[0]].trim().toLowerCase();
  const [mediaType, ...parameters] = type.split(";");
  const essence = mediaType.trim();
  if (
    !/^[^\s/]+\/[^\s/]+$/u.test(essence) ||
    /[{},]/u.test(type) ||
    essence === "multipart/form-data"
  )
    throw new MappingError("INVALID_VALUE", "outbound", "");
  if (essence !== formMediaType) return "json";
  if (
    parameters.length > 1 ||
    (parameters.length &&
      !/^charset\s*=\s*(?:utf-8|"utf-8")$/u.test(parameters[0].trim()))
  )
    throw new MappingError("INVALID_VALUE", "outbound", "");
  return "form";
}

function encodeForm(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new MappingError("INVALID_VALUE", "outbound", "");
  const fields = new URLSearchParams();
  for (const [name, value] of Object.entries(body)) {
    // URLSearchParams silently replaces unpaired surrogates, even in field names.
    if (
      !name.trim() ||
      /[\p{Cc}\p{Cs}]/u.test(name) ||
      (typeof value === "string"
        ? /\p{Cs}/u.test(value)
        : typeof value !== "boolean" && !Number.isFinite(value))
    )
      throw new MappingError("INVALID_VALUE", "outbound", "");
    fields.append(name, String(value));
  }
  if (!fields.size) throw new MappingError("INVALID_VALUE", "outbound", "");
  return fields.toString();
}

export async function executeCustomOutbound(
  definition: CustomProviderDefinition,
  canonical: unknown,
  idempotencyKey: string,
  secretResolver: (reference: string) => Promise<string> | string,
  options: { resolve?: ResolveDns; fetch?: typeof fetch } = {},
): Promise<OutboundResult> {
  const encoding = requestEncoding(definition);
  const prepared = prepareOutbound(definition, canonical, idempotencyKey);
  const configuredUrl = validateUrl(definition.outbound.url);
  const url = validateUrl(prepared.url);
  if (url.origin !== configuredUrl.origin)
    throw new OutboundRequestError(
      "INVALID_URL",
      "rendered URL origin does not match configured origin",
    );
  const body =
    encoding === "form"
      ? encodeForm(prepared.body)
      : JSON.stringify(prepared.body);
  if (
    body !== undefined &&
    Buffer.byteLength(body) > definition.outbound.maxRequestBytes
  )
    throw new OutboundRequestError(
      "REQUEST_TOO_LARGE",
      "request exceeded size limit",
    );
  const resolve = options.resolve ?? defaultResolveDns;
  const addresses = await resolveAndValidate(url.hostname, resolve);
  const pinned = addresses[0];
  if (!pinned)
    throw new OutboundRequestError(
      "DNS_FAILED",
      "destination has no usable address",
    );
  const headers: Record<string, string> = {
    ...prepared.headers,
    [definition.outbound.idempotencyHeader]: idempotencyKey,
  };
  const auth = definition.auth;
  if (auth.scheme === "BEARER" && auth.token)
    headers.Authorization = `Bearer ${await secretResolver(auth.token)}`;
  if (auth.scheme === "API_KEY_HEADER" && auth.key && auth.header)
    headers[auth.header] = await secretResolver(auth.key);
  if (auth.scheme === "BASIC" && auth.username && auth.password)
    headers.Authorization = `Basic ${Buffer.from(`${await secretResolver(auth.username)}:${await secretResolver(auth.password)}`).toString("base64")}`;
  if (body !== undefined && !Object.keys(headers).some(isContentType))
    headers["content-type"] = "application/json";
  const fetchImpl = options.fetch ?? fetch;
  if (
    auth.scheme === "OAUTH2_CLIENT_CREDENTIALS" &&
    auth.tokenUrl &&
    auth.clientId &&
    auth.clientSecret
  )
    headers.Authorization = `Bearer ${await fetchOAuthToken(auth, secretResolver, fetchImpl, resolve)}`;
  const dispatcher = pinnedDispatcher(pinned);
  let attempts = 0;
  let retryDelayMs = 0;
  try {
    for (;;) {
      attempts += 1;
      if (retryDelayMs)
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        definition.outbound.timeoutMs,
      );
      let response: Response | undefined;
      try {
        response = await fetchImpl(url, {
          method: definition.outbound.method,
          headers,
          body,
          redirect: "error",
          signal: controller.signal,
          dispatcher,
        } as RequestInit & { dispatcher: Agent });
        const bytes = await readBounded(
          response,
          definition.outbound.maxResponseBytes,
          controller.signal,
        );
        const { status } = response;
        // An idempotency header alone cannot guarantee provider deduplication.
        if (!status || status === 408 || status === 425 || status >= 500)
          return { state: "OUTCOME_UNKNOWN", status, attempts };
        if (attempts <= definition.outbound.retries) {
          retryDelayMs = retryDelay(response, definition.outbound.timeoutMs);
          if (retryDelayMs) continue;
        }
        if (!response.ok) return { state: "FAILED", status, attempts };
        return {
          state: "SENT",
          status,
          headers: Object.fromEntries(response.headers.entries()),
          body: parseResponse(bytes, response),
          attempts,
        };
      } catch (error) {
        // The signing transport can fail before it calls fetch.
        if (
          !response &&
          error instanceof OutboundRequestError &&
          error.code === "AUTH_FAILED"
        )
          throw new OutboundRequestError(
            "AUTH_FAILED",
            "request authentication failed",
          );
        throw new OutboundRequestError(
          "OUTCOME_UNKNOWN",
          "request outcome is unknown after dispatch",
        );
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    await dispatcher.close();
  }
}
