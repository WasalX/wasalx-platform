import { isControlPlaneBackend, isFixtureBackend } from "./backend.ts";
import { readBoundedJson } from "./bounded-json.ts";
import {
  messagingState,
  parsePublicStatus,
  publicStatusAt,
  serviceState,
  serviceStates,
  type PublicStatus,
  type ServiceState,
} from "../packages/core/src/platform-status.ts";

export const SERVICE_NAMES = ["workspace", "signIn", "messaging"] as const;
/** The status projection contains database-bounded 2,000-character body fields. */
export const PUBLIC_STATUS_MAX_BYTES = 262_144;
export type ServiceName = (typeof SERVICE_NAMES)[number];
export type { ServiceState };
export type ServiceStatus = PublicStatus & {
  overall: ServiceState;
  services: Partial<Record<ServiceName, ServiceState>>;
  checkedAt: string;
};

type Probes = {
  controlApi: () => Promise<Response | Record<string, unknown> | null>;
  signIn: () => Promise<boolean>;
};

function parsePayload(value: unknown) {
  const overview = parsePublicStatus(value);
  const { workspace, messaging } = value as Record<string, unknown>;
  return {
    ...overview,
    workspace: serviceState(workspace),
    messaging: messagingState(messaging),
  };
}

export async function readPublicStatusPayload(response: Response) {
  if (!response.ok) throw new Error("Status request failed");
  return parsePayload(
    await readBoundedJson<unknown>(response, PUBLIC_STATUS_MAX_BYTES),
  );
}

async function probe(probes: Probes, checkedAt: string) {
  const [api, signIn] = await Promise.all([
    probes
      .controlApi()
      .then((value) =>
        value instanceof Response
          ? readPublicStatusPayload(value)
          : parsePayload(value),
      )
      .catch(() => null),
    probes.signIn().catch(() => false),
  ]);
  const services: ServiceStatus["services"] = {
    workspace: api?.workspace ?? "outage",
    signIn: signIn === true ? "operational" : "outage",
    // An installation without group messaging has no such service to report.
    ...(api?.messaging === "unused"
      ? {}
      : { messaging: api?.messaging ?? "unknown" }),
  };
  return { checkedAt, services, api };
}

function summarize(
  { checkedAt, services, api }: Awaited<ReturnType<typeof probe>>,
  now: Date,
): ServiceStatus {
  const overview = api
    ? publicStatusAt(api, now)
    : {
        components: [],
        incidents: [],
        maintenance: [],
        notices: [],
      };
  const impacts = new Set(Object.values(services));
  for (const { state } of overview.components) {
    if (state === "OUTAGE") impacts.add("outage");
    else if (state !== "OPERATIONAL") impacts.add("degraded");
  }
  // Incident states describe progress, not severity. Only explicit outages warrant that claim.
  if (
    overview.incidents.length ||
    overview.maintenance.some(
      (row) => Date.parse(row.startsAt) <= now.getTime(),
    )
  )
    impacts.add("degraded");
  const overall =
    serviceStates.find((value) => impacts.has(value)) ?? "unknown";
  return { overall, services, checkedAt, ...overview };
}

export async function checkServiceStatus(
  probes: Probes,
  now = new Date(),
): Promise<ServiceStatus> {
  return summarize(await probe(probes, now.toISOString()), now);
}

const CACHE_MS = 30_000;

/** Share in-flight probes, but re-evaluate known schedule boundaries on every read. */
export function createServiceStatusReader(probes: Probes, clock = Date.now) {
  let cached: { expires: number; result: ReturnType<typeof probe> } | undefined;
  return async (): Promise<ServiceStatus> => {
    const time = clock();
    if (!cached || cached.expires <= time)
      cached = {
        expires: time + CACHE_MS,
        result: probe(probes, new Date(time).toISOString()),
      };
    return summarize(await cached.result, new Date(clock()));
  };
}

const readLiveStatus = createServiceStatusReader({
  controlApi: async () =>
    fetch(new URL("/public/v1/status", process.env.CONTROL_API_URL), {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(4_000),
    }),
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

export async function readServiceStatus(): Promise<ServiceStatus> {
  if (isControlPlaneBackend()) return readLiveStatus();
  if (isFixtureBackend()) {
    const { fixtureStatus } = await import("./fixture-status.ts");
    if (fixtureStatus)
      return checkServiceStatus(fixtureStatus.probes, fixtureStatus.now);
  }
  // Preview data has no services to check.
  return {
    overall: "unknown",
    services: { workspace: "unknown", signIn: "unknown", messaging: "unknown" },
    checkedAt: new Date().toISOString(),
    components: [],
    incidents: [],
    maintenance: [],
    notices: [],
  };
}
