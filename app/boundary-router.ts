"use client";

// The boundary helpers that need the Next router. Storybook has no Next runtime, so no story may reach this module;
// boundary-preferences.ts stays router-free for the components that stories render.
import { usePathname, useRouter } from "next/navigation";
import {
  createElement,
  startTransition,
  type AnchorHTMLAttributes,
  type HTMLAttributes,
} from "react";
import {
  recoverySurface,
  useBoundaryPreferences,
} from "./boundary-preferences.ts";

// reset() alone re-renders the server payload that already failed; refresh refetches it in the same transition.
export function useBoundaryRetry(reset: () => void) {
  const router = useRouter();
  return () =>
    startTransition(() => {
      router.refresh();
      reset();
    });
}

// Wraps a server-rendered page outside the app shells, such as a sign-in error, loading or not-found screen, in the theme of its surface.
// The server and the client both take the surface from the request path, so the first paint already has the theme that hydration keeps.
// The public surface stays light, like the public site. It is marked as a boundary so that readTheme does not take the server-rendered
// class as the active theme.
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
    className: `theme-${surface === "public" ? "light" : theme} ${className}`,
    "data-boundary-recovery": "",
  });
}

const surfaceHome = { tenant: "/app", platform: "/platform", public: "/" };

// The way out of a missing page: the home of the surface its path belongs to. A plain link, so nothing starts a sign-in early (#1498).
export function BoundaryHomeLink(
  props: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href">,
) {
  const href = surfaceHome[recoverySurface(usePathname())];
  return createElement("a", { ...props, href });
}
