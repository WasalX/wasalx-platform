import { z } from "zod";

const scope = z.strictObject({
  // The catalog key includes the signed session, not just the tenant ID.
  workspaceKey: z.string().min(1).regex(/\S/u),
  provider: z.enum(["slack", "telegram"]),
  revision: z.string().min(1).regex(/\S/u),
});
export type SetupScope = Readonly<z.infer<typeof scope>>;

const authorized = scope.extend({ authorized: z.literal(true) });
const snapshot = z.discriminatedUnion("phase", [
  authorized.extend({ phase: z.enum(["setup", "pending", "uncertain"]) }),
  authorized.extend({
    phase: z.literal("diagnostics"),
    access: z.enum(["verified", "degraded", "denied", "unknown"]),
    webhook: z.enum(["verified", "missing", "mismatch", "failed", "unknown"]),
  }),
]);
export type SlackTelegramAccess = z.infer<typeof snapshot>;

type Receipt = "submitted" | "stale" | "denied";
export type SetupActions = {
  isCurrent: (scope: SetupScope) => boolean;
  // The trusted server flow owns navigation. There is no URL input or result.
  startSlackOAuth?: (
    scope: SetupScope,
    signal: AbortSignal,
  ) => Promise<Receipt>;
  submitTelegramToken?: (
    scope: SetupScope,
    signal: AbortSignal,
    token: string,
  ) => Promise<Receipt | "invalidToken">;
  // Publish a fresh authoritative revision, even when setup can be tried again.
  refresh: (scope: SetupScope, signal: AbortSignal) => Promise<void>;
};

type Result = "pending" | "uncertain" | "denied" | "stale" | "invalidToken";
function receipt(value: unknown, provider: SetupScope["provider"]): Result {
  if (value === "submitted") return "pending";
  if (value === "denied" || value === "stale") return value;
  if (provider === "telegram" && value === "invalidToken") return value;
  return "uncertain";
}

/** Bind once per server revision. Collapsing the catalog must not unlock a write. */
export function bindSetup(
  expected: SetupScope,
  access: SlackTelegramAccess | undefined,
  actions: SetupActions,
) {
  const preview = access == null;
  const parsed = snapshot.safeParse(access);
  const row = parsed.success ? Object.freeze(parsed.data) : null;
  const target = Object.freeze({ ...expected });
  const matched =
    row &&
    scope.safeParse(target).success &&
    row.workspaceKey === target.workspaceKey &&
    row.provider === target.provider &&
    row.revision === target.revision;
  const telegram = target.provider === "telegram";
  const available =
    typeof actions.refresh === "function" &&
    (row?.phase !== "setup" ||
      typeof (telegram
        ? actions.submitTelegramToken
        : actions.startSlackOAuth) === "function");
  let result: Result | undefined;

  function current() {
    if (!matched || !available || result === "stale" || result === "denied")
      return false;
    try {
      return actions.isCurrent(target) === true;
    } catch {
      return false;
    }
  }

  function read() {
    if (preview) return { phase: "preview" } as const;
    if (!matched || !row) return { phase: "stale" } as const;
    if (!available || result === "denied") return { phase: "denied" } as const;
    if (!current()) return { phase: "stale" } as const;
    return result ? { phase: result } : row;
  }

  async function finish(
    request: Promise<Receipt | "invalidToken">,
    signal: AbortSignal,
  ) {
    let outcome: Result;
    try {
      outcome = receipt(await request, target.provider);
    } catch {
      outcome = "uncertain";
    }
    if (!signal.aborted && current()) result = outcome;
  }

  function submit(signal: AbortSignal, token?: string) {
    const { phase } = read();
    if (signal.aborted || (phase !== "setup" && phase !== "invalidToken"))
      return;
    if (telegram && (!token || !token.trim() || token !== token.trim())) {
      result = "invalidToken";
      return;
    }
    // Mark as uncertain before dispatch. Abort, throw, malformed reply or a
    // detached view cannot allow another mutation on the same authorization.
    result = "uncertain";
    try {
      const request = telegram
        ? actions.submitTelegramToken!(target, signal, token!)
        : actions.startSlackOAuth!(target, signal);
      return finish(request, signal);
    } catch {
      // Synchronous transport failure is also ambiguous. Never reflect errors.
      return;
    }
  }

  return {
    target,
    current,
    read,
    submit,
    async refresh(signal: AbortSignal) {
      if (signal.aborted || !current()) return;
      if (row?.phase === "diagnostics") result = "uncertain";
      await actions.refresh(target, signal);
    },
  };
}

export type BoundSetup = ReturnType<typeof bindSetup>;
