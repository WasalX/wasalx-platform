// A later page may introduce a matching suffix. Expand both references so
// operators can still tell the requests apart, regardless of queue order.
export function supportReferenceFor(items: readonly { id: string }[]) {
  const short = (id: string) => id.slice(-8).toUpperCase();
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { id } of items) {
    const code = short(id);
    if (seen.has(code)) shared.add(code);
    seen.add(code);
  }
  return (id: string) => {
    const code = short(id);
    return shared.has(code) ? id.toUpperCase() : code;
  };
}
