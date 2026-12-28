"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  LIST_CURSOR_HEADER,
  type ListPage,
} from "../packages/core/src/list-page.ts";
import { listAccessDenied, listPagePath } from "../lib/list-page.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import { useI18n } from "./I18nProvider";
import { apiError } from "./tenant-ui";

async function fetchPage<T>(
  path: string,
  signal?: AbortSignal,
  cursor?: string,
): Promise<ListPage<T>> {
  const response = await fetch(listPagePath(path, { cursor }), {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw Object.assign(operatorLocalFailure(await apiError(response)), {
      status: response.status,
    });
  return {
    items: (await response.json()) as T[],
    next_cursor: response.headers.get(LIST_CURSOR_HEADER),
  };
}

export function useListPaging<T extends { id: string }>(
  path: string,
  failure: string,
) {
  const [items, setItems] = useState<T[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const depth = useRef(1);

  useEffect(() => () => active.current?.abort(), []);

  const pending = useCallback(() => active.current !== null, []);
  const read = useCallback(
    async (signal?: AbortSignal) => {
      const first = await fetchPage<T>(path, signal);
      const rows = new Map(first.items.map((row) => [row.id, row]));
      let next = first.next_cursor;
      const seen = new Set<string>();
      for (let i = 1; i < depth.current && next; i++) {
        if (seen.has(next))
          throw new Error("The service repeated a page cursor");
        seen.add(next);
        const page: ListPage<T> = await fetchPage(path, signal, next);
        for (const row of page.items) rows.set(row.id, row);
        next = page.next_cursor;
      }
      return { items: [...rows.values()], next_cursor: next };
    },
    [path],
  );

  const replace = useCallback((page: ListPage<T>) => {
    setItems(page.items);
    setCursor(page.next_cursor);
    setMoreError(null);
  }, []);

  const clear = useCallback(() => {
    active.current?.abort();
    active.current = null;
    depth.current = 1;
    setLoadingMore(false);
    replace({ items: [], next_cursor: null });
  }, [replace]);

  const loadMore = useCallback(
    async (start: () => void, denied: (error: unknown) => void) => {
      if (!cursor || active.current) return;
      const controller = new AbortController();
      active.current = controller;
      start();
      setLoadingMore(true);
      setMoreError(null);
      try {
        const page = await fetchPage<T>(path, controller.signal, cursor);
        if (controller.signal.aborted) return;
        if (page.next_cursor === cursor)
          throw new Error("The service repeated a page cursor");
        depth.current += 1;
        setItems((current) => {
          const ids = new Set(current.map((row) => row.id));
          return [...current, ...page.items.filter((row) => !ids.has(row.id))];
        });
        setCursor(page.next_cursor);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (listAccessDenied(error)) denied(error);
        else setMoreError(operatorFailureMessage(error, failure));
      } finally {
        if (active.current === controller) {
          active.current = null;
          setLoadingMore(false);
        }
      }
    },
    [cursor, failure, path],
  );

  return {
    items,
    setItems,
    cursor,
    loadingMore,
    moreError,
    pending,
    read,
    replace,
    clear,
    loadMore,
  };
}

export const ListPagingControl = memo(function ListPagingControl({
  cursor,
  loadingMore,
  moreError,
  onLoad,
}: {
  cursor: string | null;
  loadingMore: boolean;
  moreError: string | null;
  onLoad: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {cursor ? (
        <div className="audit-pagination">
          <button
            type="button"
            className="button secondary"
            aria-disabled={loadingMore}
            onClick={onLoad}
          >
            {t(
              loadingMore
                ? "common.status.loading"
                : "tenant.metaCoexistence.more",
            )}
          </button>
        </div>
      ) : null}
      {moreError ? (
        <p className="audit-load-error" role="alert">
          {moreError}
        </p>
      ) : null}
    </>
  );
});
