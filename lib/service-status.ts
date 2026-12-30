import { isControlPlaneBackend } from "./backend.ts";
import { readBoundedJson } from "./bounded-json.ts";
import {
  parsePublicStatus,
  type PublicStatus,
} from "../packages/core/src/platform-status.ts";

export const SERVICE_NAMES = ["workspace", "signIn", "messaging"] as const;
/** The status projection contains database-bounded 2,000-character body fields. */
export const PUBLIC_STATUS_MAX_BYTES = 262_144;
export type ServiceName = (typeof SERVICE_NAMES)[number];
export type ServiceState = "operational" | "degraded" | "outage" | "unknown";
export type ServiceStatus = {
  overall: ServiceState;
  services: Partial<Record<ServiceName, ServiceState>>;
  checkedAt: string;
  components?: PublicStatus["components"];
  incidents?: PublicStatus["incidents"];
  maintenance?: PublicStatus["maintenance"];
  notices?: PublicStatus["notices"];
};

type Probes = {
  /** The control API's public status, or null when it does not answer. */
  controlApi: () => Promise<Record<string, unknown> | null>;
  signIn: () => Promise<boolean>;
};

const states: readonly unknown[] = [
  "operational",
  "degraded",
  "outage",
  "unknown",
];
const state = (value: unknown): ServiceState =>
  states.includes(value) ? (value as ServiceState) : "unknown";

/** Every state comes from a check made now. Anything that could not be checked is reported as unknown, never as working. */
export async function checkServiceStatus(
  probes: Probes,
  now = new Date(),
): Promise<ServiceStatus> {
  const [api, signIn] = await Promise.all([
    probes.controlApi().catch(() => null),
    probes.signIn().catch(() => false),
  ]);
  const services: ServiceStatus["services"] = {
    workspace: api ? state(api.workspace) : "outage",
    signIn: signIn ? "operational" : "outage",
    // An installation without group messaging has no such service to report.
    ...(api?.messaging === "unused"
      ? {}
      : { messaging: api ? state(api.messaging) : "unknown" }),
  };
  const overall =
    (["outage", "degraded", "unknown"] as const).find((value) =>
      Object.values(services).includes(value),
    ) ?? "operational";
  return {
    overall,
    services,
    checkedAt: now.toISOString(),
    ...(api?.components instanceof Array
      ? { components: api.components as PublicStatus["components"] }
      : {}),
    ...(api?.incidents instanceof Array
      ? { incidents: api.incidents as PublicStatus["incidents"] }
      : {}),
    ...(api?.maintenance instanceof Array
      ? { maintenance: api.maintenance as PublicStatus["maintenance"] }
      : {}),
    ...(api?.notices instanceof Array
      ? { notices: api.notices as PublicStatus["notices"] }
      : {}),
  };
}

const CACHE_MS = 30_000;
let cached: { expires: number; result: Promise<ServiceStatus> } | undefined;

export async function readPublicStatusPayload(
  response: Response,
): Promise<Record<string, unknown>> {
  const value = await readBoundedJson<unknown>(response, PUBLIC_STATUS_MAX_BYTES);
  parsePublicStatus(value);
  return value as Record<string, unknown>;
}

/** Shares one set of checks between visitors for 30 seconds, so the public page cannot add load to a struggling service. */
export function readServiceStatus(): Promise<ServiceStatus> {
  const now = Date.now();
  if (!cached || cached.expires <= now)
    cached = { expires: now + CACHE_MS, result: load() };
  return cached.result;
}

async function load(): Promise<ServiceStatus> {
  if (!isControlPlaneBackend())
    // Preview data has no services to check.
    return {
      overall: "unknown",
      services: {
        workspace: "unknown",
        signIn: "unknown",
        messaging: "unknown",
      },
      checkedAt: new Date().toISOString(),
      components: [],
      incidents: [],
      maintenance: [],
      notices: [],
    };
  return checkServiceStatus({
    controlApi: async () => {
      const response = await fetch(
        new URL("/public/v1/status", process.env.CONTROL_API_URL),
        {
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(4_000),
        },
      );
      return response.ok
        ? readPublicStatusPayload(response)
        : null;
    },
    signIn: async () => {
      const [{ portalSessionStoreReady }, { oidcConfiguration }] =
        await Promise.all([
          import("./portal-session-store.ts"),
          import("./oidc.ts"),
        ]);
      const [sessions, provider] = await Promise.all([
        portalSessionStoreReady(),
        fetch(oidcConfiguration().jwksUri, {
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(4_000),
        }),
      ]);
      await provider.body?.cancel();
      return sessions && provider.ok;
    },
  });
}
