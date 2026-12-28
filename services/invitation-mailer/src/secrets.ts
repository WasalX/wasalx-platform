import { performance } from "node:perf_hooks";

export type MailerSecret = {
  apiKey?: string;
  smtpUsername?: string;
  token?: string;
  value?: string;
  privateKeyPem?: string;
  keyVersion?: string;
};

export interface MailerSecretResolver {
  resolve(reference: string): Promise<MailerSecret>;
  ready(): Promise<boolean>;
  /** Present when the resolver caches: forgets one secret so the next resolve reads it again. */
  invalidate?(reference: string): void;
  close?(): void;
}

export class MailerSecretError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, retryable: boolean) {
    super("A required mailer secret is unavailable");
    this.name = "MailerSecretError";
    this.code = code;
    this.retryable = retryable;
  }
}

const MAX_CACHED_SECRETS = 128;

/**
 * Reads secrets from the sidecar. With a cache lifetime, a value is reused for that long and
 * concurrent reads of one reference share a request. Failures and expired values are never served.
 */
export class SidecarMailerSecretResolver implements MailerSecretResolver {
  private readonly baseUrl: URL;
  private readonly bearerToken: string;
  private readonly cacheTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  /** Ordered from least to most recently used. */
  private readonly cache = new Map<
    string,
    { value: MailerSecret; expiresAt: number }
  >();
  private readonly inFlight = new Map<string, Promise<MailerSecret>>();
  private closed = false;

  constructor(
    baseUrl: URL,
    bearerToken: string,
    {
      cacheTtlMs = 0,
      maxEntries = MAX_CACHED_SECRETS,
      now = () => performance.now(),
    }: { cacheTtlMs?: number; maxEntries?: number; now?: () => number } = {},
  ) {
    this.baseUrl = baseUrl;
    this.bearerToken = bearerToken;
    this.cacheTtlMs = cacheTtlMs;
    this.maxEntries = maxEntries;
    this.now = now;
  }

  async resolve(reference: string) {
    if (!/^secret:\/\/[A-Za-z0-9][A-Za-z0-9._~:/-]{0,510}$/u.test(reference)) {
      throw new MailerSecretError("SECRET_REFERENCE_INVALID", false);
    }
    if (this.closed) {
      throw new MailerSecretError("SECRET_RESOLVER_UNAVAILABLE", true);
    }
    if (this.cacheTtlMs <= 0) return this.fetchSecret(reference);

    const cached = this.cache.get(reference);
    if (cached) {
      this.cache.delete(reference);
      if (this.now() < cached.expiresAt) {
        this.cache.set(reference, cached);
        return structuredClone(cached.value);
      }
    }
    let request = this.inFlight.get(reference);
    if (!request) {
      request = this.fetchAndCache(reference);
      this.inFlight.set(reference, request);
    }
    return structuredClone(await request);
  }

  invalidate(reference: string) {
    this.cache.delete(reference);
    // A request that is already running may carry the old value, so it loses its right to be cached.
    this.inFlight.delete(reference);
  }

  close() {
    this.closed = true;
    this.cache.clear();
    this.inFlight.clear();
  }

  private fetchAndCache(reference: string) {
    // The lifetime starts before the read, so a slow sidecar never extends it.
    const expiresAt = this.now() + this.cacheTtlMs;
    const request: Promise<MailerSecret> = this.fetchSecret(reference).then(
      (value) => {
        if (this.inFlight.get(reference) === request) {
          this.inFlight.delete(reference);
          this.cache.set(reference, { value, expiresAt });
          if (this.cache.size > this.maxEntries) {
            this.cache.delete(this.cache.keys().next().value!);
          }
        }
        return value;
      },
      (error: unknown) => {
        if (this.inFlight.get(reference) === request) {
          this.inFlight.delete(reference);
        }
        throw error;
      },
    );
    return request;
  }

  private async fetchSecret(reference: string) {
    try {
      const response = await fetch(new URL("/v1/resolve", this.baseUrl), {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.bearerToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ reference }),
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new MailerSecretError(
          response.status === 404
            ? "SECRET_NOT_FOUND"
            : "SECRET_RESOLVER_REJECTED",
          response.status === 408 ||
            response.status === 429 ||
            response.status >= 500,
        );
      }
      const value = (await response.json()) as MailerSecret;
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new MailerSecretError("SECRET_VALUE_INVALID", false);
      }
      return value;
    } catch (error) {
      if (error instanceof MailerSecretError) throw error;
      throw new MailerSecretError("SECRET_RESOLVER_UNAVAILABLE", true);
    }
  }

  async ready() {
    try {
      const response = await fetch(new URL("/health", this.baseUrl), {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(2_000),
      });
      void response.body?.cancel().catch(() => undefined);
      return response.ok;
    } catch {
      return false;
    }
  }
}
