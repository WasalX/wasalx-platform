import { z } from "zod";
import type { SlackApps } from "../../../packages/connectors/src/slack/apps.js";
import { SlackAppSecretSchema } from "../../../packages/connectors/src/slack/oauth.js";
import { SidecarSecretResolver } from "./secrets.js";

const signingRecord = z.union([
  z.strictObject({ hmacKey: SlackAppSecretSchema }),
  z.strictObject({ value: SlackAppSecretSchema }),
]);

/** Supply as slackSigning on the locked registry. Keep the general worker
 * resolver and the installation's bot credential outside this capability. */
export function slackSigning(
  apps: SlackApps,
  sidecarUrl: string,
  bearerToken: string,
) {
  const signing = apps.signingReferences();
  const secrets = new SidecarSecretResolver(
    sidecarUrl,
    bearerToken,
    undefined,
    signing.values(),
  );

  // Object.freeze alone does not prevent Map.set or a cross-app substitution.
  const references: ReadonlyMap<string, string> = Object.freeze({
    size: signing.size,
    get: signing.get.bind(signing),
    has: signing.has.bind(signing),
    keys: signing.keys.bind(signing),
    values: signing.values.bind(signing),
    entries: signing.entries.bind(signing),
    [Symbol.iterator]: signing[Symbol.iterator].bind(signing),
    forEach(
      callback: Parameters<typeof signing.forEach>[0],
      thisArg?: unknown,
    ) {
      signing.forEach((ref, appId) =>
        callback.call(thisArg, ref, appId, references),
      );
    },
  });
  return Object.freeze({
    references,
    async resolve(reference: string, signal: AbortSignal) {
      try {
        if (!(signal instanceof AbortSignal) || signal.aborted)
          throw new Error();
        const record = signingRecord.parse(
          await secrets.resolve(
            reference,
            { kind: "exact", expectedReference: reference },
            { signal, bypassCache: true },
          ),
        );
        signal.throwIfAborted();
        return "hmacKey" in record ? record.hmacKey : record.value;
      } catch {
        throw new Error("SLACK_SIGNING_CREDENTIAL");
      }
    },
  });
}
