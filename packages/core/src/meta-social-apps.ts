// Server only. Portal imports meta-social-setup and receives availability only.
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  MetaSocialCallbackPath,
  MetaSocialGraphVersion,
  MetaSocialId,
  MetaSocialMode,
  MetaSocialSetupAvailability,
  metaSocialModes,
} from "./meta-social-setup.js";
import type { SecretOwner } from "./secret-reference.js";

export const MetaSocialRegistration = z.object({
  appId: MetaSocialId,
  graphVersion: MetaSocialGraphVersion,
  portalOrigin: z
    .string()
    .refine(
      (origin) =>
        origin.startsWith("https://") && URL.parse(origin)?.origin === origin,
    ),
  callbackPath: MetaSocialCallbackPath,
});
export type MetaSocialRegistration = Readonly<
  z.infer<typeof MetaSocialRegistration>
>;
type AppBinding = Pick<MetaSocialRegistration, "appId" | "graphVersion"> &
  Readonly<{
    provider: MetaSocialMode["provider"];
    authMode: MetaSocialMode["authMode"];
  }>;
type Exact = Extract<SecretOwner, { kind: "exact" }>;
type Entry = {
  mode: MetaSocialMode;
  registration: MetaSocialRegistration;
  appSecret: string;
  verifyToken: string;
};

const { appId, graphVersion, portalOrigin, callbackPath } =
  MetaSocialRegistration.shape;
const count = Object.keys(metaSocialModes).length;
const modeRow = z.strictObject({
  identity: MetaSocialMode,
  enabled: z.boolean(),
  callbackPath,
});
const appRow = z.strictObject({
  appId,
  graphVersion,
  secretReference: z.string(),
  verifyTokenReference: z.string(),
  modes: z.array(modeRow).min(1).max(count),
});
const file = z.strictObject({
  schemaVersion: z.literal(1),
  portalOrigin,
  apps: z.array(appRow).max(count),
});

function invalid(location: string): never {
  throw new Error(`META_SOCIAL_APPS_FILE invalid at ${location}`);
}

function readApps(path: string): Entry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return invalid("JSON");
  }
  const parsed = file.safeParse(raw);
  if (!parsed.success)
    return invalid(parsed.error.issues[0].path.join(".") || "root");
  const seenApps = new Set<string>();
  const seenModes = new Set<string>();
  const entries: Entry[] = [];
  for (const [i, app] of parsed.data.apps.entries()) {
    const { appId, graphVersion, secretReference, verifyTokenReference } = app;
    // Exact, app-owned slots prevent aliasing another app, purpose or tenant.
    const prefix = `secret://platform/meta-social/${appId}/`;
    if (seenApps.has(appId)) invalid(`apps.${i}.appId`);
    if (secretReference !== prefix + "app-secret")
      invalid(`apps.${i}.secretReference`);
    if (verifyTokenReference !== prefix + "verify-token")
      invalid(`apps.${i}.verifyTokenReference`);
    seenApps.add(appId);
    for (const [j, row] of app.modes.entries()) {
      const { identity, enabled, callbackPath } = row;
      const key = identity.provider + "/" + identity.authMode;
      if (seenModes.has(key)) invalid(`apps.${i}.modes.${j}.identity`);
      seenModes.add(key);
      if (enabled)
        entries.push({
          mode: identity,
          registration: Object.freeze({
            appId,
            graphVersion,
            portalOrigin: parsed.data.portalOrigin,
            callbackPath,
          }),
          appSecret: secretReference,
          verifyToken: verifyTokenReference,
        });
    }
  }
  return entries;
}

export function loadMetaSocialApps(path = process.env.META_SOCIAL_APPS_FILE) {
  const entries = path ? readApps(path) : [];
  function lookup({
    provider,
    authMode,
  }: Pick<AppBinding, "provider" | "authMode">) {
    const entry = entries.find(
      ({ mode }) => mode.provider === provider && mode.authMode === authMode,
    );
    if (!entry) throw new Error("META_SOCIAL_UNAVAILABLE");
    return entry;
  }
  return Object.freeze({
    availability: MetaSocialSetupAvailability.parse(
      entries.map(({ mode }) => mode),
    ),
    trustedExactReferences() {
      return new Set(
        entries.flatMap(({ appSecret, verifyToken }) => [
          appSecret,
          verifyToken,
        ]),
      );
    },
    registration(mode: MetaSocialMode) {
      return lookup(mode).registration;
    },
    owner(binding: AppBinding, field: "appSecret" | "verifyToken"): Exact {
      const entry = lookup(binding);
      if (
        binding.appId !== entry.registration.appId ||
        binding.graphVersion !== entry.registration.graphVersion ||
        (field !== "appSecret" && field !== "verifyToken")
      )
        throw new Error("META_SOCIAL_UNAVAILABLE");
      return { kind: "exact", expectedReference: entry[field] };
    },
  });
}
export type MetaSocialApps = ReturnType<typeof loadMetaSocialApps>;
