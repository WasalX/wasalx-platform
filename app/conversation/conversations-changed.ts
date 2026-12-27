"use client";

import { useEffect, useRef } from "react";

const CHANGED = "wasalx:conversations-changed";

/** Call after a reply, an owner, team, tag or state change, or a new case, so the list shows it at once. */
export function notifyConversationsChanged() {
  window.dispatchEvent(new Event(CHANGED));
}

export function useConversationsChanged(refresh: () => void) {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  }, [refresh]);
  useEffect(() => {
    const run = () => latest.current();
    window.addEventListener(CHANGED, run);
    return () => window.removeEventListener(CHANGED, run);
  }, []);
}
