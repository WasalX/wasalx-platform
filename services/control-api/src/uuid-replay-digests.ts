/** Hash only validated UUID fields in canonical form, keeping the submitted spelling for old receipts. */
export function uuidReplayDigests<Ids extends (string | null)[]>(
  digest: (...ids: Ids) => string,
  ...ids: Ids
): [canonical: string, legacy: string] {
  const canonicalIds = ids.map((id) => id?.toLowerCase() ?? null) as Ids;
  const canonical = digest(...canonicalIds);
  const changed = canonicalIds.some((id, index) => id !== ids[index]);
  return [canonical, changed ? digest(...ids) : canonical];
}
