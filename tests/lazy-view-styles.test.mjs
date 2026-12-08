import assert from "node:assert/strict";
import test from "node:test";
import { createElement, lazy, Suspense } from "react";
import { prerenderToNodeStream } from "react-dom/static";
import { setPagesClientAssets } from "vinext/server/pages-client-assets";
import { lazyViewStyles } from "../build/lazy-view-styles-vite-plugin.ts";
import { withLazyViewStyles } from "../build/lazy-view-styles.ts";

const root = "/repo";
const context = {
  resolve: async (specifier) => ({
    id: `${root}/app/${specifier.slice(2)}.tsx?v=1`,
  }),
  error: (message) => {
    throw new Error(message);
  },
};
const transform = (code, id) => {
  const plugin = lazyViewStyles();
  plugin.configResolved({ root });
  return plugin.transform.handler.call(context, code, id);
};

test("the lazy view style step runs only in the SSR build", () => {
  const plugin = lazyViewStyles();
  assert.equal(plugin.apply, "build");
  assert.equal(plugin.applyToEnvironment({ name: "ssr" }), true);
  assert.equal(plugin.applyToEnvironment({ name: "client" }), false);
  assert.equal(plugin.applyToEnvironment({ name: "rsc" }), false);
});

test("SSR wraps each React.lazy call in app code with its client manifest module ids (#1464)", async () => {
  const code = [
    'import { lazy as load, useState } from "react";',
    'const Cases = load(async () => ({ default: (await import("./CaseLifecycle")).CaseLifecycle }));',
    'const Canvas = load(() => import("./nested/WorkflowCanvas").then((module) => ({ default: module.WorkflowCanvas })));',
    'const later = () => import("./NotAView");',
    "",
  ].join("\n");
  const { code: output } = await transform(code, `${root}/app/Shell.tsx`);
  assert.ok(
    output.includes(
      'const Cases = __withLazyViewStyles(load(async () => ({ default: (await import("./CaseLifecycle")).CaseLifecycle })), ["app/CaseLifecycle.tsx"]);',
    ),
  );
  assert.ok(
    output.includes(
      'const Canvas = __withLazyViewStyles(load(() => import("./nested/WorkflowCanvas").then((module) => ({ default: module.WorkflowCanvas }))), ["app/nested/WorkflowCanvas.tsx"]);',
    ),
  );
  assert.ok(output.includes('const later = () => import("./NotAView");'));
  assert.match(
    output,
    /\nimport \{ withLazyViewStyles as __withLazyViewStyles \} from "[^"]*\/build\/lazy-view-styles\.ts";\n$/u,
  );
});

test("SSR leaves code outside app, without React.lazy, or without lazy imports untouched", async () => {
  const lazyCode =
    'import { lazy } from "react";\nconst View = lazy(async () => ({ default: (await import("./View")).View }));\n';
  assert.equal(await transform(lazyCode, `${root}/lib/view.tsx`), null);
  assert.equal(await transform(lazyCode, "\0virtual:app/view.tsx"), null);
  assert.equal(
    await transform(
      'import { lazy } from "other";\nconst View = lazy(() => import("./View"));\n',
      `${root}/app/a.tsx`,
    ),
    null,
  );
  assert.equal(
    await transform(
      'import { lazy } from "react";\nconst View = lazy(load);\n',
      `${root}/app/b.tsx`,
    ),
    null,
  );
});

test("SSR fails the build when a lazy import resolves outside the project", async () => {
  const outside = {
    ...context,
    resolve: async () => ({ id: "/elsewhere/View.tsx" }),
  };
  const plugin = lazyViewStyles();
  plugin.configResolved({ root });
  await assert.rejects(
    plugin.transform.handler.call(
      outside,
      'import { lazy } from "react";\nconst View = lazy(() => import("./View"));\n',
      `${root}/app/c.tsx`,
    ),
    /Cannot resolve lazy import "\.\/View" in app\/c\.tsx inside the project root\./u,
  );
});

test("rendering a wrapped view hoists only its client stylesheets", async () => {
  setPagesClientAssets({
    dynamicPreloads: {
      "app/CaseLifecycle.tsx": [
        "/_next/static/chunks/CaseLifecycle-a.js",
        "/_next/static/css/CaseLifecycle-a.css",
      ],
      "app/Other.tsx": ["/_next/static/css/Other-b.css"],
    },
  });
  try {
    const View = withLazyViewStyles(
      lazy(async () => ({
        default: () => createElement("section", null, "cases"),
      })),
      ["app/CaseLifecycle.tsx"],
    );
    const { prelude } = await prerenderToNodeStream(
      createElement(
        "html",
        null,
        createElement("head"),
        createElement(
          "body",
          null,
          createElement(Suspense, { fallback: "loading" }, createElement(View)),
        ),
      ),
    );
    let markup = "";
    for await (const chunk of prelude) markup += chunk;
    const links = markup.match(/<link[^>]*>/gu) ?? [];
    const stylesheet = links.filter((link) =>
      link.includes('href="/_next/static/css/CaseLifecycle-a.css"'),
    );
    assert.equal(stylesheet.length, 1, markup);
    assert.match(stylesheet[0], /rel="stylesheet"/u);
    assert.match(stylesheet[0], /data-precedence="dynamic"/u);
    assert.ok(
      markup.indexOf("CaseLifecycle-a.css") < markup.indexOf("</head>"),
      markup,
    );
    assert.ok(markup.includes("<section>cases</section>"), markup);
    assert.ok(!markup.includes("CaseLifecycle-a.js"), markup);
    assert.ok(!markup.includes("Other-b.css"), markup);
  } finally {
    setPagesClientAssets({});
  }
});
