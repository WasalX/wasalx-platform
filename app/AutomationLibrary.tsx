"use client";

import type { RecordRow } from "./tenant-ui";
import type { TriggerRule } from "../lib/domain";

export type AutomationView = "automation" | "rules" | "routing" | "plugins";

export function AutomationLibrary(props: {
  canWrite: boolean;
  connections: RecordRow[];
  rules: TriggerRule[];
  open: (view: AutomationView, target?: { tab?: string }) => void;
}) {
  void props;
  return null;
}
