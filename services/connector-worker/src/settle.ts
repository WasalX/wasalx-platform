/**
 * Wait for every operation to finish before reporting the first failure, so a
 * caller never releases its own guard while sibling work is still running.
 */
export async function settleAll<T extends readonly unknown[]>(
  work: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  await Promise.allSettled(work);
  return Promise.all(work);
}
