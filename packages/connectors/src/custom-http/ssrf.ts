import dns from "node:dns/promises";
import net from "node:net";
import { Agent } from "undici";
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
export class OutboundRequestError extends Error {
  constructor(
    public readonly code:
      | "INVALID_URL"
      | "DNS_FAILED"
      | "PRIVATE_ADDRESS"
      | "REQUEST_TOO_LARGE"
      | "RESPONSE_TOO_LARGE"
      | "TIMEOUT"
      | "OUTCOME_UNKNOWN"
      | "AUTH_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "OutboundRequestError";
  }
}
export type ResolveDns = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

function ipv4Blocked(value: string): boolean {
  const octets = value.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  )
    return true;
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && b >= 18 && b <= 19) ||
    (a === 203 && b === 0)
  );
}
function ipv6Blocked(value: string): boolean {
  const normalized = value.toLowerCase().split("%", 1)[0];
  const halves = normalized.split("::");
  if (halves.length > 2) return true;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if ([...left, ...right].some((part) => !/^[0-9a-f]{1,4}$/u.test(part)))
    return true;
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return true;
  const groups = [
    ...left,
    ...Array.from({ length: missing }, () => "0"),
    ...right,
  ].map((part) => Number.parseInt(part, 16));
  if (groups.length !== 8) return true;
  const first = groups[0];
  if (
    groups.every((group) => group === 0) ||
    (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1)
  )
    return true;
  if (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff00) === 0xff00
  )
    return true;
  if (
    groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff
  ) {
    return ipv4Blocked(
      `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`,
    );
  }
  return (
    groups.slice(0, 6).every((group) => group === 0) &&
    ipv4Blocked(
      `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`,
    )
  );
}
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  return family === 4
    ? ipv4Blocked(address)
    : family === 6
      ? ipv6Blocked(address)
      : true;
}

export async function resolveAndValidate(
  hostname: string,
  resolve: ResolveDns,
): Promise<Array<{ address: string; family: number }>> {
  if (net.isIP(hostname)) {
    if (isBlockedAddress(hostname))
      throw new OutboundRequestError(
        "PRIVATE_ADDRESS",
        "destination address is not allowed",
      );
    return [{ address: hostname, family: net.isIP(hostname) }];
  }
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await resolve(hostname);
  } catch {
    throw new OutboundRequestError(
      "DNS_FAILED",
      "destination DNS resolution failed",
    );
  }
  if (
    !addresses.length ||
    addresses.some(({ address }) => isBlockedAddress(address))
  )
    throw new OutboundRequestError(
      "PRIVATE_ADDRESS",
      "destination resolves to a disallowed address",
    );
  return addresses;
}
function validateUrl(raw: string): URL {
  if (
    [...raw].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f;
    })
  )
    throw new OutboundRequestError(
      "INVALID_URL",
      "URL contains control characters",
    );
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundRequestError("INVALID_URL", "URL is invalid");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    (url.port && url.port !== "443")
  )
    throw new OutboundRequestError(
      "INVALID_URL",
      "URL violates outbound policy",
    );
  return url;
}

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
  const dispatcher = new Agent({
    connect: {
      lookup: (
        _hostname: string,
        _options: unknown,
        callback: (
          error: NodeJS.ErrnoException | null,
          address: string | { address: string; family: number }[],
          family?: number,
        ) => void,
      ) => callback(null, pinned.address, pinned.family),
    },
  });
  const body = new URLSearchParams({ grant_type: "client_credentials" });
  if (auth.scopes?.length) body.set("scope", auth.scopes.join(" "));
  const signal = AbortSignal.timeout(10_000);
  let token: unknown;
  try {
    const response = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${await secretResolver(auth.clientId)}:${await secretResolver(auth.clientSecret)}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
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
  const addresses = await resolveAndValidate(
    url.hostname,
    options.resolve ??
      (async (host) =>
        (await dns.lookup(host, { all: true })).map(({ address, family }) => ({
          address,
          family,
        }))),
  );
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
  const resolve =
    options.resolve ??
    (async (host) =>
      (await dns.lookup(host, { all: true })).map(({ address, family }) => ({
        address,
        family,
      })));
  if (
    auth.scheme === "OAUTH2_CLIENT_CREDENTIALS" &&
    auth.tokenUrl &&
    auth.clientId &&
    auth.clientSecret
  )
    headers.Authorization = `Bearer ${await fetchOAuthToken(auth, secretResolver, fetchImpl, resolve)}`;
  const dispatcher = new Agent({
    connect: {
      lookup: (
        _hostname: string,
        _options: unknown,
        callback: (
          error: NodeJS.ErrnoException | null,
          address: string | { address: string; family: number }[],
          family?: number,
        ) => void,
      ) => callback(null, pinned.address, pinned.family),
    },
  });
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
