// Server only. Installation contexts and callback parameters never supply app settings.
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { z } from "zod";
import { validateUrl } from "../../../core/src/custom-http-transport.js";
import { secretReference } from "../custom-http/schema.js";
import {
  SlackAppRegistrationSchema,
  SlackOAuthV2,
  type SlackOAuthDependencies,
} from "./oauth.js";

const appRow = SlackAppRegistrationSchema.extend({
  enabled: z.boolean().default(false),
  signingSecretReference: secretReference,
  redirectUri: SlackAppRegistrationSchema.shape.redirectUri.refine((uri) => {
    try {
      const { hostname, pathname } = validateUrl(uri);
      return (
        !isIP(hostname) &&
        !hostname.startsWith("[") &&
        !hostname.endsWith(".") &&
        !hostname.endsWith(".localhost") &&
        /^(?:\/[A-Za-z0-9_-]+)+\/?$/u.test(pathname)
      );
    } catch {
      return false;
    }
  }),
});
const file = z.strictObject({
  schemaVersion: z.literal(1),
  apps: z.array(appRow),
});

function invalid(location: string): never {
  throw new Error(`SLACK_APPS_FILE invalid at ${location}`);
}

function readApps(path: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return invalid("JSON");
  }
  const parsed = file.safeParse(raw);
  if (!parsed.success)
    return invalid(parsed.error.issues[0].path.join(".") || "root");
  return parsed.data.apps;
}

export function loadSlackApps(path = process.env.SLACK_APPS_FILE) {
  const registrations = new Map<
    string,
    z.output<typeof SlackAppRegistrationSchema>
  >();
  const signing = new Map<string, string>();
  const appIds = new Set<string>();
  const clientIds = new Set<string>();
  for (const [i, row] of (path ? readApps(path) : []).entries()) {
    const { enabled, signingSecretReference, ...registration } = row;
    const { appId, clientId, clientSecretReference } = registration;
    const prefix = `secret://platform/slack/${appId}/`;
    if (appIds.has(appId)) invalid(`apps.${i}.appId`);
    if (clientIds.has(clientId)) invalid(`apps.${i}.clientId`);
    if (clientSecretReference !== prefix + "client-secret")
      invalid(`apps.${i}.clientSecretReference`);
    if (signingSecretReference !== prefix + "signing-secret")
      invalid(`apps.${i}.signingSecretReference`);
    appIds.add(appId);
    clientIds.add(clientId);
    if (enabled) {
      registrations.set(appId, registration);
      signing.set(appId, signingSecretReference);
    }
  }

  return Object.freeze({
    // Keep the client reference inside SlackOAuthV2, including during serialization.
    oauth(appId: string, dependencies: SlackOAuthDependencies) {
      const registration = registrations.get(appId);
      if (!registration) throw new Error("SLACK_APP_UNAVAILABLE");
      return new SlackOAuthV2(registration, dependencies);
    },
    signingReferences(): ReadonlyMap<string, string> {
      return new Map(signing);
    },
  });
}
export type SlackApps = ReturnType<typeof loadSlackApps>;
