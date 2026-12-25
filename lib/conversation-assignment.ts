import { parseInboxPending, type InboxDetail } from "./inbox-contract.ts";

/** An assignment that was sent but is not confirmed yet. Only ids are kept, never content. */
export type PendingAssignment = { ticket_id: string; operation_id: string };
export type AssignmentTarget =
  { owner_id: string } | { group_id: string } | { state_id: string };
export type AssignmentOutcome =
  | "APPLIED"
  /** The server proved that nothing changed: someone else changed the conversation first. */
  | "CONFLICT"
  /** The server proved that nothing changed: it refused this choice. */
  | "REFUSED"
  | "DENIED"
  | "UNKNOWN"
  /** Nothing was sent, because the recovery ids could not be kept. */
  | "STORAGE_UNAVAILABLE";

type Execute = <T>(
  operation: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<T>;
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Context = { execute: Execute; storage: Store; key: string };

export const assignmentStorageKey = (scope: string) =>
  `wasalx:case-assign:${scope}`;

/** Throws when the stored ids are damaged, so the screen blocks new changes. */
export function readPendingAssignment(
  storage: Store,
  key: string,
): PendingAssignment | null {
  const value = parseInboxPending(storage.getItem(key));
  return value
    ? { ticket_id: value.ticket_id, operation_id: value.operation_id }
    : null;
}

const statusOf = (cause: unknown) =>
  (cause as { status?: number } | null)?.status;

function forget({ storage, key }: Context) {
  try {
    storage.removeItem(key);
  } catch {
    /* A leftover id only asks for one more check. */
  }
}

/** Reads the receipt of a sent assignment. CANCEL_IF_UNADMITTED also stops one that never arrived. */
export async function settleAssignment(
  context: Context,
  pending: PendingAssignment,
  action: "LOOKUP" | "CANCEL_IF_UNADMITTED",
): Promise<"APPLIED" | "NOT_APPLIED" | "DENIED" | "UNKNOWN"> {
  try {
    const receipt = await context.execute<{
      state?: string;
      terminal?: boolean;
    }>("RECEIPT", { ...pending, action });
    if (receipt.state === "APPLIED") {
      forget(context);
      return "APPLIED";
    }
    if (receipt.state === "NOT_APPLIED" && receipt.terminal === true) {
      forget(context);
      return "NOT_APPLIED";
    }
    return "UNKNOWN";
  } catch (cause) {
    return [401, 403].includes(statusOf(cause) ?? 0) ? "DENIED" : "UNKNOWN";
  }
}

/** Gives a conversation to a person or a team, or changes its state, against the version the person was looking at. */
export async function assignConversation(
  context: Context & {
    detail: Pick<InboxDetail, "id" | "updated_at">;
    target: AssignmentTarget;
    operationId?: string;
  },
): Promise<AssignmentOutcome> {
  const { detail, execute, key, storage, target } = context;
  const pending = {
    ticket_id: detail.id,
    operation_id: context.operationId ?? crypto.randomUUID(),
  };
  try {
    storage.setItem(key, JSON.stringify({ ...pending, kind: "UPDATE" }));
  } catch {
    return "STORAGE_UNAVAILABLE";
  }
  let status: number | undefined;
  try {
    const result = await execute<{ state?: string }>("UPDATE", {
      ...pending,
      expected_updated_at: detail.updated_at,
      ...target,
    });
    if (result.state !== "APPLIED") return "UNKNOWN";
    forget(context);
    return "APPLIED";
  } catch (cause) {
    status = statusOf(cause);
  }
  if (status === 401 || status === 403) return "DENIED";
  if (![400, 404, 409, 422].includes(status ?? 0)) return "UNKNOWN";
  // Another choice is offered only after the server confirms that this one changed nothing.
  const settled = await settleAssignment(
    context,
    pending,
    "CANCEL_IF_UNADMITTED",
  );
  if (settled !== "NOT_APPLIED") return settled;
  return status === 409 ? "CONFLICT" : "REFUSED";
}
