"use client";

import { useEffect, useRef, useState } from "react";
import {
  inboxDraftStorageKey,
  parseInboxDrafts,
} from "../../lib/inbox-contract";

export type SendInDoubt = { ticketId: string; draftKey?: string } | null;

/**
 * Unsent text per conversation and mode ("42:reply", "42:note"). It survives a
 * reload in this tab only, and never outlives the session.
 */
export function useInboxDrafts(
  recoveryScope: string,
  sending: SendInDoubt,
  signingOut: boolean,
) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const storageKey = inboxDraftStorageKey(recoveryScope);
  const [readyKey, setReadyKey] = useState<string | null>(null);
  const restored = useRef<{
    key: string;
    value: Record<string, string>;
  } | null>(null);
  useEffect(() => {
    // The ref keeps the read across a development remount, whose cleanup has already forgotten the stored copy.
    if (restored.current?.key !== storageKey) {
      let value: Record<string, string> = {};
      try {
        value = parseInboxDrafts(sessionStorage.getItem(storageKey));
      } catch {
        /* Unavailable or malformed storage starts without a kept draft. */
      }
      restored.current = { key: storageKey, value };
    }
    const saved = restored.current.value;
    const timer = window.setTimeout(() => {
      setDrafts((current) => ({ ...saved, ...current }));
      setReadyKey(storageKey);
    }, 0);
    // Leaving the Inbox (after the unsaved-changes confirmation) discards its drafts; a reload never runs this cleanup.
    return () => {
      window.clearTimeout(timer);
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        /* Closing the tab still discards session storage. */
      }
    };
  }, [storageKey]);
  const ticketId = sending?.ticketId;
  const draftKey = sending?.draftKey;
  useEffect(() => {
    // Sign-out has already cleared the kept reply; text typed while it runs must not outlive the session.
    if (signingOut || readyKey !== storageKey) return;
    // An unconfirmed send is not kept: after a reload, its receipt check decides whether it was sent.
    // Recovered after a reload, the send no longer names its draft, so every new draft of that conversation waits; restored ones were never the sent text.
    const before = restored.current?.value ?? {};
    const waits = (key: string, value: string) =>
      Boolean(
        ticketId &&
        (draftKey
          ? key === draftKey
          : key.startsWith(`${ticketId}:`) && before[key] !== value),
      );
    const kept = Object.entries(drafts).filter(
      ([key, value]) => value.trim() && !waits(key, value),
    );
    try {
      if (kept.length)
        sessionStorage.setItem(
          storageKey,
          JSON.stringify(Object.fromEntries(kept)),
        );
      else sessionStorage.removeItem(storageKey);
    } catch {
      /* The draft stays in memory when storage is unavailable or full. */
    }
  }, [drafts, readyKey, storageKey, ticketId, draftKey, signingOut]);
  return [drafts, setDrafts] as const;
}
