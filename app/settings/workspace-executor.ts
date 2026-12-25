/** Runs one operation of the server contract through POST /api/inbox. Rejects with `status` and `code`. */
export type WorkspaceExecutor = <T>(
  operation: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<T>;

export type SetupScreenProps = {
  execute: WorkspaceExecutor;
  /** Keeps unsaved drafts and unknown outcomes apart per workspace and person. */
  recoveryScope: string;
};
