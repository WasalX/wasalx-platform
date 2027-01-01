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
import type { CustomProviderDefinition } from "./schema.js";
import { prepareOutbound } from "./mapping.js";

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
  try {
    const response = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${await secretResolver(auth.clientId)}:${await secretResolver(auth.clientSecret)}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      dispatcher,
    } as RequestInit & { dispatcher: Agent });
    const bytes = await readBounded(
      response,
      65_536,
      AbortSignal.timeout(10_000),
    );
    if (!response.ok)
      throw new OutboundRequestError(
        "AUTH_FAILED",
        "OAuth token request failed",
      );
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      access_token?: unknown;
    };
    if (typeof parsed.access_token !== "string" || !parsed.access_token)
      throw new OutboundRequestError(
        "AUTH_FAILED",
        "OAuth token response is invalid",
      );
    return parsed.access_token;
  } catch (error) {
    if (error instanceof OutboundRequestError) throw error;
    throw new OutboundRequestError("AUTH_FAILED", "OAuth token request failed");
  } finally {
    await dispatcher.close();
  }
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

export async function executeCustomOutbound(
  definition: CustomProviderDefinition,
  canonical: unknown,
  idempotencyKey: string,
  secretResolver: (reference: string) => Promise<string> | string,
  options: { resolve?: ResolveDns; fetch?: typeof fetch } = {},
): Promise<OutboundResult> {
  const prepared = prepareOutbound(definition, canonical, idempotencyKey);
  const configuredUrl = validateUrl(definition.outbound.url);
  const url = validateUrl(prepared.url);
  if (url.origin !== configuredUrl.origin)
    throw new OutboundRequestError(
      "INVALID_URL",
      "rendered URL origin does not match configured origin",
    );
  const resolve = options.resolve ?? defaultResolveDns;
  const addresses = await resolveAndValidate(url.hostname, resolve);
  const pinned = addresses[0];
  if (!pinned)
    throw new OutboundRequestError(
      "DNS_FAILED",
      "destination has no usable address",
    );
  const body =
    prepared.body === undefined ? undefined : JSON.stringify(prepared.body);
  if (
    body !== undefined &&
    Buffer.byteLength(body) > definition.outbound.maxRequestBytes
  )
    throw new OutboundRequestError(
      "REQUEST_TOO_LARGE",
      "request exceeded size limit",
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
  if (
    body !== undefined &&
    !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")
  )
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
  try {
    for (;;) {
      attempts += 1;
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        definition.outbound.timeoutMs,
      );
      try {
        const response = await fetchImpl(url, {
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
        const result: OutboundResult = {
          state: "SENT",
          status: response.status,
          headers: Object.fromEntries(response.headers.entries()),
          body: parseResponse(bytes, response),
          attempts,
        };
        if (response.status >= 500 && attempts <= definition.outbound.retries)
          continue;
        return result;
      } catch (error) {
        if (
          error instanceof OutboundRequestError &&
          error.code === "RESPONSE_TOO_LARGE"
        )
          throw error;
        if (error instanceof OutboundRequestError) {
          if (error.code === "TIMEOUT")
            throw new OutboundRequestError(
              "OUTCOME_UNKNOWN",
              "request outcome is unknown after timeout",
            );
          throw error;
        }
        if ((error as Error).name === "AbortError")
          throw new OutboundRequestError(
            "OUTCOME_UNKNOWN",
            "request outcome is unknown after timeout",
          );
        throw new OutboundRequestError(
          "OUTCOME_UNKNOWN",
          "request outcome is unknown after disconnect",
        );
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    await dispatcher.close();
  }
}
