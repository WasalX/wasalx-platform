import { performance } from "node:perf_hooks";

export const DEFAULT_CONCURRENCY = 5;

/**
 * A claim leases its jobs for 60 seconds, and an expired lease ends a job for good. Jobs that
 * have not started by now go back to the queue, so the ones that did start can still finish.
 */
export const START_WINDOW_MS = 20_000;

/** Tells whether a claimed batch may still start jobs. Create it before the claim. */
export function startWindow(
  signal?: AbortSignal,
  now: () => number = () => performance.now(),
) {
  const claimedAt = now();
  return () => !signal?.aborted && now() - claimedAt < START_WINDOW_MS;
}

/**
 * Runs `work` for each item, at most `concurrency` at a time, and keeps the result order.
 * A rejected item never stops the others; the first rejection is thrown once all have settled.
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let failure: { error: unknown } | undefined;
  let next = 0;
  const slot = async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = await work(items[index]!);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(items.length, concurrency) }, slot),
  );
  if (failure) throw failure.error;
  return results;
}
