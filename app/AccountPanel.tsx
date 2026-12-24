"use client";

import type { ReactNode } from "react";
import type { WorkspaceExecutor } from "./settings/workspace-executor";

/** What the avatar opens: person, workspace, availability, language, appearance, sign out. */
export function AccountPanel(props: {
  person: { name: string; email: string; role: string; initials: string };
  /** The shell's own workspace switcher, kept as it is. */
  workspace: ReactNode;
  language: ReactNode;
  theme: "light" | "dark";
  onThemeChange: () => void;
  /** Absent for people who cannot answer conversations. */
  availability?: WorkspaceExecutor;
  signingOut: boolean;
  onSignOut: () => void;
}) {
  return (
    <>
      {props.workspace}
      {props.language}
    </>
  );
}
