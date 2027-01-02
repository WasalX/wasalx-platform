"use client";

import { lazy } from "react";
import {
  bindSetup,
  type SetupActions,
  type SetupScope,
  type SlackTelegramAccess,
} from "./slack-telegram-setup";

const Editor = lazy(async () => ({
  default: (await import("./SlackTelegramEditor")).SlackTelegramEditor,
}));

/** Structurally compatible with the catalog's ChannelSetup renderer. */
export function createSlackTelegramSetup(
  scope: SetupScope,
  access: SlackTelegramAccess | undefined,
  actions: SetupActions,
) {
  const binding = bindSetup(scope, access, actions);
  return {
    ...binding.target,
    get authorized() {
      return binding.current();
    },
    render(context: {
      workspaceKey: string;
      provider: string;
      onChanged: () => void;
    }) {
      const { workspaceKey, provider } = binding.target;
      if (
        context.workspaceKey !== workspaceKey ||
        context.provider !== provider
      )
        return null;
      return <Editor binding={binding} onChanged={context.onChanged} />;
    },
  };
}

export type { SetupActions, SetupScope, SlackTelegramAccess };
