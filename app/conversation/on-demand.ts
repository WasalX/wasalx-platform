"use client";

import { lazy, type ComponentType, type ReactNode } from "react";

/**
 * Code that loads when it is first opened beside unsent text. A failed download opens `Failed`, because an error here
 * would take the whole Inbox, and the text with it, off the screen.
 */
export const onDemand = <Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  Failed: () => ReactNode = () => null,
) =>
  lazy(async () => ({
    default: await load().catch((): ComponentType<Props> => Failed),
  }));
