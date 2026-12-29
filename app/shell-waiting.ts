export type WorkspaceHealthState = "none" | "working" | "stale" | "attention";

export const isWorkingWorkspace = (workspaceHealth: WorkspaceHealthState) =>
  workspaceHealth === "working";

/**
 * Automatic help-desk reads use the instance state, while a stale health ping
 * still identifies a WORKING instance. Fixture dashboards intentionally omit
 * health because their help-desk reads are intercepted by the E2E harness.
 */
export function workspaceHealthForReads({
  runtime,
  workspaceHealth,
}: {
  runtime: string;
  workspaceHealth: WorkspaceHealthState;
}): WorkspaceHealthState {
  const normalizedRuntime = runtime.toUpperCase();
  if (workspaceHealth === "stale") return "working";
  if (normalizedRuntime === "FIXTURE" && workspaceHealth === "none") {
    return "working";
  }
  return workspaceHealth;
}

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
