import { Agent, type Dispatcher } from "undici";

export const DEFAULT_OUTBOUND_HTTP_POOL_OPTIONS = {
  connections: 16,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
  headersTimeout: 30_000,
  bodyTimeout: 60_000,
  pipelining: 1,
} as const;

export type OutboundHttpPoolOptions = Agent.Options;

export type PooledRequestInit = RequestInit & {
  dispatcher?: Dispatcher;
};

export const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

const GLOBAL_DISPATCHER_SYMBOL = Symbol.for("undici.globalDispatcher.1");
const SHARED_POOLS_SYMBOL = Symbol.for("wasalx.outboundHttpPools.v1");

function getSharedPoolRegistry(): Map<string, Agent> {
  const host = globalThis as Record<symbol, unknown>;
  let registry = host[SHARED_POOLS_SYMBOL] as Map<string, Agent> | undefined;
  if (!registry) {
    registry = new Map<string, Agent>();
    host[SHARED_POOLS_SYMBOL] = registry;
  }
  return registry;
}

export function createOutboundHttpPool(
  name: string,
  options: OutboundHttpPoolOptions = {},
): Agent {
  if (!name || !name.trim()) {
    throw new RangeError("Outbound HTTP pool name must be a non-empty string");
  }
  return new Agent({
    ...DEFAULT_OUTBOUND_HTTP_POOL_OPTIONS,
    ...options,
  });
}

export function getSharedOutboundHttpPool(
  name: string,
  options?: OutboundHttpPoolOptions,
): Agent {
  const sharedPools = getSharedPoolRegistry();
  const existing = sharedPools.get(name);
  if (existing && !existing.closed && !existing.destroyed) {
    return existing;
  }
  const pool = createOutboundHttpPool(name, options);
  sharedPools.set(name, pool);
  return pool;
}

export async function closeAllOutboundHttpPools(): Promise<void> {
  const sharedPools = getSharedPoolRegistry();
  const pools = [...sharedPools.values()];
  sharedPools.clear();
  await Promise.all(pools.map((pool) => pool.close().catch(() => undefined)));
}

function hasInstalledCustomGlobalDispatcher(): boolean {
  const current = (globalThis as Record<symbol, unknown>)[
    GLOBAL_DISPATCHER_SYMBOL
  ];
  if (!current || typeof current !== "object") return false;
  // Tests overriding TLS/DNS via `undici.setGlobalDispatcher(new Agent({ connect: ... }))`
  // install a global dispatcher with custom `connect` or `tls` options.
  for (const symbol of Object.getOwnPropertySymbols(current)) {
    if (symbol.description === "options") {
      const options = (current as Record<symbol, unknown>)[symbol];
      if (options && typeof options === "object") {
        const { connect, tls } = options as {
          connect?: unknown;
          tls?: unknown;
        };
        if (connect !== undefined || tls !== undefined) return true;
      }
    }
  }
  return false;
}

export function fetchWithPool(
  url: string | URL | Request,
  init: PooledRequestInit | undefined,
  dispatcher: Dispatcher,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  if (init?.dispatcher !== undefined) {
    return fetchImpl(url, init);
  }
  if (fetchImpl === globalThis.fetch && hasInstalledCustomGlobalDispatcher()) {
    return fetchImpl(url, init);
  }
  return fetchImpl(url, {
    ...init,
    dispatcher,
  } as RequestInit);
}

/** Single-use requests must not be replayed by native fetch on HTTP 421,
 * even for a bodyless POST. Keep the guard local to this call, not the pool. */
export function fetchOnceWithPool(
  url: string | URL | Request,
  init: RequestInit,
  dispatcher: Dispatcher,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  let dispatched = false;
  const once = dispatcher.compose((dispatch) => (options, handler) => {
    if (dispatched) throw new Error("HTTP replay refused");
    dispatched = true;
    return dispatch({ ...options, idempotent: false }, handler);
  });
  const request: PooledRequestInit = {
    ...init,
    redirect: "error",
    dispatcher: once,
  };
  return fetchImpl(url, request);
}

export function cancelResponseBody(response: Pick<Response, "body">): void {
  try {
    const body = response.body;
    if (body && !body.locked) {
      void body.cancel().catch(() => undefined);
    }
  } catch {
    // Ignore already-disturbed or locked stream errors during cleanup.
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("Concurrency must be a positive integer");
  }
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(concurrency, items.length);
  let nextIndex = 0;
  let failed = false;

  return new Promise<R[]>((resolve, reject) => {
    let completedWorkers = 0;
    const runWorker = async () => {
      while (!failed) {
        const index = nextIndex++;
        if (index >= items.length) break;
        try {
          results[index] = await fn(items[index]!, index);
        } catch (error) {
          if (!failed) {
            failed = true;
            reject(error);
          }
          return;
        }
      }
      completedWorkers += 1;
      if (!failed && completedWorkers === workerCount) {
        resolve(results);
      }
    };
    for (let i = 0; i < workerCount; i += 1) {
      void runWorker();
    }
  });
}

export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  onExceed: () => Error,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    cancelResponseBody(response);
    signal.throwIfAborted();
  }
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null && lengthHeader !== "") {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      cancelResponseBody(response);
      throw onExceed();
    }
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  // Only the reader can cancel a locked body, including a stalled read.
  const abort = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw onExceed();
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array();
  if (chunks.length === 1) return chunks[0]!;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
