import { useState, useSyncExternalStore } from "react";
import { createConversationSaver } from "./conversation-save";

/** One saver per mounted conversation; key the component by the conversation. */
export function useConversationSave<Input, Result>({
  recoveryScope,
  ...options
}: Omit<
  Parameters<typeof createConversationSaver<Input, Result>>[0],
  "storage" | "storageKey"
> & { recoveryScope?: string }) {
  const [saver] = useState(() =>
    createConversationSaver<Input, Result>({
      ...options,
      storage: typeof sessionStorage === "undefined" ? null : sessionStorage,
      storageKey: recoveryScope
        ? `wasalx:${options.operation.toLowerCase()}:${recoveryScope}:${options.ticketId}`
        : null,
    }),
  );
  return {
    ...useSyncExternalStore(saver.subscribe, saver.read, saver.read),
    save: saver.save,
    check: saver.check,
  };
}
