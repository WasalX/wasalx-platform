/** Enough for the photos around the reading place; older ones load again. */
const LIMIT_BYTES = 32_000_000;

/**
 * Rows leave the page while they are out of sight, and their photos must not load again each time they return.
 * Keep it in the state of one open conversation, so the files go when the conversation does.
 */
export function createBlobCache(limit = LIMIT_BYTES) {
  const kept = new Map<string, Blob>();
  let size = 0;
  const drop = (key: string) => {
    size -= kept.get(key)?.size ?? 0;
    kept.delete(key);
  };
  return async (key: string, load: () => Promise<Blob>) => {
    const blob = kept.get(key) ?? (await load());
    drop(key);
    kept.set(key, blob);
    size += blob.size;
    for (const oldest of kept.keys()) {
      if (size <= limit) break;
      drop(oldest);
    }
    return blob;
  };
}
