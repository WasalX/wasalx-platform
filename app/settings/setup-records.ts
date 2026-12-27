import type { WorkspaceExecutor } from "./workspace-executor.ts";

/** The operations of one kind of setup record, such as working hours or tags. */
export type SetupArea = {
  /** Names the recovery and draft keys, for example `hours`. */
  name: string;
  list: string;
  create: string;
  save: string;
  remove: string;
  /** The input and result field that holds the record ID, for example `hours_id`. */
  idKey: string;
};

type SetupRow = { id: string; version: string };
export type SetupPage<Row> = {
  items: Row[];
  next_cursor?: string | null;
  can_manage: boolean;
};

export type SetupIntent = { operation_id: string; kind: string; id?: string };

export type SetupProblem =
  /** Nothing was saved. A new strong sign-in is needed first. */
  | "reauthenticate"
  /** Nothing was saved. The record changed or is in use. */
  | "conflict"
  /** Nothing was saved. The server refused these values. */
  | "invalid"
  /** Nothing was saved. This person may not do it, or it is gone. */
  | "refused"
  /** Nothing was sent, because the recovery ID could not be kept. */
  | "storage"
  /** The check itself failed. The outcome is still unknown. */
  | "check_failed";

export type SetupOutcome =
  | { state: "applied"; id: string | null }
  | { state: "cancelled" }
  | { state: "unknown" }
  | { state: "rejected"; problem: SetupProblem }
  /** Another request is running, or an earlier outcome is still unknown. */
  | { state: "blocked" };

export type SetupState<Page> = {
  page: Page | null;
  load: "loading" | "ready" | "failed" | "denied" | "unavailable";
  loadingMore: boolean;
  busy: "write" | "check" | null;
  /** A write whose outcome is unknown. Further writes wait until check() settles it. */
  pending: SetupIntent | null;
  /** The kept recovery ID cannot be read. Writes wait until clearRecovery(). */
  corrupt: boolean;
  problem: SetupProblem | null;
};

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/u;
// The server decided and changed nothing. Any other failure may have happened after the change.
const REFUSED = new Set([400, 401, 403, 404, 409, 413, 422, 429]);

export function parseSetupIntent(
  raw: string | null,
  area: SetupArea,
): SetupIntent | null {
  if (raw === null) return null;
  if (raw.length > 1_024) throw new Error("Oversized recovery identifiers");
  const value = JSON.parse(raw) as Record<string, unknown> | null;
  const creates = value?.kind === area.create;
  const keys = creates ? "kind,operation_id" : "id,kind,operation_id";
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).sort().join(",") !== keys ||
    typeof value.operation_id !== "string" ||
    !UUID.test(value.operation_id) ||
    !(creates || value.kind === area.save || value.kind === area.remove) ||
    !(creates || (typeof value.id === "string" && RECORD_ID.test(value.id)))
  )
    throw new Error("Invalid recovery identifiers");
  return value as SetupIntent;
}

const failure = (cause: unknown) =>
  (cause ?? {}) as { status?: number; code?: string };
const aborted = (cause: unknown) =>
  (cause as { name?: string } | null)?.name === "AbortError";

function refusal(cause: unknown): SetupProblem | null {
  const { status = 0, code } = failure(cause);
  if (!REFUSED.has(status)) return null;
  if (code === "REAUTHENTICATION_REQUIRED") return "reauthenticate";
  if (status === 409) return "conflict";
  return [400, 413, 422].includes(status) ? "invalid" : "refused";
}

/** Reads every page of a list. Used to fill choices, such as all teams. */
export async function listAll<Row extends { id: string }>(
  execute: WorkspaceExecutor,
  operation: string,
  {
    cursorKey = "cursor",
    limit = 100,
    signal,
  }: {
    cursorKey?: string;
    limit?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Row[]> {
  const rows = new Map<string, Row>();
  let cursor: string | null | undefined;
  // 50 pages is far above any real workspace and stops a cursor that never ends.
  for (let page = 0; page < 50; page++) {
    const result = await execute<{ items: Row[]; next_cursor?: string | null }>(
      operation,
      { limit, ...(cursor ? { [cursorKey]: cursor } : {}) },
      signal,
    );
    for (const row of result.items) rows.set(row.id, row);
    cursor = result.next_cursor;
    if (!cursor) return [...rows.values()];
  }
  throw new Error("The list does not end");
}

/**
 * List, create, save and delete for one kind of setup record.
 * Every write keeps its operation ID before it is sent, so an unknown outcome survives a reload and is settled
 * through SETUP_RECEIPT instead of being sent twice.
 */
export function createSetupRecords<
  Row extends SetupRow,
  Page extends SetupPage<Row> = SetupPage<Row>,
>(
  area: SetupArea,
  scope: string,
  options: {
    execute: WorkspaceExecutor;
    storage?: () => Pick<Storage, "getItem" | "setItem" | "removeItem">;
  },
) {
  const recoveryKey = `wasalx:setup-operation:${area.name}:${scope}`;
  const draftKey = `wasalx:setup-draft:${area.name}:${scope}`;
  const storage = options.storage ?? (() => window.sessionStorage);
  const listeners = new Set<() => void>();
  let execute = options.execute;
  let generation = 0;
  let listRequest = 0;
  let controller = new AbortController();
  let state: SetupState<Page> = {
    page: null,
    load: "loading",
    loadingMore: false,
    busy: null,
    pending: null,
    corrupt: false,
    problem: null,
  };
  const set = (next: Partial<SetupState<Page>>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };

  const load = async (cursor?: string) => {
    const mine = generation;
    const request = ++listRequest;
    const current = () => mine === generation && request === listRequest;
    try {
      const read = (after?: string) =>
        execute<Page>(
          area.list,
          { limit: 100, ...(after ? { cursor: after } : {}) },
          controller.signal,
        );
      const loaded = state.page?.items ?? [];
      let page = await read(cursor);
      const rows = new Map(
        (cursor ? [...loaded, ...page.items] : page.items).map((row) => [
          row.id,
          row,
        ]),
      );
      // A refresh keeps every page that was already open.
      while (current() && page.next_cursor && rows.size < loaded.length) {
        page = await read(page.next_cursor);
        for (const row of page.items) rows.set(row.id, row);
      }
      if (!current()) return;
      set({ page: { ...page, items: [...rows.values()] }, load: "ready" });
    } catch (cause) {
      if (!current() || aborted(cause)) return;
      const { status } = failure(cause);
      if (status === 401 || status === 403) set({ page: null, load: "denied" });
      else if (state.page) return;
      else
        set({
          load: status === 400 || status === 404 ? "unavailable" : "failed",
        });
    }
  };

  const applied = (result: Record<string, unknown>): SetupOutcome => {
    const id = result[area.idKey] ?? result.id;
    return { state: "applied", id: typeof id === "string" ? id : null };
  };
  const settle = () => {
    try {
      storage().removeItem(recoveryKey);
    } catch {
      // The write is settled. A leftover ID is answered by its receipt after a reload.
    }
    set({ pending: null });
  };

  const write = async (
    kind: string,
    input: Record<string, unknown>,
    id?: string,
  ): Promise<SetupOutcome> => {
    if (state.busy || state.pending || state.corrupt)
      return { state: "blocked" };
    const mine = generation;
    const intent: SetupIntent = {
      operation_id: crypto.randomUUID(),
      kind,
      ...(id ? { id } : {}),
    };
    try {
      storage().setItem(recoveryKey, JSON.stringify(intent));
    } catch {
      set({ problem: "storage" });
      return { state: "rejected", problem: "storage" };
    }
    set({ busy: "write", problem: null });
    try {
      const result = await execute<Record<string, unknown>>(kind, {
        ...input,
        ...(id ? { [area.idKey]: id } : {}),
        operation_id: intent.operation_id,
      });
      if (mine !== generation) return { state: "blocked" };
      if (result?.state !== "APPLIED") throw new Error("Unknown outcome");
      settle();
      await load();
      return applied(result);
    } catch (cause) {
      if (mine !== generation) return { state: "blocked" };
      const problem = refusal(cause);
      if (!problem) {
        set({ pending: intent });
        return { state: "unknown" };
      }
      settle();
      set({ problem });
      // The list shows what changed, or what uses the record now.
      if (problem === "conflict") await load();
      return { state: "rejected", problem };
    } finally {
      if (mine === generation) set({ busy: null });
    }
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getState: () => state,
    setExecute(next: WorkspaceExecutor) {
      execute = next;
    },
    start() {
      controller = new AbortController();
      try {
        set({
          pending: parseSetupIntent(storage().getItem(recoveryKey), area),
          corrupt: false,
        });
      } catch {
        set({ corrupt: true });
      }
      void load();
    },
    stop() {
      generation += 1;
      controller.abort();
      state = { ...state, busy: null, loadingMore: false };
    },
    async reload() {
      if (state.busy) return;
      if (!state.page) set({ load: "loading" });
      await load();
    },
    async more() {
      const cursor = state.page?.next_cursor;
      if (!cursor || state.loadingMore || state.busy) return;
      set({ loadingMore: true });
      await load(cursor);
      set({ loadingMore: false });
    },
    create: (input: Record<string, unknown>) => write(area.create, input),
    save: (id: string, version: string, input: Record<string, unknown>) =>
      write(area.save, { ...input, expected_version: version }, id),
    remove: (id: string, version: string) =>
      write(area.remove, { expected_version: version }, id),
    /** Asks what happened to the unknown write. `cancel` also blocks it if it never arrived. */
    async check(cancel = false): Promise<SetupOutcome> {
      const intent = state.pending;
      if (!intent || state.busy) return { state: "blocked" };
      const mine = generation;
      set({ busy: "check", problem: null });
      try {
        const result = await execute<Record<string, unknown>>("SETUP_RECEIPT", {
          operation_id: intent.operation_id,
          kind: intent.kind,
          ...(cancel ? { cancel_if_missing: true } : {}),
        });
        if (mine !== generation) return { state: "blocked" };
        if (result?.state !== "APPLIED" && result?.state !== "CANCELLED")
          return { state: "unknown" };
        settle();
        await load();
        return result.state === "APPLIED"
          ? applied(result)
          : { state: "cancelled" };
      } catch (cause) {
        if (mine !== generation) return { state: "blocked" };
        // The receipt request was refused, not the write: the outcome stays unknown.
        const problem =
          refusal(cause) === "reauthenticate"
            ? "reauthenticate"
            : "check_failed";
        set({ problem });
        return { state: "rejected", problem };
      } finally {
        if (mine === generation) set({ busy: null });
      }
    },
    clearProblem: () => set({ problem: null }),
    clearRecovery() {
      settle();
      set({ corrupt: false });
    },
    /** Keeps an unsaved form while the person signs in again. Do not use it for customer content. */
    keepDraft(value: unknown) {
      try {
        storage().setItem(draftKey, JSON.stringify(value));
      } catch {
        // Without storage the form is lost at sign-in, as on any reload.
      }
    },
    /** The kept form, or null. The caller validates it, and drops it once shown. */
    keptDraft(): unknown {
      try {
        return JSON.parse(storage().getItem(draftKey) ?? "null") as unknown;
      } catch {
        return null;
      }
    },
    dropDraft() {
      try {
        storage().removeItem(draftKey);
      } catch {
        // Nothing was kept.
      }
    },
  };
}
