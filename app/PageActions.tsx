"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

export const PAGE_ACTIONS_ID = "page-actions";
const subscribe = () => () => {};

/** Puts a screen's buttons beside the page title in the shell. Use at most one primary button. */
export function PageActions({ children }: { children: ReactNode }) {
  const slot = useSyncExternalStore(
    subscribe,
    () => document.getElementById(PAGE_ACTIONS_ID),
    () => null,
  );
  return slot ? createPortal(children, slot) : null;
}
