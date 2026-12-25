"use client";

import type { ThreadMarkerProps } from "./contracts";
import styles from "./ThreadMarker.module.css";

/** A line between messages: the day, where new messages start, or something that happened. */
export function ThreadMarker({ kind, children }: ThreadMarkerProps) {
  return (
    <p className={styles.marker} data-kind={kind}>
      <span>{children}</span>
    </p>
  );
}
