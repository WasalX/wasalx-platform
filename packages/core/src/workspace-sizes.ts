/** Every size a workspace can be created with, smallest first. */
export const workspaceSizes = ["small", "medium", "large"] as const;

export type WorkspaceSize = (typeof workspaceSizes)[number];

export function isWorkspaceSize(value: unknown): value is WorkspaceSize {
  return (workspaceSizes as readonly unknown[]).includes(value);
}
