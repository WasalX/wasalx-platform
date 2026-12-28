"use client";

import {
  memo,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type ReactNode,
  type Ref,
} from "react";
import { flushSync } from "react-dom";
import styles from "./VirtualList.module.css";

/** Up to this many items, every row is rendered in normal flow. */
export const VIRTUAL_THRESHOLD = 40;
/** The viewport height assumed on the server and until the real one is measured. */
const ASSUMED_HEIGHT = 800;
/** A timeline follows its end while the reader is this close to it. */
const NEAR_END = 48;
const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export type RowKey = string | number;
export type RowAlign = "start" | "center" | "end" | "nearest";
type RowWindow = { start: number; end: number };

/**
 * Where every row is. A Fenwick tree over the row heights: finding a row by position, the position of a row and
 * a changed height each take O(log n), so scrolling 10,000 rows costs the same as scrolling 100.
 */
export class RowPositions {
  readonly count: number;
  readonly keys: readonly RowKey[];
  total = 0;
  private readonly heights: Float64Array;
  private readonly tree: Float64Array;
  private indexes: Map<RowKey, number> | null = null;

  constructor(keys: readonly RowKey[], heightOf: (index: number) => number) {
    this.keys = keys;
    this.count = keys.length;
    this.heights = new Float64Array(this.count);
    this.tree = new Float64Array(this.count + 1);
    for (let index = 0; index < this.count; index++) {
      const height = heightOf(index);
      this.heights[index] = height;
      this.total += height;
      const node = index + 1;
      this.tree[node]! += height;
      const parent = node + (node & -node);
      if (parent <= this.count) this.tree[parent]! += this.tree[node]!;
    }
  }

  height(index: number) {
    return this.heights[index] ?? 0;
  }

  /** The distance from the start of the list to the row. */
  offset(index: number) {
    let sum = 0;
    for (let node = Math.min(index, this.count); node > 0; node -= node & -node)
      sum += this.tree[node]!;
    return sum;
  }

  resize(index: number, height: number) {
    const change = height - this.height(index);
    this.heights[index] = height;
    this.total += change;
    for (let node = index + 1; node <= this.count; node += node & -node)
      this.tree[node]! += change;
  }

  /** The row at a distance from the start of the list, or the nearest row outside it. */
  indexAt(position: number) {
    let index = 0;
    let rest = position;
    for (
      let step = 2 ** Math.floor(Math.log2(Math.max(this.count, 1)));
      step >= 1;
      step /= 2
    ) {
      const next = index + step;
      if (next <= this.count && this.tree[next]! <= rest) {
        index = next;
        rest -= this.tree[next]!;
      }
    }
    return Math.max(0, Math.min(index, this.count - 1));
  }

  indexOf(key: RowKey, guess = -1) {
    if (this.keys[guess] === key) return guess;
    this.indexes ??= new Map(this.keys.map((each, index) => [each, index]));
    return this.indexes.get(key) ?? -1;
  }

  /** The rows to render: those in the viewport and `overscan` more on each side. `end` is exclusive. */
  window(top: number, height: number, overscan: number): RowWindow {
    if (!this.count) return { start: 0, end: 0 };
    return {
      start: Math.max(0, this.indexAt(top) - overscan),
      end: Math.min(this.count, this.indexAt(top + height) + 1 + overscan),
    };
  }

  /** The scroll position that shows a row, limited to positions the viewport can reach. */
  scrollTopFor(index: number, align: RowAlign, top: number, height: number) {
    const start = this.offset(index);
    const spare = height - this.height(index);
    let next = start;
    if (align === "center") next = start - spare / 2;
    else if (align === "end") next = start - spare;
    else if (align === "nearest")
      next = start < top || spare < 0 ? start : Math.max(top, start - spare);
    return Math.max(0, Math.min(next, this.total - height));
  }
}

/** The rendered rows in list order: the window, and the focused row with its neighbours so that focus and Tab keep working. */
export function renderedRows(
  { start, end }: RowWindow,
  active: number,
  count: number,
) {
  const rows = Array.from({ length: end - start }, (_, row) => start + row);
  if (active < 0) return rows;
  const pinned = [active - 1, active, active + 1].filter(
    (index) => index >= 0 && index < count && (index < start || index >= end),
  );
  return [
    ...pinned.filter((index) => index < start),
    ...rows,
    ...pinned.filter((index) => index >= end),
  ];
}

type View = {
  top: number;
  height: number;
  active: RowKey | null;
};

/** What the browser reports about one list. A new snapshot renders the list again. */
class ListStore {
  readonly heights = new Map<RowKey, number>();
  private readonly listeners = new Set<() => void>();
  private observer: ResizeObserver | null = null;
  private onResize = () => {};

  constructor(private view: View) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  readonly snapshot = () => this.view;

  update(change: Partial<View> = {}) {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }

  connect(onResize: () => void) {
    this.onResize = onResize;
    return () => {
      this.onResize = () => {};
    };
  }

  readonly observe = (element: Element) => {
    if (typeof ResizeObserver === "undefined") return;
    this.observer ??= new ResizeObserver(() => this.onResize());
    const { observer } = this;
    // Settling already measures a new row. Observing it a frame later keeps rows that a resize callback adds
    // out of that callback's own round, which the browser reports as a "ResizeObserver loop" error.
    const frame = requestAnimationFrame(() => observer.observe(element));
    return () => {
      cancelAnimationFrame(frame);
      observer.unobserve(element);
    };
  };
}

/** Fractional like the layout, except inside a scaled parent such as an opening dialog. */
function rowHeight(row: HTMLElement) {
  const { height } = row.getBoundingClientRect();
  return Math.abs(height - row.offsetHeight) < 1 ? height : row.offsetHeight;
}

function rowsIn(viewport: HTMLElement) {
  return [...(viewport.firstElementChild?.children ?? [])] as HTMLElement[];
}

function VirtualRowContent<T>({
  item,
  index,
  offset,
  height,
  setSize,
  observe,
  renderItem,
}: {
  item: T;
  index: number;
  /** null in normal flow. */
  offset: number | null;
  /** null when the content decides. */
  height: number | null;
  setSize: number | undefined;
  observe: (element: Element) => (() => void) | undefined;
  renderItem: (item: T, index: number) => ReactNode;
}) {
  const row = useRef<HTMLLIElement>(null);
  const measured = height === null;
  useLayoutEffect(
    () => (measured && row.current ? observe(row.current) : undefined),
    [measured, observe],
  );
  return (
    <li
      ref={row}
      className={`${styles.row}${offset === null ? "" : ` ${styles.placed}`}`}
      style={
        offset === null && height === null
          ? undefined
          : {
              insetBlockStart: offset ?? undefined,
              blockSize: height ?? undefined,
            }
      }
      data-row={index}
      aria-setsize={setSize}
      aria-posinset={setSize === undefined ? undefined : index + 1}
    >
      {renderItem(item, index)}
    </li>
  );
}
const VirtualRow = memo(VirtualRowContent) as typeof VirtualRowContent;

export type VirtualListHandle = {
  /** Shows a row and keeps it there while rows around it are measured, until the reader scrolls. */
  scrollToIndex: (index: number, align?: RowAlign) => void;
  scrollToEnd: () => void;
};

export type VirtualListProps<T> = {
  items: readonly T[];
  /** Keep `itemKey`, `renderItem` and a `rowHeight` function stable between renders. */
  itemKey: (item: T, index: number) => RowKey;
  renderItem: (item: T, index: number) => ReactNode;
  /** Pixels. An estimate until a row is measured, or the exact height with `fixedHeight`. */
  rowHeight: number | ((item: T, index: number) => number);
  fixedHeight?: boolean;
  /** The accessible name of the scrolling region. */
  label: string;
  /** A timeline: opens at its end and follows new items while the reader is there. */
  stickToEnd?: boolean;
  /** Arrow keys, Page Up, Page Down, Home and End move focus between rows, to the first control in each. */
  arrowKeys?: boolean;
  /** The size of the whole set when more items exist than are loaded; -1 when it is not known. */
  setSize?: number;
  overscan?: number;
  threshold?: number;
  /** Has to limit the height, unless the parent does. */
  className?: string;
  ref?: Ref<VirtualListHandle>;
};

/** A scrolling list that renders only the rows near the viewport, for lists that can reach thousands of items. */
export function VirtualList<T>({
  items,
  itemKey,
  renderItem,
  rowHeight: givenHeight,
  fixedHeight = false,
  label,
  stickToEnd = false,
  arrowKeys = false,
  setSize,
  overscan = 6,
  threshold = VIRTUAL_THRESHOLD,
  className,
  ref,
}: VirtualListProps<T>) {
  const viewport = useRef<HTMLDivElement>(null);
  const [store] = useState(
    () =>
      new ListStore({
        top: stickToEnd ? Infinity : 0,
        height: ASSUMED_HEIGHT,
        active: null,
      }),
  );
  const view = useSyncExternalStore(
    store.subscribe,
    store.snapshot,
    store.snapshot,
  );
  const positions = useMemo(() => {
    const keys = items.map(itemKey);
    return new RowPositions(keys, (index) => {
      const known = fixedHeight ? undefined : store.heights.get(keys[index]!);
      if (known !== undefined) return known;
      return typeof givenHeight === "number"
        ? givenHeight
        : givenHeight(items[index]!, index);
    });
  }, [items, itemKey, givenHeight, fixedHeight, store]);

  const virtual = items.length > threshold;
  const windowAt = (top: number, height: number) =>
    virtual
      ? positions.window(
          Math.max(0, Math.min(top, positions.total - height)),
          height,
          overscan,
        )
      : { start: 0, end: items.length };
  const shown = windowAt(view.top, view.height);
  const active = view.active === null ? -1 : positions.indexOf(view.active);

  const place = useRef<{
    /** The timeline follows its end. */
    following: boolean;
    /** The row asked for, held until the reader scrolls. */
    target: { key: RowKey; align: RowAlign } | null;
    /** The first visible row and where it was, so it stays put when rows above it change. */
    anchor: { key: RowKey; index: number; offset: number } | null;
    /** The last scroll position this list knows of; any other one is the reader's. */
    top: number;
  }>({ following: stickToEnd, target: null, anchor: null, top: 0 });

  const remember = (top: number) => {
    place.current.top = top;
    // At the very start of a plain list, new first items are shown instead of pushed out of view.
    if (!positions.count || (top <= 0 && !stickToEnd)) {
      place.current.anchor = null;
      return;
    }
    const index = positions.indexAt(top);
    place.current.anchor = {
      key: positions.keys[index]!,
      index,
      offset: positions.offset(index),
    };
  };

  /** Measures the rendered rows, then puts the viewport where it belongs. */
  const settle = () => {
    const element = viewport.current;
    if (!element) return;
    if (!fixedHeight) {
      let changed = false;
      for (const row of rowsIn(element)) {
        const index = Number(row.dataset.row);
        const height = rowHeight(row);
        const key = positions.keys[index];
        // A hidden list has no heights to learn.
        if (key === undefined || !element.clientHeight) continue;
        store.heights.set(key, height);
        if (Math.abs(height - positions.height(index)) < 0.01) continue;
        positions.resize(index, height);
        changed = true;
      }
      // The rows have to move first; this runs again after they did.
      if (changed) {
        store.update({ height: element.clientHeight });
        return;
      }
    }
    const { following, target, anchor } = place.current;
    const height = element.clientHeight;
    const now = element.scrollTop;
    let top = now;
    const index = target ? positions.indexOf(target.key) : -1;
    if (target && index >= 0)
      top = positions.scrollTopFor(index, target.align, now, height);
    else if (following) top = element.scrollHeight - height;
    else if (anchor) {
      const moved = positions.indexOf(anchor.key, anchor.index);
      if (moved >= 0) top = now + positions.offset(moved) - anchor.offset;
    }
    if (Math.abs(top - now) >= 0.5) element.scrollTop = top;
    remember(element.scrollTop);
    const next = windowAt(element.scrollTop, height);
    if (
      height !== view.height ||
      next.start !== shown.start ||
      next.end !== shown.end
    )
      store.update({ top: element.scrollTop, height });
  };
  const settleLatest = useEffectEvent(settle);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const disconnect = store.connect(() => settleLatest());
    const unobserve = store.observe(element);
    return () => {
      disconnect();
      unobserve?.();
    };
  }, [store]);

  useLayoutEffect(() => {
    settleLatest();
  }, [positions, view, virtual]);

  // Heights of items that left the list are dropped once they outnumber the list.
  useEffect(() => {
    if (store.heights.size <= positions.count * 2 + VIRTUAL_THRESHOLD) return;
    for (const key of store.heights.keys())
      if (positions.indexOf(key) < 0) store.heights.delete(key);
  }, [positions, store]);

  // Focus stays in the list when the item that had it is removed.
  const lostFocus = view.active !== null && active < 0;
  useLayoutEffect(() => {
    if (!lostFocus) return;
    if (document.activeElement === document.body)
      viewport.current?.focus({ preventScroll: true });
    store.update({ active: null });
  }, [lostFocus, store]);

  const onScroll = () => {
    const element = viewport.current;
    if (!element) return;
    const top = element.scrollTop;
    const { clientHeight: height } = element;
    if (Math.abs(top - place.current.top) > 1) place.current.target = null;
    place.current.following =
      stickToEnd && element.scrollHeight - top - height <= NEAR_END;
    if (place.current.following) place.current.target = null;
    remember(top);
    const next = windowAt(top, height);
    if (next.start !== shown.start || next.end !== shown.end)
      store.update({ top, height });
  };

  const show = (index: number, align: RowAlign) => {
    const key = positions.keys[index];
    if (key === undefined) return;
    place.current.target = { key, align };
    place.current.following = false;
    store.update();
  };

  useImperativeHandle(ref, () => ({
    scrollToIndex: (index, align = "start") => show(index, align),
    scrollToEnd: () => {
      if (stickToEnd) {
        place.current.target = null;
        place.current.following = true;
        store.update();
      } else show(positions.count - 1, "end");
    },
  }));

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const element = viewport.current;
    const from = event.target;
    if (
      !element ||
      !(from instanceof HTMLElement) ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      from.isContentEditable ||
      from.matches("input, select, textarea")
    )
      return;
    const row = rowsIn(element).find((each) => each.contains(from));
    if (!row) return;
    const index = Number(row.dataset.row);
    const page = Math.max(
      1,
      positions.indexAt(place.current.top + element.clientHeight) -
        positions.indexAt(place.current.top),
    );
    const next = {
      ArrowDown: index + 1,
      ArrowUp: index - 1,
      PageDown: index + page,
      PageUp: index - page,
      Home: 0,
      End: positions.count - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const to = Math.max(0, Math.min(next, positions.count - 1));
    if (to === index) return;
    // The row may be far outside the window: render it first, then move focus.
    flushSync(() => store.update({ active: positions.keys[to]! }));
    rowsIn(element)
      .find((each) => Number(each.dataset.row) === to)
      ?.querySelector<HTMLElement>(FOCUSABLE)
      ?.focus({ preventScroll: true });
    show(to, "nearest");
  });
  useEffect(() => {
    const element = viewport.current;
    if (!element || !arrowKeys) return;
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    element.addEventListener("keydown", listener);
    return () => element.removeEventListener("keydown", listener);
  }, [arrowKeys]);

  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    const row = rowsIn(event.currentTarget).find((each) =>
      each.contains(event.target),
    );
    const key = row ? positions.keys[Number(row.dataset.row)]! : null;
    if (key !== view.active) store.update({ active: key });
  };
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    // Switching to another window keeps the focused element.
    if (
      event.target !== document.activeElement &&
      !event.currentTarget.contains(event.relatedTarget)
    )
      store.update({ active: null });
  };

  return (
    <div
      ref={viewport}
      className={`${styles.viewport}${className ? ` ${className}` : ""}`}
      role="region"
      aria-label={label}
      tabIndex={0}
      onScroll={onScroll}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <ul
        role="list"
        className={styles.content}
        style={virtual ? { blockSize: positions.total } : undefined}
      >
        {renderedRows(shown, virtual ? active : -1, items.length).map(
          (index) => (
            <VirtualRow
              key={positions.keys[index]}
              item={items[index]!}
              index={index}
              offset={virtual ? positions.offset(index) : null}
              height={fixedHeight ? positions.height(index) : null}
              setSize={virtual ? (setSize ?? items.length) : undefined}
              observe={store.observe}
              renderItem={renderItem}
            />
          ),
        )}
      </ul>
    </div>
  );
}
