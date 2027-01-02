import dns from "node:dns/promises";
import { isIP } from "node:net";
import { Agent } from "undici";
import { isPublicAddress } from "./public-address.js";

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

export const defaultResolveDns: ResolveDns = (host) =>
  dns.lookup(host, { all: true });

export function isBlockedAddress(address: string): boolean {
  // Retain the connector's stricter exclusions, including mapped address forms.
  return (
    !isPublicAddress(address) ||
    address.startsWith("203.0.") ||
    address.includes("%") ||
    (address.includes(".") && address.includes(":")) ||
    address === "168.63.129.16"
  ); // Azure platform virtual IP
}

export async function resolveAndValidate(
  hostname: string,
  resolve: ResolveDns,
): Promise<Array<{ address: string; family: number }>> {
  const host =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  const family = isIP(host);
  let addresses;
  try {
    addresses = family ? [{ address: host, family }] : await resolve(host);
  } catch (error) {
    // A grant check can stop the resolver before it performs a lookup.
    if (error instanceof OutboundRequestError && error.code === "AUTH_FAILED")
      throw new OutboundRequestError("AUTH_FAILED", "DNS authorization failed");
    throw new OutboundRequestError(
      "DNS_FAILED",
      "destination DNS resolution failed",
    );
  }
  if (!addresses.length)
    throw new OutboundRequestError("DNS_FAILED", "destination has no address");
  if (
    addresses.some(
      ({ address, family }) =>
        isIP(address) !== family || isBlockedAddress(address),
    )
  )
    throw new OutboundRequestError(
      "PRIVATE_ADDRESS",
      "destination address is not allowed",
    );
  return addresses;
}

export function validateUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundRequestError("INVALID_URL", "URL is invalid");
  }
  const authority = raw.match(/^https:\/\/([^/?#]+)/iu)?.[1];
  if (
    !authority ||
    /[@{}\\]/u.test(authority) ||
    /[\p{Cc}]/u.test(raw) ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    raw.includes("#") ||
    url.port ||
    (!url.hostname.startsWith("[") &&
      (!url.hostname.includes(".") ||
        url.hostname.length > 254 ||
        url.hostname
          .replace(/\.$/u, "")
          .split(".")
          .some(
            (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label),
          )))
  )
    throw new OutboundRequestError(
      "INVALID_URL",
      "URL violates outbound policy",
    );
  return url;
}

export function pinnedDispatcher(
  pinned: { address: string; family: number },
  signal?: AbortSignal,
) {
  return new Agent({
    connect: {
      signal,
      // Node's family autoselection requests an array even for a single pin.
      lookup: (_host, options, callback) =>
        options.all
          ? callback(null, [pinned])
          : callback(null, pinned.address, pinned.family),
    },
  });
}

export type ProviderPingResult = {
  status: number | null;
  latencyMs: number;
  code:
    | "REACHABLE"
    | "REDIRECT_BLOCKED"
    | "INVALID_URL"
    | "PRIVATE_ADDRESS"
    | "DNS_FAILED"
    | "TIMEOUT"
    | "CONNECTION_FAILED";
};

const PING_TIMEOUT_MS = 5_000;

// Request-local resolution allows cancellation without disturbing other tenants.
async function pingAddresses(host: string, signal: AbortSignal) {
  const resolver = new dns.Resolver({ timeout: PING_TIMEOUT_MS, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const answers = await Promise.all(
      ([4, 6] as const).map(async (family) => {
        try {
          const values = await (family === 4
            ? resolver.resolve4(host)
            : resolver.resolve6(host));
          return values.map((address) => ({ address, family }));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENODATA") return [];
          throw error;
        }
      }),
    );
    return answers.flat();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

/** A draft probe never renders a template or resolves any credentials. */
export async function pingCustomProvider(
  raw: string,
  options: { resolve?: ResolveDns } = {},
): Promise<ProviderPingResult> {
  const started = performance.now();
  const controller = new AbortController();
  const { signal } = controller;
  const result = (
    code: ProviderPingResult["code"],
    status: number | null = null,
  ) => ({ code, status, latencyMs: Math.round(performance.now() - started) });
  const timeout = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  const deadline = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    }),
  );
  let dispatcher: Agent | undefined;
  try {
    const url = validateUrl(raw);
    const [pin] = await Promise.race([
      resolveAndValidate(
        url.hostname,
        options.resolve ?? ((host) => pingAddresses(host, signal)),
      ),
      deadline,
    ]);
    signal.throwIfAborted();
    dispatcher = pinnedDispatcher(pin, signal);
    const address = pin.family === 6 ? `[${pin.address}]` : pin.address;
    // Undici dials the literal IP and derives TLS identity from Host. A bare
    // Agent has no redirect handler or cookie jar, and only Host is forwarded.
    const { statusCode: status } = await Promise.race([
      dispatcher.request({
        origin: `https://${address}`,
        headers: { host: url.host },
        method: "HEAD",
        path: "/",
        idempotent: false,
        signal,
      }),
      deadline,
    ]);
    return result(
      status >= 300 && status < 400 ? "REDIRECT_BLOCKED" : "REACHABLE",
      status,
    );
  } catch (error) {
    if (signal.aborted) return result("TIMEOUT");
    if (
      error instanceof OutboundRequestError &&
      (error.code === "INVALID_URL" ||
        error.code === "PRIVATE_ADDRESS" ||
        error.code === "DNS_FAILED")
    )
      return result(error.code);
    return result("CONNECTION_FAILED");
  } finally {
    clearTimeout(timeout);
    await dispatcher?.destroy();
  }
}
