"use client";

import { createElement, type HTMLAttributes } from "react";
import { usePathname } from "next/navigation";
import {
  recoverySurface,
  useBoundaryPreferences,
} from "./boundary-preferences.ts";

// Wraps a server-rendered page outside the app shells, such as a sign-in error, loading or not-found screen, in the stored or system theme of its surface.
// The server and the client both take the surface from the request path, so the first paint already has the theme that hydration keeps.
// A public path has no stored theme: `theme-system` follows the system preference in CSS, without waiting for a script.
// It is marked as a boundary so that readTheme does not take the server-rendered class as the active theme.
export function BoundaryThemeScope({
  as = "main",
  className,
  ...props
}: {
  as?: "main" | "div";
  className: string;
} & Omit<HTMLAttributes<HTMLElement>, "className">) {
  const { surface, theme } = useBoundaryPreferences(
    recoverySurface(usePathname()),
  );
  return createElement(as, {
    ...props,
    className: `theme-${surface === "public" ? "system" : theme} ${className}`,
    "data-boundary-recovery": "",
  });
}
