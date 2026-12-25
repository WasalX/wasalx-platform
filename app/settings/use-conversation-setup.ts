"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  parseSetupIntent,
  setupFailure,
  type SetupArea,
  type SetupFailure,
  type SetupIntent,
  type SetupWrite,
} from "../../lib/conversation-setup.ts";
import type { SetupReceipt } from "../../lib/tags-contract.ts";
import { useVisibleRefresh } from "../use-visible-refresh";
import type { WorkspaceExecutor } from "./workspace-executor";

export type SetupOutcome = "applied" | "stopped" | SetupFailure;
export type SetupProblemState =
  | "reauthenticate"
  | "denied"
  | "rejected"
  | "storage"
  | "corrupt"
  | "checkFailed";
export type SetupNotice = "saved" | "deleted" | "cancelled";

/** One write at a time per screen. Its identifiers are stored before it is sent, so a reload can still ask what happened. */
export function useConversationSetup({
  area,
  execute,
  onApplied,
  onNoReceipt,
  recoveryScope,
}: {
  area: SetupArea;
  execute: WorkspaceExecutor;
  /** The write is saved: reload and close its editor. */
  onApplied: (kind: SetupWrite) => void;
  /** Only for a screen whose version check makes a late write harmless. */
  onNoReceipt?: () => Promise<boolean>;
  recoveryScope: string;
}) {
  const storageKey = `wasalx:conversation-setup:${area}:${recoveryScope}`;
  const [pending, setPending] = useState<SetupIntent | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<SetupProblemState | null>(null);
  const [notice, setNotice] = useState<SetupNotice | null>(null);
  const [missing, setMissing] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        setPending(parseSetupIntent(sessionStorage.getItem(storageKey), area));
        setReady(true);
      } catch {
        setProblem("corrupt");
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [area, storageKey]);

  const settle = () => {
    try {
      sessionStorage.removeItem(storageKey);
    } catch {
      /* The receipt answers again after a reload. */
    }
    setPending(null);
    setMissing(false);
  };
  const applied = (kind: SetupWrite) => {
    settle();
    setProblem(null);
    setNotice(kind.endsWith("_DELETE") ? "deleted" : "saved");
    onApplied(kind);
  };

  const run = async (
    kind: SetupWrite,
    input: Record<string, unknown>,
  ): Promise<SetupOutcome> => {
    if (inFlight.current || pending || !ready) return "stopped";
    const intent = { operation_id: crypto.randomUUID(), kind };
    setNotice(null);
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(intent));
    } catch {
      setProblem("storage");
      return "stopped";
    }
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const result = await execute<{ state?: string }>(kind, {
        ...input,
        operation_id: intent.operation_id,
      });
      if (!mounted.current) return "stopped";
      if (result?.state !== "APPLIED") {
        setPending(intent);
        return "unknown";
      }
      applied(kind);
      return "applied";
    } catch (cause) {
      if (!mounted.current) return "stopped";
      const failure = setupFailure(cause);
      if (failure === "unknown") setPending(intent);
      else {
        settle();
        if (failure !== "conflict") setProblem(failure);
      }
      return failure;
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const check = async (cancel: boolean) => {
    if (!pending || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const receipt = await execute<SetupReceipt>("SETUP_RECEIPT", {
        ...pending,
        cancel_if_missing: cancel,
      });
      if (!mounted.current) return;
      if (receipt.state === "APPLIED") applied(pending.kind);
      else if (receipt.state === "CANCELLED") {
        settle();
        setNotice("cancelled");
      } else setMissing(true);
    } catch (cause) {
      if (!mounted.current) return;
      const failure = setupFailure(cause);
      if (failure === "rejected" && onNoReceipt && (await onNoReceipt())) {
        if (mounted.current) settle();
      } else if (mounted.current)
        setProblem(
          failure === "reauthenticate" || failure === "denied"
            ? failure
            : "checkFailed",
        );
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return {
    blocked: busy || !ready || pending !== null,
    busy,
    cancel: () => check(true),
    check: () => check(false),
    dismiss: useCallback(() => {
      setNotice(null);
      setProblem((current) => (current === "corrupt" ? current : null));
    }, []),
    missing,
    notice,
    pending: pending !== null,
    problem,
    run,
  };
}
export type ConversationSetup = ReturnType<typeof useConversationSetup>;

export type Loaded<T> = {
  data: T | null;
  failure: "unavailable" | "denied" | null;
  loading: boolean;
  /** Resolves to the fresh data, or null when it could not be read. */
  reload: () => Promise<T | null>;
  update: (change: (current: T) => T) => void;
};

/** Keeps what is on screen while it refreshes; a refused read clears it. `load` must be stable. */
export function useSetupLoad<T>(
  load: (signal: AbortSignal) => Promise<T>,
  refresh: boolean,
): Loaded<T> {
  const [data, setData] = useState<T | null>(null);
  const [failure, setFailure] = useState<Loaded<T>["failure"]>(null);
  const [loading, setLoading] = useState(true);
  const active = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setLoading(true);
    try {
      const next = await load(controller.signal);
      if (controller.signal.aborted) return null;
      setData(() => next);
      setFailure(null);
      return next;
    } catch (cause) {
      if (controller.signal.aborted) return null;
      const denied = setupFailure(cause) === "denied";
      if (denied) setData(null);
      setFailure(denied ? "denied" : "unavailable");
      return null;
    } finally {
      if (active.current === controller) setLoading(false);
    }
  }, [load]);

  useEffect(() => {
    const timer = window.setTimeout(() => void reload(), 0);
    return () => {
      window.clearTimeout(timer);
      active.current?.abort();
    };
  }, [reload]);
  useVisibleRefresh(async () => {
    await reload();
  }, refresh && !loading);

  return {
    data,
    failure,
    loading,
    reload,
    update: useCallback(
      (change) =>
        setData((current) => (current === null ? null : change(current))),
      [],
    ),
  };
}

export type SetupTeam = { id: string; name: string; active: boolean };

export function useSetupTeams(execute: WorkspaceExecutor) {
  return useSetupLoad(
    useCallback(
      async (signal: AbortSignal) => {
        const teams: SetupTeam[] = [];
        let before: string | undefined;
        do {
          const page: { items: SetupTeam[]; next_cursor: string | null } =
            await execute(
              "TEAM_LIST",
              { limit: 100, ...(before ? { before } : {}) },
              signal,
            );
          teams.push(...page.items);
          before = page.next_cursor ?? undefined;
        } while (before && teams.length < 1000);
        return teams;
      },
      [execute],
    ),
    false,
  );
}
