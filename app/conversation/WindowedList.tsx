"use client";

import { useMemo, type ReactNode } from "react";
import { placeProps, spaceProps, useVirtualWindow } from "./virtual-window";

/** A list of simple rows in a scrolling page; only the rows near the screen are in the page. */
export function WindowedList<Item>({
  className,
  items,
  keyOf,
  row,
  rowHeight,
}: {
  className?: string;
  /** Keep the same array until the rows change. */
  items: readonly Item[];
  /** Define it outside the component. */
  keyOf: (item: Item, index: number) => string;
  row: (item: Item) => ReactNode;
  /** The usual height of a row. */
  rowHeight: number;
}) {
  const keys = useMemo(() => items.map(keyOf), [items, keyOf]);
  const { list, slots, windowed } = useVirtualWindow({
    keys,
    estimate: () => rowHeight,
  });
  return (
    <ul className={className} data-windowed={windowed || undefined} ref={list}>
      {slots.map(({ key, index, space }) =>
        space === null ? (
          <li key={key} {...placeProps(windowed, index, items.length)}>
            {row(items[index]!)}
          </li>
        ) : (
          <li key={key} {...spaceProps(space)} />
        ),
      )}
    </ul>
  );
}
