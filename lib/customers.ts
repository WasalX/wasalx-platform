import type {
  ClientRoute,
  ClientRouteMatcher,
  ClientRoutingDefinition,
} from "../packages/core/src/client-routing.ts";

export type CustomerChanges = {
  added: number;
  changed: number;
  removed: number;
  /** Sources, the team for everyone else, and the teams this list applies to. */
  settings: number;
  total: number;
};

type Listed = { id: string };

function compare(before: readonly Listed[], after: readonly Listed[]) {
  const previous = new Map(
    before.map((item) => [item.id, JSON.stringify(item)]),
  );
  let added = 0;
  let changed = 0;
  for (const item of after) {
    const saved = previous.get(item.id);
    if (saved === undefined) added += 1;
    else if (saved !== JSON.stringify(item)) changed += 1;
    previous.delete(item.id);
  }
  return { added, changed, removed: previous.size };
}

const sameTeams = (
  left: readonly string[] = [],
  right: readonly string[] = [],
) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

/** What publishing `next` would change for new conversations. Both definitions are parsed. */
export function customerChanges(
  live: ClientRoutingDefinition | null,
  next: ClientRoutingDefinition,
): CustomerChanges {
  const customers = compare(live?.clients ?? [], next.clients);
  const sources = compare(live?.sources ?? [], next.sources);
  const settings =
    sources.added +
    sources.changed +
    sources.removed +
    Number(
      live?.fallback.zammadGroupId !== next.fallback.zammadGroupId ||
        live?.fallback.ownerId !== next.fallback.ownerId,
    ) +
    Number(!sameTeams(live?.supportGroupIds, next.supportGroupIds));
  return {
    ...customers,
    settings,
    total: customers.added + customers.changed + customers.removed + settings,
  };
}

export type CustomerConflict = {
  key: string;
  matcher: ClientRouteMatcher;
  /** Positions in the list, because a new customer's ID can still change. */
  customers: number[];
};

function conflictKey(matcher: ClientRouteMatcher) {
  const value = matcher.value.trim();
  return [
    matcher.kind,
    matcher.kind === "WHATSAPP_GROUP" ? (matcher.connectionId ?? "") : "",
    matcher.kind === "CLIENT_IDENTIFIER" ? (matcher.namespace ?? "") : "",
    matcher.kind === "DOMAIN" || matcher.kind === "EMAIL"
      ? value.toLocaleLowerCase("und")
      : value,
  ].join("\u001f");
}

/** Match values that two or more customers claim. The server refuses such a list. */
export function customerConflicts(
  clients: readonly ClientRoute[],
): CustomerConflict[] {
  const claims = new Map<string, CustomerConflict>();
  clients.forEach((client, index) => {
    for (const matcher of client.matchers) {
      if (!matcher.value.trim()) continue;
      const key = conflictKey(matcher);
      const claim = claims.get(key);
      if (!claim) claims.set(key, { key, matcher, customers: [index] });
      else if (!claim.customers.includes(index)) claim.customers.push(index);
    }
  });
  return [...claims.values()].filter((claim) => claim.customers.length > 1);
}

/**
 * Keep a claimed value with one customer and remove it from the others.
 * Null when another customer would be left with nothing to recognize it by.
 */
export function keepConflictWith(
  clients: readonly ClientRoute[],
  conflict: CustomerConflict,
  keeper: number,
): ClientRoute[] | null {
  let possible = true;
  const next = clients.map((client, index) => {
    if (index === keeper || !conflict.customers.includes(index)) return client;
    const matchers = client.matchers.filter(
      (matcher) => conflictKey(matcher) !== conflict.key,
    );
    if (!matchers.length) possible = false;
    return { ...client, matchers };
  });
  return possible ? next : null;
}
