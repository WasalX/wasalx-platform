"use client";

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { RowPositions, VIRTUAL_THRESHOLD } from "../VirtualList";

/**
 * Keeps only the rows near the screen in the page, so a list of ten thousand rows costs as much as one of thirty.
 * VirtualList does this for a list that is its own scrolling box. This is for lists that share the box with other
 * things, such as "Earlier messages" above a chat and the closed card below it, or that must keep certain rows.
 * Lists up to VIRTUAL_THRESHOLD are drawn whole and their scroll position is never touched.
 */
const FIRST_ROWS = 30;
/** Rows above and below the screen, in pixels; photos also start to load this far away. */
const MARGIN = 400;
/** A new range is drawn only after half of the margin is used up. */
const SLACK = MARGIN / 2;

export type RowRange = {
  keys: readonly string[];
  start: number;
  end: number;
  /** Rows outside the range that must stay: they hold the focus or play a sound. */
  held: readonly string[];
};
/** A row, or the empty space that stands for the rows left out. */
export type RowSlot =
  | { key: string; index: number; space: null }
  | { key: string; index: -1; space: number };

/** Where every row stands, from measured heights and an estimate for rows not drawn yet. */
export class RowLayout {
  keys: readonly string[] = [];
  #estimate: (index: number) => number = () => 0;
  #heights = new Map<string, number>();
  #rows = new RowPositions([], () => 0);

  use(keys: readonly string[], estimate: (index: number) => number) {
    if (keys === this.keys) return;
    this.keys = keys;
    this.#estimate = estimate;
    this.#place();
  }

  #place() {
    this.#rows = new RowPositions(
      this.keys,
      (index) => this.#heights.get(this.keys[index]!) ?? this.#estimate(index),
    );
  }

  position(key: string) {
    return this.#rows.indexOf(key);
  }

  /** The top of a row; the length of the list gives the whole height. */
  top(index: number) {
    return this.#rows.offset(index);
  }

  /** The row that covers this height, or the nearest one. */
  at(height: number) {
    return this.#rows.indexAt(height);
  }

  measure(key: string, height: number) {
    this.#heights.set(key, height);
    const index = this.position(key);
    if (index >= 0) this.#rows.resize(index, height);
  }

  /** Another width breaks the lines elsewhere, so no height holds. */
  forget() {
    this.#heights.clear();
    this.#place();
  }
}

/** The rows to draw for a screen that starts `top` pixels below the start of the list. */
export function rowsInView(layout: RowLayout, top: number, height: number) {
  return {
    start: layout.at(top - MARGIN),
    end: Math.min(layout.keys.length, layout.at(top + height + MARGIN) + 1),
  };
}

export function rowSlots(
  layout: RowLayout,
  range: RowRange,
  pinned: readonly string[] = [],
): RowSlot[] {
  const shown = new Set<number>();
  for (let index = range.start; index < range.end; index++) shown.add(index);
  for (const key of [...range.held, ...pinned]) {
    const index = layout.position(key);
    if (index >= 0) shown.add(index);
  }
  const slots: RowSlot[] = [];
  let next = 0;
  // Each space is named after the row below it, so the browser never has to move a row around it.
  const space = (until: number, name: string) => {
    if (until > next)
      slots.push({
        key: `space:${name}`,
        index: -1,
        space: layout.top(until) - layout.top(next),
      });
  };
  for (const index of [...shown].sort((a, b) => a - b)) {
    const key = layout.keys[index]!;
    space(index, key);
    slots.push({ key, index, space: null });
    next = index + 1;
  }
  space(layout.keys.length, "end");
  return slots;
}

/** How far most of these rows moved in the new list, or null when none is left. */
function commonShift(
  rows: readonly { key: string; index: number }[],
  position: (key: string) => number,
) {
  const votes = new Map<number, number>();
  for (const { key, index } of rows) {
    const now = position(key);
    if (now >= 0) votes.set(now - index, (votes.get(now - index) ?? 0) + 1);
  }
  let best: number | null = null;
  for (const [shift, count] of votes)
    if (best === null || count > votes.get(best)!) best = shift;
  return best;
}

export function firstRange(
  keys: readonly string[],
  opensAt: "start" | "end",
): RowRange {
  if (keys.length <= VIRTUAL_THRESHOLD)
    return { keys, start: 0, end: keys.length, held: [] };
  const start = opensAt === "end" ? keys.length - FIRST_ROWS : 0;
  return { keys, start, end: start + FIRST_ROWS, held: [] };
}

/** The same rows in a list that changed: earlier rows were added, or a row moved to the top. */
export function moveRange(
  range: RowRange,
  layout: RowLayout,
  opensAt: "start" | "end",
): RowRange {
  const { keys } = layout;
  if (keys.length <= VIRTUAL_THRESHOLD) return firstRange(keys, opensAt);
  const rows = [];
  for (let index = range.start; index < range.end; index++)
    rows.push({ key: range.keys[index]!, index });
  const shift = commonShift(rows, (key) => layout.position(key));
  if (shift === null) return firstRange(keys, opensAt);
  // A list that shows its end also shows what was just added there.
  const end =
    range.end === range.keys.length
      ? keys.length
      : Math.min(keys.length, range.end + shift);
  return {
    keys,
    start: Math.max(0, range.start + shift, end - VIRTUAL_THRESHOLD),
    end,
    held: range.held,
  };
}

/** The nearest box around the list that scrolls. */
function scrollBox(list: HTMLElement) {
  for (let box = list.parentElement; box; box = box.parentElement)
    if (/auto|scroll/u.test(getComputedStyle(box).overflowY)) return box;
  return null;
}

type Drawn = {
  range: RowRange;
  slots: readonly RowSlot[];
  windowed: boolean;
  opensAt: "start" | "end";
  follow?: RefObject<boolean>;
};

/** The part that lives in the page: it measures rows, keeps the reading place, and asks for other rows. */
export class RowWindow {
  readonly layout = new RowLayout();
  #change: (range: RowRange) => void;
  #list: HTMLElement | null = null;
  #box: HTMLElement | null = null;
  #width = 0;
  #sizes: ResizeObserver | null = null;
  #known = new WeakMap<Element, string>();
  #drawn: Drawn | null = null;
  /** Rows on screen and how far below its top edge they stand; the focused one first. */
  #places: { key: string; index: number; top: number }[] = [];
  /** The scroll position at that moment; null while the list is hidden, because a browser may reset it then. */
  #placedAt: number | null = null;
  /**
   * The person scrolled up from the end, but the browser has not sent the scroll event yet, so `follow` still says to
   * stay there. A press on "Earlier messages" that first scrolls to the button draws the list in this moment.
   */
  #leftEnd = false;
  /** A row that was asked for and takes the focus next. */
  #wanted: string | null = null;

  constructor(change: (range: RowRange) => void) {
    this.#change = change;
  }

  attach(list: HTMLElement) {
    const box = scrollBox(list);
    if (!box) return;
    this.#list = list;
    this.#box = box;
    this.#width = box.clientWidth;
    this.#sizes = new ResizeObserver((entries) => this.#resized(entries));
    this.#sizes.observe(box);
    // Browsers send one scroll event per frame, before they paint it.
    box.addEventListener("scroll", this.#scrolled, { passive: true });
    return () => {
      box.removeEventListener("scroll", this.#scrolled);
      box.style.removeProperty("overflow-anchor");
      this.#sizes?.disconnect();
      this.#known = new WeakMap();
      this.#list = this.#box = this.#sizes = null;
    };
  }

  /** Runs after every drawing and before the browser paints it. */
  commit(drawn: Drawn) {
    this.#drawn = drawn;
    if (!this.#box) return;
    // Two hands on the scroll position would move it twice.
    if (drawn.windowed) this.#box.style.setProperty("overflow-anchor", "none");
    else this.#box.style.removeProperty("overflow-anchor");
    this.#settle();
  }

  /** Call after setting the scroll position by hand, so no empty frame is painted. */
  sync() {
    this.#remember();
    this.#cover(false);
  }

  /** The element of a row, drawn first when it is out of sight. Not for use inside an effect. */
  reveal(key: string) {
    const there = this.#element(key);
    if (there || !this.#drawn || this.layout.position(key) < 0) return there;
    const { range } = this.#drawn;
    this.#wanted = key;
    flushSync(() => this.#change({ ...range, held: [...range.held, key] }));
    return this.#element(key);
  }

  #element(key: string) {
    const at = this.#drawn?.slots.findIndex((slot) => slot.key === key) ?? -1;
    return at < 0
      ? null
      : ((this.#list?.children[at] as HTMLElement | undefined) ?? null);
  }

  #scrolled = () => {
    if (!this.#box?.clientHeight) return;
    this.#leftEnd = false;
    this.#remember();
    // Nothing but empty space on screen, such as after a jump: draw it in this frame.
    this.#cover(!this.#places.length);
    this.#wanted = null;
  };

  #resized(entries: readonly ResizeObserverEntry[]) {
    // A hidden list has no heights; it is measured again when it returns.
    if (!this.#box?.clientHeight) {
      this.#placedAt = null;
      this.#leftEnd = false;
      return;
    }
    if (this.#box.clientWidth !== this.#width) {
      this.#width = this.#box.clientWidth;
      this.layout.forget();
      this.#known = new WeakMap();
      this.#measure();
      // The spaces need their new heights before the reading place can be found again.
      if (this.#drawn?.windowed) this.#change({ ...this.#drawn.range });
      return;
    }
    for (const { target } of entries) {
      const key = this.#known.get(target);
      if (!target.isConnected) this.#sizes?.unobserve(target);
      else if (key !== undefined)
        this.layout.measure(key, target.getBoundingClientRect().height);
    }
    this.#settle();
  }

  /** Measures rows that are new in the page; the observer reports every later change. */
  #measure() {
    this.#drawn?.slots.forEach(({ key, space }, at) => {
      const row = this.#list?.children[at];
      if (space !== null || !row || this.#known.get(row) === key) return;
      this.#known.set(row, key);
      this.#sizes?.observe(row);
      this.layout.measure(key, row.getBoundingClientRect().height);
    });
  }

  #settle() {
    if (!this.#box?.clientHeight || !this.#drawn) return;
    const { windowed, follow } = this.#drawn;
    this.#measure();
    if (windowed) {
      if (follow?.current && this.#scrolledBy() < -1 && !this.#atEnd())
        this.#leftEnd = true;
      if (follow?.current && !this.#leftEnd)
        this.#box.scrollTop = this.#box.scrollHeight;
      else this.#restore();
      this.#cover(false);
    }
    this.#remember();
  }

  /** How far the box scrolled since the rows were last seen. */
  #scrolledBy() {
    return this.#placedAt === null ? 0 : this.#box!.scrollTop - this.#placedAt;
  }

  #atEnd() {
    const { clientHeight, scrollHeight, scrollTop } = this.#box!;
    return scrollTop >= scrollHeight - clientHeight - 1;
  }

  #remember() {
    const box = this.#box;
    if (!box || !this.#list || !this.#drawn) return;
    const { top, bottom } = box.getBoundingClientRect();
    const focused = document.activeElement;
    this.#placedAt = box.scrollTop;
    this.#places = [];
    this.#drawn.slots.forEach(({ key, index, space }, at) => {
      const row = this.#list!.children[at];
      if (space !== null || !row) return;
      const place = row.getBoundingClientRect();
      if (place.bottom <= top || place.top >= bottom) return;
      const entry = { key, index, top: place.top - top };
      if (row.contains(focused)) this.#places.unshift(entry);
      else this.#places.push(entry);
    });
  }

  /** Puts the row being read back where it was, whatever was added or measured above it. */
  #restore() {
    const box = this.#box!;
    // At its very top a list shows what is new instead.
    if (this.#drawn!.opensAt === "start" && box.scrollTop <= 0) return;
    const shift = commonShift(this.#places, (key) => this.layout.position(key));
    const place = this.#places.find(
      ({ key, index }) =>
        this.layout.position(key) - index === shift && this.#element(key),
    );
    if (!place) return;
    // The person may have scrolled since; that part stays. A list that became shorter also moves up, by itself.
    const scrolled = this.#scrolledBy();
    const cut = scrolled < 0 && this.#atEnd();
    const wanted = place.top - (cut ? 0 : scrolled);
    const moved =
      this.#element(place.key)!.getBoundingClientRect().top -
      box.getBoundingClientRect().top -
      wanted;
    if (Math.abs(moved) > 0.5) box.scrollTop += moved;
  }

  #cover(now: boolean) {
    const { range, windowed } = this.#drawn ?? {};
    const box = this.#box;
    if (!windowed || !range || !box?.clientHeight) return;
    const top =
      box.getBoundingClientRect().top - this.#list!.getBoundingClientRect().top;
    if (
      this.layout.at(top - SLACK) >= range.start &&
      this.layout.at(top + box.clientHeight + SLACK) < range.end
    )
      return;
    const next = rowsInView(this.layout, top, box.clientHeight);
    if (next.start === range.start && next.end === range.end) return;
    const change = () =>
      this.#change({ keys: range.keys, ...next, held: this.#held() });
    if (now) flushSync(change);
    else change();
  }

  #held() {
    const held = this.#wanted === null ? [] : [this.#wanted];
    this.#drawn!.slots.forEach(({ key, space }, at) => {
      const row = this.#list!.children[at];
      if (space !== null || !row) return;
      const playing = [
        ...row.querySelectorAll<HTMLMediaElement>("audio, video"),
      ].some((media) => !media.paused);
      if (playing || row.contains(document.activeElement)) held.push(key);
    });
    return held;
  }
}

/**
 * Put `list` on the <ul> or <ol>, and draw one <li> for each slot before anything else in it. `keys` must stay the
 * same array until the rows change.
 */
export function useVirtualWindow({
  keys,
  estimate,
  opensAt = "start",
  follow,
  pinned,
}: {
  keys: readonly string[];
  /** The likely height of a row that was never drawn. */
  estimate: (index: number) => number;
  opensAt?: "start" | "end";
  /** While true the list stays at its end. */
  follow?: RefObject<boolean>;
  /** Rows that other code must always find in the page. */
  pinned?: readonly string[];
}) {
  const list = useRef<HTMLElement>(null);
  const [range, setRange] = useState(() => firstRange(keys, opensAt));
  const [rows] = useState(() => new RowWindow(setRange));
  const windowed = keys.length > VIRTUAL_THRESHOLD;
  rows.layout.use(keys, estimate);
  let drawn = range;
  if (range.keys !== keys) {
    drawn = moveRange(range, rows.layout, opensAt);
    setRange(drawn);
  }
  const slots = rowSlots(rows.layout, drawn, pinned);
  useLayoutEffect(
    () => (list.current ? rows.attach(list.current) : undefined),
    [rows],
  );
  useLayoutEffect(() => {
    rows.commit({ range: drawn, slots, windowed, opensAt, follow });
  });
  const attach = useCallback((element: HTMLElement | null) => {
    list.current = element;
  }, []);
  return {
    list: attach,
    slots,
    windowed,
    reveal: useCallback((key: string) => rows.reveal(key), [rows]),
    sync: useCallback(() => rows.sync(), [rows]),
  };
}

/** For the <li> that stands for rows left out. */
export const spaceProps = (space: number) =>
  ({
    "aria-hidden": true,
    style: { blockSize: space, border: 0, padding: 0 },
  }) as const;

/** Tells screen readers where a row stands when its neighbours are not in the page. */
export const placeProps = (windowed: boolean, index: number, count: number) =>
  windowed ? { "aria-posinset": index + 1, "aria-setsize": count } : undefined;
