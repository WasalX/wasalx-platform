export type WorkspaceHealthState = "none" | "working" | "stale" | "attention";

export const isWorkingWorkspace = (workspaceHealth: WorkspaceHealthState) =>
  workspaceHealth === "working";

/**
 * The shell badge may refresh outside Inbox only when the help-desk service is
 * known to be working. Inbox keeps its own request and error handling so a
 * disconnected workspace still explains the unavailable service there.
 */
export function shouldPollShellWaiting({
  canReadInbox,
  view,
  workspaceHealth,
}: {
  canReadInbox: boolean;
  view: string;
  workspaceHealth: WorkspaceHealthState;
}) {
  return (
    canReadInbox &&
    (view === "inbox" ||
      (view !== "overview" && isWorkingWorkspace(workspaceHealth)))
  );
}
