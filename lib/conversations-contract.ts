export type ConversationKind = "private" | "group" | "email" | "other";
export type ConversationView = "all" | "waiting" | "mine";
export type ConversationSender = "customer" | "agent" | "bot" | "system";
export type ConversationListInput = {
  view: ConversationView;
  unassigned?: boolean;
  kind?: Exclude<ConversationKind, "other">;
  /** Canonical channel token, independent of the native case or group kind. */
  channel?: string;
  closed?: boolean;
  team_id?: string;
  connection_id?: string;
  tag?: string;
  query?: string;
  cursor?: string;
  limit?: number;
};
export type Conversation = {
  kind: ConversationKind;
  // The group identifier for a group chat, otherwise the case identifier.
  id: string;
  ticket_number: string | null;
  title: string;
  name: string;
  preview: string | null;
  last_sender: ConversationSender | null;
  last_at: string;
  waiting_since: string | null;
  unread: number;
  state: string | null;
  closed: boolean;
  team: string | null;
  team_id: string | null;
  owner: string | null;
  owner_id: string | null;
  mine: boolean;
  bot: boolean;
  tags: string[];
  connection_id: string | null;
  connection_name: string | null;
  delivery_failed: boolean;
  /** Optional omnichannel metadata; legacy WhatsApp/Email rows omit these and derive cleanly from kind. */
  channel?: string | null;
  provider?: string | null;
};
export type ConversationPage = {
  items: Conversation[];
  next_cursor: string | null;
  // Open conversations that match the filters, at most 1000 each.
  counts: { waiting: number; mine: number; all: number };
};
// Fields that SHOW adds to the case details.
export type ConversationDetail = {
  waiting_since: string | null;
  // End of the official WhatsApp reply window; null when it does not apply.
  window_expires_at: string | null;
  connection_id: string | null;
  connection_name: string | null;
  bot: boolean;
  tags: string[];
  customer_phone: string | null;
  customer_email: string | null;
};
export type MessageDeliveryState =
  "QUEUED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "UNKNOWN";

const TICKET = /^[1-9][0-9]{0,15}$/u;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;
const KINDS = ["private", "group", "email", "other"];
const SENDERS = ["customer", "agent", "bot", "system"];
export const CHANNEL_TOKEN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

type Row = Record<string, unknown>;
function record(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid conversation list");
  return value as Row;
}
function check(valid: boolean): asserts valid {
  if (!valid) throw new Error("Invalid conversation list");
}
const text = (value: unknown): value is string => typeof value === "string";
const optional = (value: unknown) => value === null || text(value);
const instant = (value: unknown) =>
  text(value) && INSTANT.test(value) && !Number.isNaN(Date.parse(value));
const count = (value: unknown) =>
  Number.isSafeInteger(value) && Number(value) >= 0;

export function parseConversation(value: unknown): Conversation {
  const row = record(value);
  check(text(row.kind) && KINDS.includes(row.kind));
  check(text(row.id) && (row.kind === "group" ? UUID : TICKET).test(row.id));
  check(text(row.title) && text(row.name));
  check(
    row.last_sender === null ||
      (text(row.last_sender) && SENDERS.includes(row.last_sender)),
  );
  check(
    [
      "ticket_number",
      "preview",
      "state",
      "team",
      "team_id",
      "owner",
      "owner_id",
      "connection_id",
      "connection_name",
    ].every((key) => optional(row[key])),
  );
  check(
    instant(row.last_at) &&
      (row.waiting_since === null || instant(row.waiting_since)),
  );
  check(count(row.unread));
  check(
    ["closed", "mine", "bot", "delivery_failed"].every(
      (key) => typeof row[key] === "boolean",
    ),
  );
  check(Array.isArray(row.tags) && row.tags.every(text));
  for (const value of [row.channel, row.provider])
    check(value == null || (text(value) && CHANNEL_TOKEN.test(value)));
  return row as Conversation;
}

export function parseConversationPage(value: unknown): ConversationPage {
  const page = record(value);
  check(Array.isArray(page.items) && optional(page.next_cursor));
  const counts = record(page.counts);
  check([counts.waiting, counts.mine, counts.all].every(count));
  const items = page.items.map(parseConversation);
  check(
    new Set(items.map((item) => `${item.kind}:${item.id}`)).size ===
      items.length,
  );
  return {
    items,
    next_cursor: page.next_cursor as string | null,
    counts: counts as ConversationPage["counts"],
  };
}
