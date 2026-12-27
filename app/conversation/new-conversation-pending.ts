import { useSyncExternalStore } from "react";
import {
  createStorageKey,
  readPending,
  startStorageKey,
} from "../../lib/start-conversation";

const EVENT = "wasalx:new-conversation-pending";
const store = () => sessionStorage;

/** Tells the Inbox notice that a kept reference was added or removed. */
export const notifyPending = () => window.dispatchEvent(new Event(EVENT));

function subscribe(listener: () => void) {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

/** Whether a new message or case of this person is still unconfirmed. */
export function useUnconfirmedStart(recoveryScope: string) {
  return useSyncExternalStore(
    subscribe,
    () =>
      readPending(store, startStorageKey(recoveryScope)) !== null ||
      readPending(store, createStorageKey(recoveryScope)) !== null,
    () => false,
  );
}
