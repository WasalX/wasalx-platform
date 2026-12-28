import {
  dashboardCovers,
  type DashboardScope,
} from "../lib/dashboard-scope.ts";
import type { ProductFeature } from "../packages/core/src/product-features.ts";
import type { DashboardData } from "./dashboard-data";

export type PrefetchLoader = () => Promise<unknown>;

export type WorkspaceFeaturesMap = Partial<Record<ProductFeature, boolean>>;

export const DASHBOARD_CACHE_TTL_MS = 25_000;
export const WORKSPACE_FEATURES_TTL_MS = 60_000;

const DASHBOARD_SCOPES_BY_RANK: readonly DashboardScope[] = [
  "full",
  "lists",
  "home",
  "shell",
];

const SETUP_TABS = new Set([
  "hours",
  "targets",
  "replies",
  "tags",
  "rating",
  "developer",
]);

/**
 * Resolves the lazy chunk keys needed to render a tenant view (and optional tab).
 * Views that share a module (e.g. automation/plugins, team/support) resolve to the
 * same key so prefetching deduplicates cleanly.
 */
export function chunkKeysForTenantView(
  viewId: string,
  tab?: string | null,
): readonly string[] {
  switch (viewId) {
    case "overview":
      return [];
    case "plugins":
      return ["automation"];
    case "support":
      return ["team"];
    case "team":
      return tab === "teams" ? ["team", "supportTeams"] : ["team"];
    case "settings":
      if (tab && SETUP_TABS.has(tab)) return [tab];
      if (tab === "mailboxes") return ["settings", "mailboxes"];
      return ["settings"];
    case "inbox":
    case "deliveries":
    case "cases":
    case "reports":
    case "connections":
    case "groups":
    case "library":
    case "automation":
    case "rules":
    case "routing":
    case "billing":
    case "audit":
    case "releases":
      return [viewId];
    default:
      return [];
  }
}

const DEFAULT_CHUNK_LOADERS: Readonly<Record<string, PrefetchLoader>> = {
  inbox: () => import("./InboxWorkspace"),
  deliveries: () => import("./Deliveries"),
  cases: () => import("./CaseLifecycle"),
  reports: () => import("./Reports"),
  connections: () => import("./Connections"),
  groups: () => import("./Groups"),
  library: () => import("./AutomationLibrary"),
  automation: () => import("./BotAutomation"),
  rules: () => import("./Rules"),
  routing: () => import("./ClientRouting"),
  team: () => import("./TeamAccess"),
  supportTeams: () => import("./SupportTeams"),
  billing: () => import("./Billing"),
  audit: () => import("./Audit"),
  releases: () => import("./Releases"),
  settings: () => import("./TenantSettings"),
  mailboxes: () => import("./MailboxAdministration"),
  hours: () => import("./settings/WorkingHours"),
  targets: () => import("./settings/ReplyTargets"),
  replies: () => import("./settings/SavedReplies"),
  tags: () => import("./settings/TagsAndFields"),
  rating: () => import("./settings/CustomerRating"),
  developer: () => import("./settings/developer/Developer"),
  quickJump: () => import("./QuickJumpDialog"),
  account: () => import("./AccountPanel"),
};

export function createChunkPrefetcher(
  loaders: Readonly<Record<string, PrefetchLoader>>,
) {
  const prefetched = new Set<string>();

  const prefetchKey = (key: string): boolean => {
    if (prefetched.has(key)) return false;
    const loader = loaders[key];
    if (!loader) return false;
    prefetched.add(key);
    try {
      void Promise.resolve(loader()).catch(() => {
        // Allow a subsequent hover/focus to retry after a transient chunk error.
        prefetched.delete(key);
      });
    } catch {
      prefetched.delete(key);
    }
    return true;
  };

  return {
    prefetchKey,
    prefetchView(viewId: string, tab?: string | null): number {
      let started = 0;
      for (const key of chunkKeysForTenantView(viewId, tab)) {
        if (prefetchKey(key)) started += 1;
      }
      return started;
    },
    has(key: string): boolean {
      return prefetched.has(key);
    },
    reset(): void {
      prefetched.clear();
    },
  };
}

const defaultChunkPrefetcher = createChunkPrefetcher(DEFAULT_CHUNK_LOADERS);

export function prefetchTenantView(viewId: string, tab?: string | null): void {
  defaultChunkPrefetcher.prefetchView(viewId, tab);
}

export function prefetchQuickJump(): void {
  defaultChunkPrefetcher.prefetchKey("quickJump");
}

export function prefetchAccountPanel(): void {
  defaultChunkPrefetcher.prefetchKey("account");
}

export function resetPrefetchedViews(): void {
  defaultChunkPrefetcher.reset();
}

type CacheEntry<T> = {
  scope: string;
  key: string;
  value: T;
  storedAt: number;
};

type InFlightEntry<T> = {
  scope: string;
  generation: number;
  controller: AbortController;
  promise: Promise<T | null>;
};

export type SwrReadResult<T> = {
  value: T;
  fresh: boolean;
  storedAt: number;
};

function cacheKey(scope: string, key: string): string {
  return `${scope}\0${key}`;
}

/**
 * Lightweight per-tenant-scope SWR cache with TTL, in-flight deduplication,
 * generation fencing, and strict tenant/session invalidation.
 */
export function createScopedSwrCache<T>({
  ttlMs,
  maxEntries = 32,
}: {
  ttlMs: number;
  maxEntries?: number;
}) {
  const entries = new Map<string, CacheEntry<T>>();
  const inFlight = new Map<string, InFlightEntry<T>>();
  let generation = 0;

  const read = (
    scope: string,
    key: string,
    now = Date.now(),
  ): SwrReadResult<T> | null => {
    if (!scope) return null;
    const entry = entries.get(cacheKey(scope, key));
    if (!entry) return null;
    const ageMs = now - entry.storedAt;
    return {
      value: entry.value,
      fresh: ageMs >= 0 && ageMs < ttlMs,
      storedAt: entry.storedAt,
    };
  };

  const write = (
    scope: string,
    key: string,
    value: T,
    now = Date.now(),
  ): void => {
    if (!scope) return;
    const composite = cacheKey(scope, key);
    if (entries.has(composite)) entries.delete(composite);
    entries.set(composite, { scope, key, value, storedAt: now });
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  };

  const fetch = (
    scope: string,
    key: string,
    fetcher: (signal: AbortSignal) => Promise<T | null>,
    now?: number,
  ): Promise<T | null> => {
    if (!scope) return Promise.resolve(null);
    const composite = cacheKey(scope, key);
    const existing = inFlight.get(composite);
    if (existing && existing.generation === generation) {
      return existing.promise;
    }
    const capturedGeneration = generation;
    const controller = new AbortController();
    let rawPromise: Promise<T | null>;
    try {
      rawPromise = Promise.resolve(fetcher(controller.signal));
    } catch {
      return Promise.resolve(null);
    }
    const promise = rawPromise
      .then((value) => {
        if (
          value !== null &&
          !controller.signal.aborted &&
          capturedGeneration === generation
        ) {
          write(scope, key, value, now ?? Date.now());
          return value;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        const current = inFlight.get(composite);
        if (current?.promise === promise) {
          inFlight.delete(composite);
        }
      });
    inFlight.set(composite, {
      scope,
      generation: capturedGeneration,
      controller,
      promise,
    });
    return promise;
  };

  const invalidate = (scope?: string): void => {
    generation += 1;
    if (scope === undefined) {
      for (const pending of inFlight.values()) pending.controller.abort();
      inFlight.clear();
      entries.clear();
      return;
    }
    for (const [composite, entry] of entries) {
      if (entry.scope === scope) entries.delete(composite);
    }
    for (const [composite, pending] of inFlight) {
      if (pending.scope === scope) {
        pending.controller.abort();
        inFlight.delete(composite);
      }
    }
  };

  const getPending = (scope: string, key: string): Promise<T | null> | null => {
    if (!scope) return null;
    const existing = inFlight.get(cacheKey(scope, key));
    if (!existing || existing.generation !== generation) return null;
    return existing.promise;
  };

  const size = (): number => entries.size;

  return { read, write, fetch, getPending, invalidate, size };
}

export type DashboardScopeReadResult = {
  data: DashboardData;
  scope: DashboardScope;
  fresh: boolean;
  storedAt: number;
};

export function createDashboardScopeCache(ttlMs = DASHBOARD_CACHE_TTL_MS) {
  const store = createScopedSwrCache<DashboardData>({ ttlMs, maxEntries: 16 });

  const read = (
    tenantScope: string,
    neededScope: DashboardScope,
    now = Date.now(),
  ): DashboardScopeReadResult | null => {
    let best: DashboardScopeReadResult | null = null;
    for (const candidate of DASHBOARD_SCOPES_BY_RANK) {
      if (!dashboardCovers(candidate, neededScope)) continue;
      const hit = store.read(tenantScope, candidate, now);
      if (!hit) continue;
      if (
        !best ||
        (hit.fresh && !best.fresh) ||
        (hit.fresh === best.fresh && hit.storedAt > best.storedAt)
      ) {
        best = {
          data: hit.value,
          scope: candidate,
          fresh: hit.fresh,
          storedAt: hit.storedAt,
        };
      }
    }
    return best;
  };

  const write = (
    tenantScope: string,
    data: DashboardData,
    identity?: { tenantId: string; role: string },
    now = Date.now(),
  ): boolean => {
    if (identity) {
      if (
        String(data.tenant?.id ?? "") !== identity.tenantId ||
        String(data.tenant?.role ?? "") !== identity.role
      ) {
        return false;
      }
    }
    store.write(tenantScope, data.scope ?? "full", data, now);
    return true;
  };

  const prefetch = (
    tenantScope: string,
    neededScope: DashboardScope,
    fetcher: (signal: AbortSignal) => Promise<DashboardData | null>,
    identity?: { tenantId: string; role: string },
    now = Date.now(),
  ): Promise<DashboardData | null> => {
    const existing = read(tenantScope, neededScope, now);
    if (existing?.fresh) return Promise.resolve(existing.data);
    return store.fetch(
      tenantScope,
      neededScope,
      async (signal) => {
        const data = await fetcher(signal);
        if (!data) return null;
        if (identity) {
          if (
            String(data.tenant?.id ?? "") !== identity.tenantId ||
            String(data.tenant?.role ?? "") !== identity.role
          ) {
            return null;
          }
        }
        return data;
      },
      now,
    );
  };

  const pending = (
    tenantScope: string,
    neededScope: DashboardScope,
  ): Promise<DashboardData | null> | null => {
    for (const candidate of DASHBOARD_SCOPES_BY_RANK) {
      if (!dashboardCovers(candidate, neededScope)) continue;
      const inFlight = store.getPending(tenantScope, candidate);
      if (inFlight) return inFlight;
    }
    return null;
  };

  return {
    read,
    write,
    prefetch,
    pending,
    invalidate: store.invalidate,
    size: store.size,
  };
}

export function createWorkspaceFeaturesCache(
  ttlMs = WORKSPACE_FEATURES_TTL_MS,
) {
  const store = createScopedSwrCache<WorkspaceFeaturesMap>({
    ttlMs,
    maxEntries: 8,
  });

  return {
    read(tenantScope: string, now = Date.now()) {
      const hit = store.read(tenantScope, "features", now);
      return hit
        ? { features: hit.value, fresh: hit.fresh, storedAt: hit.storedAt }
        : null;
    },
    write(
      tenantScope: string,
      features: WorkspaceFeaturesMap,
      now = Date.now(),
    ) {
      store.write(tenantScope, "features", features, now);
    },
    fetch(
      tenantScope: string,
      fetcher: (signal: AbortSignal) => Promise<WorkspaceFeaturesMap | null>,
      now = Date.now(),
    ) {
      return store.fetch(tenantScope, "features", fetcher, now);
    },
    invalidate: store.invalidate,
    size: store.size,
  };
}

export const dashboardScopeCache = createDashboardScopeCache();
export const workspaceFeaturesCache = createWorkspaceFeaturesCache();

/** Clears tenant-scoped dashboard and feature caches on session rotation, expiry, switch or sign-out. */
export function invalidateShellCaches(tenantScope?: string): void {
  dashboardScopeCache.invalidate(tenantScope);
  workspaceFeaturesCache.invalidate(tenantScope);
}

/**
 * Runs dashboard and open-review refreshes concurrently once workspace access
 * has been verified. Fails closed when verification returns false.
 */
export async function runParallelShellRefresh({
  verifyAccess,
  loadDashboard,
  loadOpenReviews,
}: {
  verifyAccess: () => Promise<boolean>;
  loadDashboard: () => Promise<boolean>;
  loadOpenReviews: () => Promise<void>;
}): Promise<{ verified: boolean; dashboardOk: boolean }> {
  const verified = await verifyAccess();
  if (!verified) return { verified: false, dashboardOk: false };
  const [dashboardOk] = await Promise.all([loadDashboard(), loadOpenReviews()]);
  return { verified: true, dashboardOk };
}
