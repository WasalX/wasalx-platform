import type {
  MetaSocialMode,
  MetaSocialSetupSelection,
} from "@wasalx/core/meta-social-setup";
// Storybook builds directly from workspace sources without a core dist build.
import {
  metaSocialModes,
  MetaSocialSetupAvailability,
  MetaSocialSetupSelection as selectionSchema,
} from "../../packages/core/src/meta-social-setup.ts";
import { StageMessagingConnection } from "../../packages/core/src/messaging-providers.ts";

export type MetaSocialSetupInput = {
  name: string;
  selection: MetaSocialSetupSelection;
};

export function availableModes(
  provider: MetaSocialMode["provider"],
  availability: unknown,
) {
  const parsed = MetaSocialSetupAvailability.safeParse(availability);
  if (!parsed.success) return [];
  return Object.values(metaSocialModes).filter(
    (mode) =>
      mode.provider === provider &&
      parsed.data.some(
        (row) => row.provider === provider && row.authMode === mode.authMode,
      ),
  );
}

export const nameLimit = StageMessagingConnection.shape.name.maxLength;

export function needsPage(mode: MetaSocialMode) {
  return (
    mode.provider === metaSocialModes.linked.provider &&
    mode.authMode === metaSocialModes.linked.authMode
  );
}

export function setupInput(
  mode: MetaSocialMode,
  name: string,
  accountId: string,
  pageId: string,
): MetaSocialSetupInput | null {
  const connection = StageMessagingConnection.safeParse({
    provider: mode.provider,
    name,
  });
  const selection = selectionSchema.safeParse({
    ...mode,
    accountId,
    ...(needsPage(mode) ? { pageId } : {}),
  });
  return connection.success && selection.success
    ? { name: connection.data.name, selection: selection.data }
    : null;
}
