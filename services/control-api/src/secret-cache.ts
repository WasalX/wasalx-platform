export interface SecretCacheKey {
  readonly ownerKind: string;
  readonly tenantId?: string;
  readonly reference: string;
  readonly scopeId?: string;
}

export interface SecretCacheOptions {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly refreshCooldownMs?: number;
  readonly now?: () => number;
}

export interface SecretCacheLookupResult<T> {
  readonly value: T;
  readonly fromCache: boolean;
}

export interface SecretCacheRefreshResult<T> {
  readonly refreshed: boolean;
  readonly value?: T;
}

export const DEFAULT_SECRET_CACHE_MAX_ENTRIES = 1_000;
export const DEFAULT_SECRET_CACHE_TTL_MS = 30_000;
export const DEFAULT_SECRET_CACHE_REFRESH_COOLDOWN_MS = 5_000;

interface CacheEntry<T> {
  readonly value: T;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly version: number;
}

export function buildSecretCacheKey(key: SecretCacheKey): string {
  return JSON.stringify([
    key.ownerKind,
    key.tenantId ?? "",
    key.scopeId ?? "",
    key.reference,
  ]);
}

export class SecretCache<T> {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly refreshCooldownMs: number;
  private readonly now: () => number;
  private readonly maxCooldownEntries: number;
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly inFlightRefresh = new Map<string, Promise<T>>();
  private readonly lastRefreshAt = new Map<string, number>();
  private sequence = 0;

  constructor(options: SecretCacheOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_SECRET_CACHE_MAX_ENTRIES;
    const ttlMs = options.ttlMs ?? DEFAULT_SECRET_CACHE_TTL_MS;
    const refreshCooldownMs =
      options.refreshCooldownMs ?? DEFAULT_SECRET_CACHE_REFRESH_COOLDOWN_MS;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(
        "SecretCache maxEntries must be a positive safe integer",
      );
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError(
        "SecretCache ttlMs must be a positive finite number",
      );
    }
    if (!Number.isFinite(refreshCooldownMs) || refreshCooldownMs < 0) {
      throw new RangeError(
        "SecretCache refreshCooldownMs must be a non-negative finite number",
      );
    }
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.refreshCooldownMs = refreshCooldownMs;
    this.now = options.now ?? (() => Date.now());
    this.maxCooldownEntries = Math.max(maxEntries * 2, 2_000);
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
    this.inFlightRefresh.clear();
    this.lastRefreshAt.clear();
  }

  async getOrLoad(key: SecretCacheKey, loader: () => Promise<T>): Promise<T> {
    return (await this.getOrLoadEntry(key, loader)).value;
  }

  async getOrLoadEntry(
    key: SecretCacheKey,
    loader: () => Promise<T>,
  ): Promise<SecretCacheLookupResult<T>> {
    const cacheKey = buildSecretCacheKey(key);
    const currentTime = this.now();
    const cached = this.readFresh(cacheKey, currentTime);
    if (cached.hit) {
      return { value: cached.value, fromCache: true };
    }
    const existing =
      this.inFlight.get(cacheKey) ?? this.inFlightRefresh.get(cacheKey);
    if (existing) {
      return { value: cloneSecretValue(await existing), fromCache: false };
    }
    const version = ++this.sequence;
    const loadPromise = (async () => {
      const loaded = await loader();
      this.store(cacheKey, loaded, currentTime, version);
      return loaded;
    })();
    this.inFlight.set(cacheKey, loadPromise);
    try {
      return { value: cloneSecretValue(await loadPromise), fromCache: false };
    } finally {
      if (this.inFlight.get(cacheKey) === loadPromise) {
        this.inFlight.delete(cacheKey);
      }
    }
  }

  async refresh(
    key: SecretCacheKey,
    loader: () => Promise<T>,
  ): Promise<SecretCacheRefreshResult<T>> {
    const cacheKey = buildSecretCacheKey(key);
    const existingRefresh = this.inFlightRefresh.get(cacheKey);
    if (existingRefresh) {
      return {
        refreshed: true,
        value: cloneSecretValue(await existingRefresh),
      };
    }
    const currentTime = this.now();
    const lastRefresh = this.lastRefreshAt.get(cacheKey);
    if (
      lastRefresh !== undefined &&
      currentTime >= lastRefresh &&
      currentTime - lastRefresh < this.refreshCooldownMs
    ) {
      return { refreshed: false };
    }
    this.recordRefreshTimestamp(cacheKey, currentTime);
    const version = ++this.sequence;
    const refreshPromise = (async () => {
      const loaded = await loader();
      this.store(cacheKey, loaded, currentTime, version);
      return loaded;
    })();
    this.inFlightRefresh.set(cacheKey, refreshPromise);
    try {
      return { refreshed: true, value: cloneSecretValue(await refreshPromise) };
    } finally {
      if (this.inFlightRefresh.get(cacheKey) === refreshPromise) {
        this.inFlightRefresh.delete(cacheKey);
      }
    }
  }

  private readFresh(
    cacheKey: string,
    currentTime: number,
  ): { hit: true; value: T } | { hit: false } {
    const entry = this.entries.get(cacheKey);
    if (!entry) return { hit: false };
    // Never serve expired entries, and fail closed if the clock steps backward.
    if (currentTime >= entry.expiresAt || currentTime < entry.createdAt) {
      this.entries.delete(cacheKey);
      return { hit: false };
    }
    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, entry);
    return { hit: true, value: cloneSecretValue(entry.value) };
  }

  private store(
    cacheKey: string,
    value: T,
    startedAt: number,
    version: number,
  ): void {
    const expiresAt = startedAt + this.ttlMs;
    const completedAt = this.now();
    if (completedAt >= expiresAt || completedAt < startedAt) {
      return;
    }
    const existing = this.entries.get(cacheKey);
    if (existing && existing.version > version) {
      return;
    }
    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, {
      value: cloneSecretValue(value),
      createdAt: startedAt,
      expiresAt,
      version,
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private recordRefreshTimestamp(cacheKey: string, currentTime: number): void {
    this.lastRefreshAt.delete(cacheKey);
    this.lastRefreshAt.set(cacheKey, currentTime);
    if (this.lastRefreshAt.size <= this.maxCooldownEntries) return;
    for (const [key, timestamp] of this.lastRefreshAt) {
      if (
        currentTime < timestamp ||
        currentTime - timestamp >= this.refreshCooldownMs
      ) {
        this.lastRefreshAt.delete(key);
      }
    }
    while (this.lastRefreshAt.size > this.maxCooldownEntries) {
      const oldest = this.lastRefreshAt.keys().next().value;
      if (oldest === undefined) break;
      this.lastRefreshAt.delete(oldest);
    }
  }
}

function cloneSecretValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as unknown as T;
  if (value instanceof Uint8Array)
    return Uint8Array.from(value) as unknown as T;
  return structuredClone(value);
}
