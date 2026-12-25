import type { WorkspaceExecutor } from "../settings/workspace-executor";

export type SaveState<Input, Result> = {
  status: "idle" | "saving" | "unknown" | "failed";
  /** Shown before the server confirms it. */
  pending: Input | null;
  /** Rejected by the server; nothing of it was saved. */
  failed: Input | null;
  confirmed: { input: Input; result: Result } | null;
  /** Grows when a check confirms a save, so the caller reads the saved values again. */
  recovered: number;
};
type Context = { execute: WorkspaceExecutor; onSaved: () => void };
type Receipt = { state?: string; terminal?: boolean };

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;

/** Only an explicit refusal proves that nothing was saved. */
export function refused(cause: unknown) {
  const { status, code } =
    (cause as { status?: number; code?: string } | null) ?? {};
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    code !== "WORKSPACE_OUTCOME_UNKNOWN"
  );
}

/**
 * Saves tags or fields of one conversation, one request at a time. Changes made
 * during a save follow it. An unknown outcome blocks further saves until the
 * receipt answers; only the operation id outlives the page.
 */
export function createConversationSaver<Input, Result>({
  operation,
  ticketId,
  storageKey,
  storage,
  merge,
}: {
  operation: "CONVERSATION_TAGS_SAVE" | "CONVERSATION_FIELDS_SAVE";
  ticketId: string;
  storageKey: string | null;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  merge: (earlier: Input | null, later: Input) => Input;
}) {
  const listeners = new Set<() => void>();
  let sent: Input | null = null;
  let queued: Input | null = null;
  let operationId: string | null = null;
  let checking = false;
  const remember = (id: string | null) => {
    operationId = id;
    if (!storage || !storageKey) return;
    try {
      if (id) storage.setItem(storageKey, id);
      else storage.removeItem(storageKey);
    } catch {
      // The open panel still holds the identifier.
    }
  };
  try {
    const stored = storageKey ? storage?.getItem(storageKey) : null;
    if (stored && UUID.test(stored)) operationId = stored;
  } catch {
    // Without storage there is nothing to recover.
  }
  let state: SaveState<Input, Result> = {
    status: operationId ? "unknown" : "idle",
    pending: null,
    failed: null,
    confirmed: null,
    recovered: 0,
  };
  const update = (next: Partial<SaveState<Input, Result>>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const unconfirmed = () => (queued === null ? sent : merge(sent, queued));

  const applied = async (context: Context, result: Result | null) => {
    remember(null);
    const input = sent;
    sent = null;
    if (input !== null && result !== null)
      update({
        confirmed: {
          input: merge(state.confirmed?.input ?? null, input),
          result,
        },
      });
    const next = queued;
    queued = null;
    if (next === null) update({ status: "idle", pending: null });
    context.onSaved();
    if (next !== null) await send(context, next);
  };
  const rejected = () => {
    remember(null);
    const failed = unconfirmed();
    sent = null;
    queued = null;
    update({ status: "failed", pending: null, failed });
  };
  async function send(context: Context, input: Input): Promise<void> {
    sent = input;
    remember(crypto.randomUUID());
    update({ status: "saving", pending: input, failed: null });
    let result: Result & Receipt;
    try {
      result = await context.execute(operation, {
        operation_id: operationId,
        ticket_id: ticketId,
        ...input,
      });
    } catch (cause) {
      if (refused(cause)) rejected();
      else update({ status: "unknown" });
      return;
    }
    if (result?.state === "APPLIED") await applied(context, result);
    else update({ status: "unknown" });
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    read: () => state,
    async save(context: Context, input: Input) {
      if (state.status === "unknown") return;
      if (state.status === "saving") {
        queued = merge(queued, input);
        update({ pending: unconfirmed() });
        return;
      }
      await send(context, input);
    },
    /** With write access a missing receipt also blocks the late original, so the answer is final. */
    async check(context: Context, canWrite: boolean) {
      if (state.status !== "unknown" || !operationId || checking) return;
      checking = true;
      try {
        const receipt = await context.execute<Receipt>("RECEIPT", {
          ticket_id: ticketId,
          operation_id: operationId,
          action: canWrite ? "CANCEL_IF_UNADMITTED" : "LOOKUP",
        });
        if (receipt?.state === "APPLIED") {
          update({ recovered: state.recovered + 1 });
          await applied(context, null);
        } else if (receipt?.state === "NOT_APPLIED" && receipt.terminal)
          rejected();
      } catch {
        // Still unknown; the person can check again.
      } finally {
        checking = false;
      }
    },
  };
}
export type ConversationSaver<Input, Result> = ReturnType<
  typeof createConversationSaver<Input, Result>
>;
