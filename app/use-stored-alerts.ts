"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { StoredAlertPage } from "../lib/notifications";
import { useVisibleRefresh } from "./use-visible-refresh";

/** Keeps the older alerts that the person already loaded below a fresh first page. */
export function mergeAlerts(
  shown: StoredAlertPage | null,
  fresh: StoredAlertPage,
): StoredAlertPage {
  const last = shown?.items.findIndex(
    (item) => item.id === fresh.items.at(-1)?.id,
  );
  if (!shown || last === undefined || last < 0) return fresh;
  const ids = new Set(fresh.items.map((item) => item.id));
  const older = shown.items.slice(last + 1).filter((item) => !ids.has(item.id));
  return older.length
    ? {
        ...fresh,
        items: [...fresh.items, ...older],
        next_cursor: shown.next_cursor,
      }
    : fresh;
}

async function loadPage(cursor?: string, signal?: AbortSignal) {
  const response = await fetch(
    `/api/notifications${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    { cache: "no-store", signal },
  );
  if (!response.ok) throw new Error("The alerts could not be loaded");
  return ((await response.json()) as { notifications: StoredAlertPage | null })
    .notifications;
}

/** The person's stored alerts. `page` is null until they load, and where alerts are not stored. */
export function useStoredAlerts(mutationHeaders: Record<string, string>) {
  const [page, setPage] = useState<StoredAlertPage | null>(null);
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState(false);
  // An answer that started before the last change would bring back the old state.
  const change = useRef(0);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const started = change.current;
    const fresh = await loadPage(undefined, signal);
    if (signal?.aborted || started !== change.current) return;
    setPage((shown) => (fresh ? mergeAlerts(shown, fresh) : null));
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal).catch(() => undefined);
    return () => controller.abort();
  }, [refresh]);
  useVisibleRefresh(refresh, true, 60_000);

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setProblem(false);
    try {
      await work();
    } catch {
      setProblem(true);
    } finally {
      setBusy(false);
    }
  };
  const markRead = async (
    target: { ids: string[] } | { throughId: string },
  ) => {
    const response = await fetch("/api/notifications/read", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify(target),
      // Opening an alert can leave the page before the answer arrives.
      keepalive: true,
    });
    if (!response.ok) throw new Error("The alerts could not be marked as read");
    change.current += 1;
    await refresh().catch(() => undefined);
  };

  return {
    page,
    problem,
    busy,
    openAlert: (id: string) =>
      void markRead({ ids: [id] }).catch(() => undefined),
    readAll: () =>
      run(async () => {
        const newest = page?.items[0];
        if (newest) await markRead({ throughId: newest.id });
      }),
    loadOlder: () =>
      run(async () => {
        if (!page?.next_cursor) return;
        const started = change.current;
        const older = await loadPage(page.next_cursor);
        if (!older || started !== change.current) return;
        setPage((shown) => {
          if (!shown || shown.next_cursor !== page.next_cursor) return shown;
          const ids = new Set(shown.items.map((item) => item.id));
          return {
            ...shown,
            items: [
              ...shown.items,
              ...older.items.filter((item) => !ids.has(item.id)),
            ],
            next_cursor: older.next_cursor,
          };
        });
      }),
  };
}
