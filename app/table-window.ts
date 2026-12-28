"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";

// Lists up to this size stay fully mounted, so find-in-page and row semantics stay native.
// It covers two full 200-row pages, because Team shows members and open invitations in one table.
export const DEFAULT_TABLE_WINDOW_THRESHOLD = 500;
export const DEFAULT_TABLE_WINDOW_OVERSCAN = 8;
export const DEFAULT_TABLE_ROW_HEIGHT = 60;
export const DEFAULT_VIEWPORT_HEIGHT = 900;
export const MOBILE_STACKED_BREAKPOINT = 760;

export interface TableWindowComputationInput {
  count: number;
  rowHeight: number;
  overscan?: number;
  threshold?: number;
  scrollTop: number;
  viewportHeight: number;
  headerRows?: number;
}

export interface TableWindowRange {
  startIndex: number;
  endIndex: number;
  topHeight: number;
  bottomHeight: number;
  totalHeight: number;
  virtualized: boolean;
  visibleCount: number;
  ariaRowCount: number | undefined;
}

export interface UseTableWindowOptions {
  count: number;
  rowHeight?: number;
  mobileRowHeight?: number;
  overscan?: number;
  threshold?: number;
  headerRows?: number;
}

export interface TableWindowResult<
  T extends HTMLElement = HTMLElement,
> extends TableWindowRange {
  bindContainer: (node: T | null) => void;
  rowIndex: (index: number) => number | undefined;
}

export interface AbortableRequestHandle {
  token: number;
  signal: AbortSignal;
  isCurrent: () => boolean;
}

export interface AbortableRequestFence {
  begin: () => AbortableRequestHandle;
  invalidate: () => void;
  isCurrent: (token: number) => boolean;
}

export function computeTableWindow({
  count,
  rowHeight,
  overscan = DEFAULT_TABLE_WINDOW_OVERSCAN,
  threshold = DEFAULT_TABLE_WINDOW_THRESHOLD,
  scrollTop,
  viewportHeight,
  headerRows = 1,
}: TableWindowComputationInput): TableWindowRange {
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const safeRowHeight =
    Number.isFinite(rowHeight) && rowHeight > 0
      ? rowHeight
      : DEFAULT_TABLE_ROW_HEIGHT;
  const safeThreshold = Number.isFinite(threshold)
    ? Math.max(0, Math.floor(threshold))
    : DEFAULT_TABLE_WINDOW_THRESHOLD;
  const safeOverscan = Number.isFinite(overscan)
    ? Math.max(0, Math.floor(overscan))
    : DEFAULT_TABLE_WINDOW_OVERSCAN;
  const safeViewport =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : DEFAULT_VIEWPORT_HEIGHT;
  const safeScrollTop =
    Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
  const totalHeight = safeCount * safeRowHeight;

  if (safeCount <= safeThreshold) {
    return {
      startIndex: 0,
      endIndex: safeCount,
      topHeight: 0,
      bottomHeight: 0,
      totalHeight,
      virtualized: false,
      visibleCount: safeCount,
      ariaRowCount: undefined,
    };
  }

  const visibleRows = Math.max(1, Math.ceil(safeViewport / safeRowHeight));
  const maxStart = Math.max(0, safeCount - visibleRows);
  const firstVisible = Math.min(
    maxStart,
    Math.floor(safeScrollTop / safeRowHeight),
  );
  const startIndex = Math.max(0, firstVisible - safeOverscan);
  const endIndex = Math.min(
    safeCount,
    firstVisible + visibleRows + safeOverscan,
  );
  const topHeight = startIndex * safeRowHeight;
  const bottomHeight = Math.max(0, (safeCount - endIndex) * safeRowHeight);

  return {
    startIndex,
    endIndex,
    topHeight,
    bottomHeight,
    totalHeight,
    virtualized: true,
    visibleCount: endIndex - startIndex,
    ariaRowCount: safeCount + Math.max(0, Math.floor(headerRows)),
  };
}

export function ariaRowIndex(
  index: number,
  virtualized: boolean,
  headerRows = 1,
): number | undefined {
  return virtualized
    ? index + Math.max(0, Math.floor(headerRows)) + 1
    : undefined;
}

export function spacerRowStyle(height: number): CSSProperties {
  return {
    height,
    padding: 0,
    margin: 0,
    border: 0,
    background: "transparent",
    pointerEvents: "none",
  };
}

export function spacerCellStyle(height: number): CSSProperties {
  return {
    height,
    padding: 0,
    border: 0,
    lineHeight: 0,
    fontSize: 0,
  };
}

export function spacerItemStyle(height: number): CSSProperties {
  return {
    height,
    padding: 0,
    margin: 0,
    border: 0,
    listStyle: "none",
    pointerEvents: "none",
    display: "block",
  };
}

export function createAbortableRequestFence(): AbortableRequestFence {
  let sequence = 0;
  let active: AbortController | null = null;
  return {
    begin() {
      sequence += 1;
      active?.abort();
      const controller = new AbortController();
      active = controller;
      const token = sequence;
      return {
        token,
        signal: controller.signal,
        isCurrent: () => !controller.signal.aborted && sequence === token,
      };
    },
    invalidate() {
      sequence += 1;
      active?.abort();
      active = null;
    },
    isCurrent(token: number) {
      return sequence === token;
    },
  };
}

export interface DebouncedController<T> {
  schedule: (value: T, onFlush: (value: T) => void) => void;
  cancel: () => void;
  pending: () => boolean;
}

export function createDebouncedController<T>(
  delayMs = 120,
  timers: {
    setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  } = {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle),
  },
): DebouncedController<T> {
  let handle: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(value, onFlush) {
      if (handle !== null) {
        timers.clearTimeout(handle);
        handle = null;
      }
      const effectiveDelay =
        typeof value === "string" && value.length === 0
          ? 0
          : Math.max(0, delayMs);
      handle = timers.setTimeout(() => {
        handle = null;
        onFlush(value);
      }, effectiveDelay);
    },
    cancel() {
      if (handle !== null) {
        timers.clearTimeout(handle);
        handle = null;
      }
    },
    pending() {
      return handle !== null;
    },
  };
}

export function useDebouncedValue<T>(value: T, delayMs = 120): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const controller = createDebouncedController<T>(delayMs);
    controller.schedule(value, setDebounced);
    return () => controller.cancel();
  }, [delayMs, value]);
  return debounced;
}

function findVerticalScrollParent(
  element: HTMLElement | null,
): HTMLElement | null {
  if (!element || typeof window === "undefined") return null;
  let current = element.parentElement;
  while (
    current &&
    current !== document.body &&
    current !== document.documentElement
  ) {
    const overflowY = window.getComputedStyle(current).overflowY;
    if (
      overflowY === "auto" ||
      overflowY === "scroll" ||
      overflowY === "overlay"
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

export function useTableWindow<T extends HTMLElement = HTMLTableElement>({
  count,
  rowHeight = DEFAULT_TABLE_ROW_HEIGHT,
  mobileRowHeight,
  overscan = DEFAULT_TABLE_WINDOW_OVERSCAN,
  threshold = DEFAULT_TABLE_WINDOW_THRESHOLD,
  headerRows = 1,
}: UseTableWindowOptions): TableWindowResult<T> {
  const [container, setContainer] = useState<T | null>(null);
  const shouldVirtualize = count > threshold;
  const [metrics, setMetrics] = useState(() => ({
    scrollTop: 0,
    viewportHeight: DEFAULT_VIEWPORT_HEIGHT,
    mobile: false,
  }));

  useEffect(() => {
    if (!shouldVirtualize || !container || typeof window === "undefined")
      return;
    const scrollParent = findVerticalScrollParent(container);
    let rafId: number | null = null;

    const measure = () => {
      rafId = null;
      const mobile = window.innerWidth <= MOBILE_STACKED_BREAKPOINT;
      const activeRowHeight = Math.max(
        1,
        mobile && mobileRowHeight ? mobileRowHeight : rowHeight,
      );
      const rect = container.getBoundingClientRect();
      const viewportHeight =
        scrollParent && scrollParent.clientHeight > 0
          ? scrollParent.clientHeight
          : window.innerHeight || DEFAULT_VIEWPORT_HEIGHT;
      const parentTop = scrollParent
        ? scrollParent.getBoundingClientRect().top
        : 0;
      const rawScrollTop = Math.max(0, parentTop - rect.top);
      // Quantize to row steps so intra-row scroll pixels never trigger React re-renders.
      const quantizedScrollTop =
        Math.floor(rawScrollTop / activeRowHeight) * activeRowHeight;
      const quantizedViewport =
        Math.ceil(viewportHeight / activeRowHeight) * activeRowHeight;

      setMetrics((previous) =>
        previous.scrollTop === quantizedScrollTop &&
        previous.viewportHeight === quantizedViewport &&
        previous.mobile === mobile
          ? previous
          : {
              scrollTop: quantizedScrollTop,
              viewportHeight: quantizedViewport,
              mobile,
            },
      );
    };

    const scheduleMeasure = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(measure);
    };

    rafId = window.requestAnimationFrame(measure);
    scrollParent?.addEventListener("scroll", scheduleMeasure, {
      passive: true,
    });
    window.addEventListener("scroll", scheduleMeasure, { passive: true });
    window.addEventListener("resize", scheduleMeasure, { passive: true });

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      scrollParent?.removeEventListener("scroll", scheduleMeasure);
      window.removeEventListener("scroll", scheduleMeasure);
      window.removeEventListener("resize", scheduleMeasure);
    };
  }, [container, mobileRowHeight, rowHeight, shouldVirtualize]);

  const effectiveRowHeight =
    metrics.mobile && mobileRowHeight ? mobileRowHeight : rowHeight;

  const range = useMemo(
    () =>
      computeTableWindow({
        count,
        rowHeight: effectiveRowHeight,
        overscan,
        threshold,
        scrollTop: shouldVirtualize ? metrics.scrollTop : 0,
        viewportHeight: metrics.viewportHeight,
        headerRows,
      }),
    [
      count,
      effectiveRowHeight,
      headerRows,
      metrics.scrollTop,
      metrics.viewportHeight,
      overscan,
      shouldVirtualize,
      threshold,
    ],
  );

  const rowIndex = useCallback(
    (index: number) => ariaRowIndex(index, range.virtualized, headerRows),
    [headerRows, range.virtualized],
  );

  return {
    bindContainer: setContainer,
    ...range,
    rowIndex,
  };
}

/**
 * Renders a very long list in steps: the next rows appear as the end marker scrolls near.
 * A list up to the shared threshold stays whole, like the windowed tables.
 */
export function useIncrementalWindow(
  count: number,
  step = DEFAULT_TABLE_WINDOW_THRESHOLD,
) {
  const [limit, setLimit] = useState(step);
  const [end, bindEnd] = useState<HTMLElement | null>(null);
  const hasMore = count > limit;
  useEffect(() => {
    if (!hasMore || !end) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting))
          setLimit((current) => current + step);
      },
      { rootMargin: "240px" },
    );
    observer.observe(end);
    return () => observer.disconnect();
    // A new limit observes again, so a marker that is still in view keeps adding rows.
  }, [end, hasMore, limit, step]);
  return { limit, hasMore, bindEnd };
}
