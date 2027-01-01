import type { MetaSocialApps } from "../../../packages/core/src/meta-social-apps.js";
import type { SecretResolver } from "./secrets.js";

// Called with the independently authorized active grant after route matching.
// Its tenant token reference is never a source of application credentials.
export function metaSocialWebhookResolver(
  apps: MetaSocialApps,
  secrets: SecretResolver,
) {
  return async (
    grant: Parameters<MetaSocialApps["owner"]>[0] & {
      readonly state: "ACTIVE";
    },
    field: "appSecret" | "verifyToken",
    signal: AbortSignal,
  ): Promise<string> => {
    try {
      if (
        grant.state !== "ACTIVE" ||
        !(signal instanceof AbortSignal) ||
        signal.aborted
      )
        throw new Error();
      const owner = apps.owner(grant, field);
      const options = { bypassCache: true, signal };
      const { hmacKey, value } = await secrets.resolve(
        owner.expectedReference,
        owner,
        options,
      );
      const secret = hmacKey ?? value;
      if (
        signal.aborted ||
        (hmacKey !== undefined && value !== undefined) ||
        typeof secret !== "string" ||
        !/^[!-~]{16,4096}$/u.test(secret)
      )
        throw new Error();
      return secret;
    } catch {
      throw new Error("META_SOCIAL_CREDENTIAL");
    }
  };
}
