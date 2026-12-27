export type CaseHistoryRow = {
  id: string;
  normalized_reference: string;
  zammad_ticket_id: string;
  zammad_ticket_number: string;
  state: string;
  predecessor_correlation_id?: string | null;
  replaced_by_correlation_id?: string | null;
  created_at?: string | null;
  zammad_state_observed_at?: string | null;
  detached_at?: string | null;
};
export type CaseHistoryEvent = {
  kind: "earlier" | "opened" | "closed" | "ended" | "later";
  ticket?: string;
  at?: string;
};

const instant = (value: string | null | undefined) =>
  value && !Number.isNaN(Date.parse(value)) ? value : undefined;

/** What happened to one reference, oldest first, across the linked cases that are loaded. */
export function caseHistory(
  row: CaseHistoryRow,
  rows: readonly CaseHistoryRow[],
): CaseHistoryEvent[] {
  const byId = new Map(rows.map((item) => [item.id, item]));
  const chain = [row];
  const seen = new Set([row.id]);
  const follow = (
    from: CaseHistoryRow,
    key: "predecessor_correlation_id" | "replaced_by_correlation_id",
  ) => {
    let current = from;
    for (;;) {
      const id = current[key];
      if (!id || seen.has(id)) return false;
      const next = byId.get(id);
      if (!next) return true;
      seen.add(id);
      if (key === "predecessor_correlation_id") chain.unshift(next);
      else chain.push(next);
      current = next;
    }
  };
  // A linked case outside the loaded pages is named without its number.
  const earlier = follow(row, "predecessor_correlation_id");
  const later = follow(row, "replaced_by_correlation_id");
  const events: CaseHistoryEvent[] = earlier ? [{ kind: "earlier" }] : [];
  for (const item of chain) {
    const ticket = item.zammad_ticket_number;
    events.push({ kind: "opened", ticket, at: instant(item.created_at) });
    if (item.state === "RESOLVED")
      events.push({
        kind: "closed",
        ticket,
        at: instant(item.zammad_state_observed_at),
      });
    if (item.state === "DETACHED")
      events.push({ kind: "ended", ticket, at: instant(item.detached_at) });
  }
  if (later) events.push({ kind: "later" });
  return events;
}
