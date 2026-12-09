import { createElement, type ComponentType, type ElementType } from "react";
import { preinit } from "react-dom";
import { getPagesClientAssets } from "vinext/server/pages-client-assets";

/**
 * Server-rendering wrapper that `lazyViewStyles()` puts around each React.lazy
 * view in the SSR build. vinext links a lazy module's stylesheets only when its
 * chunk loads in the browser, so a direct load would paint the server HTML
 * unstyled until hydration (#1464). Rendering the view hoists the stylesheets
 * that the client build lists for the lazy modules into the document head.
 */
export function withLazyViewStyles<T extends ElementType>(
  View: T,
  modules: readonly string[],
): T {
  function LazyViewStyles(props: object) {
    const preloads = getPagesClientAssets().dynamicPreloads ?? {};
    for (const id of modules) {
      for (const href of preloads[id] ?? []) {
        if (href.endsWith(".css"))
          preinit(href, { as: "style", precedence: "dynamic" });
      }
    }
    return createElement(View as unknown as ComponentType<object>, props);
  }
  return LazyViewStyles as unknown as T;
}
