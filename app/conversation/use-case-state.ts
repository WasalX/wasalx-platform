import { useState } from "react";
import {
  assignConversation,
  readPendingAssignment,
  settleAssignment,
} from "../../lib/conversation-assignment";
import type {
  InboxDetail,
  InboxPage,
  InboxTicket,
} from "../../lib/inbox-contract";
import type { WorkspaceExecutor } from "../settings/workspace-executor";

export type CaseStateNotice =
  "refused" | "failed" | "unknown" | "notChanged" | "storage";

/**
 * Closes or reopens a case that is known by its number only. An unknown result
 * keeps its operation id and blocks the next change until the receipt answers.
 */
export function useCaseState({
  execute,
  onChanged,
  recoveryScope,
}: {
  execute: WorkspaceExecutor;
  onChanged: () => void;
  recoveryScope: string;
}) {
  const key = `wasalx:group-case-state:${recoveryScope}`;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<CaseStateNotice | null>(() => {
    try {
      return readPendingAssignment(sessionStorage, key) ? "unknown" : null;
    } catch {
      return "storage";
    }
  });

  const work = async (task: () => Promise<CaseStateNotice | null>) => {
    if (busy) return;
    setBusy(true);
    let result: CaseStateNotice | null = "failed";
    try {
      result = await task();
    } catch {
      /* Nothing was sent: the case could not be read. */
    }
    setNotice(result);
    setBusy(false);
    if (result !== "storage") onChanged();
  };

  return {
    busy,
    blocked: busy || notice === "unknown" || notice === "storage",
    notice,
    change: (number: string, closed: boolean) =>
      void work(async () => {
        const page = await execute<InboxPage<InboxTicket>>("LIST", {
          ticket_number: number,
          limit: 1,
        });
        const row = page.items.find((item) => item.number === number);
        if (!row) return "refused";
        const detail = await execute<InboxDetail>("SHOW", {
          ticket_id: row.id,
        });
        if (detail.closed === closed) return null;
        const states = detail.states.filter((item) => item.closed === closed);
        const state =
          states.find((item) => item.name === (closed ? "closed" : "open")) ??
          states[0];
        if (!detail.can_update || !state) return "refused";
        const outcome = await assignConversation({
          detail,
          execute,
          key,
          storage: sessionStorage,
          target: { state_id: state.id },
        });
        switch (outcome) {
          case "APPLIED":
            return null;
          case "CONFLICT":
            return "notChanged";
          case "STORAGE_UNAVAILABLE":
            return "storage";
          case "REFUSED":
            return "refused";
          // A denial or a lost answer does not prove that nothing changed.
          default:
            return "unknown";
        }
      }),
    check: () =>
      void work(async () => {
        const pending = readPendingAssignment(sessionStorage, key);
        if (!pending) return null;
        const result = await settleAssignment(
          { execute, key, storage: sessionStorage },
          pending,
          "CANCEL_IF_UNADMITTED",
        );
        return result === "APPLIED"
          ? null
          : result === "NOT_APPLIED"
            ? "notChanged"
            : "unknown";
      }),
  };
}
