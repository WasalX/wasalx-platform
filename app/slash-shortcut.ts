"use client";

import { useSyncExternalStore } from "react";

const KEY = "wasalx.slash-shortcut";
const CHANGED = "wasalx:slash-shortcut";

/** "/" moves to the search of a list. People who dictate can turn a one-key shortcut off (WCAG 2.1.4). */
export function slashShortcutOn() {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export function setSlashShortcut(on: boolean) {
  try {
    if (on) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, "off");
  } catch {
    /* Without storage the shortcut stays on. */
  }
  window.dispatchEvent(new Event(CHANGED));
}

function subscribe(notify: () => void) {
  window.addEventListener(CHANGED, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(CHANGED, notify);
    window.removeEventListener("storage", notify);
  };
}

export function useSlashShortcut() {
  return useSyncExternalStore(subscribe, slashShortcutOn, () => true);
}
