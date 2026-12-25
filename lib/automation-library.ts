import type { TriggerRule } from "./domain";

type Row = Record<string, unknown>;

export const LIBRARY_KINDS = [
  "bot",
  "rule",
  "client",
  "message",
  "action",
] as const;
export type LibraryKind = (typeof LIBRARY_KINDS)[number];

export type LibraryItem = {
  id: string;
  kind: LibraryKind;
  /** null: the kind has one record without a name of its own. */
  name: string | null;
  /** Message key of the plain "when, then" line, with its values. */
  sentence: { key: string; values?: Record<string, string>; digits?: number };
  /** null: the running state could not be read. */
  state: "on" | "off" | "draft" | null;
  /** A newer draft waits beside the version in use. */
  draft: boolean;
  used:
    | { of: "numbers" | "groups" | "clients"; count: number }
    | { of: "allGroups" }
    | null;
  target: {
    view: "automation" | "rules" | "routing" | "plugins";
    tab?: string;
    id?: string;
  };
};

const isEventFlow = (row: Row) => row.kind === "TICKET_EVENT";
const EVENTS = new Set([
  "reference_received",
  "before_agent_reply",
  "ticket_closed",
  "quoted_command",
]);

/** Versions arrive one row each; the library shows one row per family. */
function families(rows: readonly Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = String(row.family_id ?? row.flow_version_id);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups].map(([id, versions]) => {
    const sorted = versions.toSorted(
      (left, right) => Number(right.version) - Number(left.version),
    );
    const active = sorted.find((row) => row.state === "ACTIVE");
    const draft = sorted.find((row) => row.state === "DRAFT");
    return {
      id,
      versions: sorted,
      active,
      shown: active ?? draft ?? sorted[0]!,
      draft: Boolean(
        active && draft && Number(draft.version) > Number(active.version),
      ),
      state: active
        ? ("on" as const)
        : draft
          ? ("draft" as const)
          : ("off" as const),
    };
  });
}

export function botItems(rows: readonly Row[]): LibraryItem[] {
  return families(rows.filter((row) => !isEventFlow(row))).map((family) => {
    const count = family.versions.reduce(
      (total, row) => total + (Number(row.assignment_count) || 0),
      0,
    );
    return {
      id: `bot:${family.id}`,
      kind: "bot",
      name: String(family.shown.name ?? ""),
      sentence: { key: "library.when.bot" },
      // A published bot that answers no number does nothing yet.
      state: family.state === "on" && count === 0 ? "off" : family.state,
      draft: family.draft,
      used: { of: "numbers", count },
      target: { view: "automation", id: String(family.shown.flow_version_id) },
    };
  });
}

export function eventItems(
  rows: readonly Row[],
  /** null: the group settings could not be read, so what runs is unknown. */
  bindings: readonly Row[] | null,
): LibraryItem[] {
  return families(rows.filter(isEventFlow)).map((family) => {
    const ids = new Set(
      family.versions.map((row) => String(row.flow_version_id)),
    );
    const bound = (bindings ?? []).filter(
      (binding) =>
        binding.mode === "CUSTOM" && ids.has(String(binding.flow_version_id)),
    );
    const everywhere = bound.some(
      (binding) => binding.whatsapp_group_id === null,
    );
    const event = String(family.shown.event);
    return {
      id: `message:${family.id}`,
      kind: "message",
      name: String(family.shown.name ?? ""),
      sentence: {
        key: `library.when.${EVENTS.has(event) ? event : "event"}`,
      },
      state:
        family.state === "draft"
          ? "draft"
          : bindings === null
            ? null
            : bound.length
              ? "on"
              : "off",
      draft: family.draft,
      used:
        bindings === null
          ? null
          : everywhere
            ? { of: "allGroups" }
            : { of: "groups", count: bound.length },
      target: {
        view: "automation",
        tab: "ticket-events",
        id: String(family.shown.flow_version_id),
      },
    };
  });
}

/** How many groups take their case rules from the list this rule is in. */
export function groupsUsingRule(
  rule: Pick<TriggerRule, "name" | "ruleSetName">,
  groups: readonly Row[],
) {
  const list = rule.ruleSetName ?? rule.name;
  return groups.filter((group) => group.rule_name === list);
}

export function ruleItems(
  rules: readonly TriggerRule[],
  groups?: readonly Row[],
): LibraryItem[] {
  return rules.map((rule) => ({
    id: `rule:${rule.id}`,
    kind: "rule",
    name: rule.name,
    sentence: ruleSentence(rule),
    state: rule.enabled ? "on" : "off",
    draft: false,
    used: groups
      ? { of: "groups", count: groupsUsingRule(rule, groups).length }
      : null,
    target: { view: "rules", tab: rule.id },
  }));
}

/** The plain "when, then" line of one case rule. */
export function ruleSentence(
  rule: Pick<
    TriggerRule,
    "matcherType" | "pattern" | "prefix" | "digitLength" | "groupCommand"
  >,
): LibraryItem["sentence"] {
  if (rule.groupCommand)
    return {
      key: "library.when.rule.command",
      values: { text: rule.pattern },
    };
  switch (rule.matcherType) {
    case "exact_length":
      return {
        key: "library.when.rule.exact_length",
        digits: rule.digitLength ?? 10,
      };
    case "prefix_length":
      return {
        key: "library.when.rule.prefix_length",
        values: { text: rule.prefix ?? "" },
        digits: rule.digitLength ?? 7,
      };
    case "starts_with":
    case "contains":
      return {
        key: `library.when.rule.${rule.matcherType}`,
        values: { text: rule.pattern },
      };
    default:
      return { key: "library.when.rule.advanced" };
  }
}

export function routingItems(
  versions: readonly Row[],
  clientCount: number | null,
): LibraryItem[] {
  const [family] = families(
    versions.map((row) => ({ ...row, family_id: "routing" })),
  );
  if (!family) return [];
  return [
    {
      id: "client:routing",
      kind: "client",
      name: null,
      sentence: { key: "library.when.client" },
      state: family.state,
      draft: family.draft,
      used: clientCount === null ? null : { of: "clients", count: clientCount },
      target: { view: "routing", id: String(family.shown.id) },
    },
  ];
}

export function actionItems(rows: readonly Row[]): LibraryItem[] {
  return rows.map((row) => ({
    id: `action:${String(row.id ?? row.action_key)}`,
    kind: "action",
    name: String(row.name ?? ""),
    sentence: {
      key:
        row.http_method === "GET"
          ? "library.when.action.read"
          : "library.when.action.send",
    },
    state: row.state === "ACTIVE" ? "on" : "off",
    draft: false,
    used: null,
    target: { view: "plugins", id: String(row.action_key ?? "") },
  }));
}

/** Follows the page cursor to the end; stops if the service repeats one. */
export async function readLibraryPages(
  path: string,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<Row[]> {
  const rows: Row[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const response: Response = await request(
      `${path}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      { cache: "no-store", signal },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const page = (await response.json()) as {
      items: Row[];
      next_cursor: string | null;
    };
    rows.push(...page.items);
    cursor = page.next_cursor;
    if (cursor && seen.has(cursor)) throw new Error("Repeated page cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return rows;
}
