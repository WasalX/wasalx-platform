import { z } from "zod";
import { hasCredentialQueryParameter } from "../packages/core/src/client-routing.ts";

const pingRequest = z.strictObject({ url: z.string().min(1).max(2048) });

// The control API probes the origin. Keep paths, templates and query values
// out of both hops, even when a caller bypasses the wizard.
export function pingOrigin(input: unknown): string | null {
  const parsed = pingRequest.safeParse(input);
  if (!parsed.success) return null;
  const { url } = parsed.data;
  const authority = url.match(/^https:\/\/([^/?#]+)/iu)?.[1];
  if (
    !authority ||
    /[@{}\\]/u.test(authority) ||
    /[\p{Cc}#]|secret:\/\//iu.test(url)
  )
    return null;
  try {
    const target = new URL(url);
    if (
      target.username ||
      target.password ||
      target.port ||
      hasCredentialQueryParameter(target)
    )
      return null;
    return target.origin;
  } catch {
    return null;
  }
}

export const pingResult = z
  .strictObject({
    code: z.enum([
      "REACHABLE",
      "REDIRECT_BLOCKED",
      "INVALID_URL",
      "PRIVATE_ADDRESS",
      "DNS_FAILED",
      "TIMEOUT",
      "CONNECTION_FAILED",
    ]),
    status: z.int().min(200).max(599).nullable(),
    latencyMs: z.int().nonnegative(),
  })
  .refine(({ code, status }) => {
    if (status === null)
      return code !== "REACHABLE" && code !== "REDIRECT_BLOCKED";
    return (
      code ===
      (status >= 300 && status < 400 ? "REDIRECT_BLOCKED" : "REACHABLE")
    );
  });

export type ProviderPingResult = z.infer<typeof pingResult>;
