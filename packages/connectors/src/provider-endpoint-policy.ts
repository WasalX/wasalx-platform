import dns from "node:dns/promises";
import {
  OutboundRequestError,
  resolveAndValidate,
  type ResolveDns,
} from "./custom-http/ssrf.js";

export type { ResolveDns };

export function canonicalProviderBaseUrl(
  value: string,
  expectedOrigin: string,
  expectedPath: string,
  label: string,
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} is invalid`);
  }
  const pathname = url.pathname.endsWith("/")
    ? url.pathname.slice(0, -1)
    : url.pathname;
  if (
    url.protocol !== "https:" ||
    url.origin !== expectedOrigin ||
    pathname !== expectedPath ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${label} is not an allowed provider endpoint`);
  }
  url.pathname = pathname;
  return url;
}

export async function assertPublicProviderEndpoint(
  url: URL,
  resolve: ResolveDns = defaultResolveDns,
): Promise<void> {
  try {
    await resolveAndValidate(url.hostname, resolve);
  } catch (error) {
    if (error instanceof OutboundRequestError) throw error;
    throw new OutboundRequestError(
      "DNS_FAILED",
      "destination DNS resolution failed",
    );
  }
}

async function defaultResolveDns(
  hostname: string,
): Promise<Array<{ address: string; family: number }>> {
  return (await dns.lookup(hostname, { all: true })).map(
    ({ address, family }) => ({ address, family }),
  );
}
