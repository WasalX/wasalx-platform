"use client";

import type { ReactNode } from "react";
import { arabicWorkspaceMessages } from "../lib/i18n/messages/ar/workspace.ts";
import { I18nProvider } from "./I18nProvider";

/** Carries the messages in a cached script instead of in every page response. */
export function ArabicProvider(props: {
  renderedAt: number;
  workspaceTimeZone?: string | null;
  children: ReactNode;
}) {
  return (
    <I18nProvider {...props} locale="ar" messages={arabicWorkspaceMessages} />
  );
}
