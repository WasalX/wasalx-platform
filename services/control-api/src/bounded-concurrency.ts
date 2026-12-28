/** Reads a concurrency setting: whole numbers are clamped to 1..maximum, anything else uses the default. */
export function clampConcurrency(
  raw: string | undefined,
  fallback: number,
  maximum: number,
) {
  const value = raw?.trim() ? Number(raw) : fallback;
  return Math.min(
    maximum,
    Math.max(1, Number.isInteger(value) ? value : fallback),
  );
}

/**
 * Runs `work` for each item, at most `concurrency` at a time, and resolves once all have settled.
 * A rejected item goes to `onError` and never stops the others; a stalled item only holds its own slot.
 * With `key`, items that share a key run once, so two slots never work on the same key.
 */
export async function runBounded<T>(
  items: Iterable<T>,
  concurrency: number,
  work: (item: T) => Promise<unknown>,
  options: {
    key?: (item: T) => unknown;
    onError?: (error: unknown, item: T) => void;
  } = {},
) {
  const { key, onError } = options;
  const seen = new Set<unknown>();
  const queue = [...items].filter((item) => {
    if (!key) return true;
    const value = key(item);
    return !seen.has(value) && seen.add(value);
  });
  let next = 0;
  const slot = async () => {
    while (next < queue.length) {
      const item = queue[next++]!;
      try {
        await work(item);
      } catch (error) {
        onError?.(error, item);
      }
    }
  };
  const slots = Math.min(
    queue.length,
    Math.max(1, Math.floor(concurrency) || 1),
  );
  await Promise.all(Array.from({ length: slots }, slot));
}
