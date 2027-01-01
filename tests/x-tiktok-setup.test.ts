import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { XTikTokSetupProps } from "../app/channels/XTikTokSetup";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { englishXTikTokSetup as m } from "../lib/i18n/messages/en/x-tiktok-setup.ts";

const vite = await createServer({
  appType: "custom",
  configFile: false,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  oxc: { jsx: { runtime: "automatic" } },
});
after(() => vite.close());
const { I18nProvider } = await vite.ssrLoadModule("/app/I18nProvider.tsx");
const { XTikTokSetup } = await vite.ssrLoadModule(
  "/app/channels/XTikTokSetup.tsx",
);
const { stageInput, receipt, writeFailure } = (await vite.ssrLoadModule(
  "/app/channels/x-tiktok-setup.ts",
)) as typeof import("../app/channels/x-tiktok-setup");

const scope = { workspaceKey: "one", provider: "x" } as const;
const access = { ...scope, revision: "first", phase: "available" } as const;
const staged = {
  connectionId: "44000000-0000-4000-8000-000000000001",
  version: 1,
};
const render = (props: Partial<XTikTokSetupProps>) =>
  renderToStaticMarkup(
    createElement(
      I18nProvider,
      {
        locale: "en",
        messages: getMessages("en"),
        renderedAt: 0,
      },
      createElement(XTikTokSetup, {
        ...scope,
        onStage: async () => staged,
        ...props,
      }),
    ),
  );

test("preview, wrong scope, missing handler and malformed projections cannot start setup", () => {
  assert.match(render({}), /Preview/);
  for (const props of [
    { access, workspaceKey: "two" },
    { access, provider: "tiktok" as const },
    { access, onStage: undefined },
    { access: { ...access, revision: "" } },
    { access: { ...access, callback: "private-detail" } },
    {
      access: {
        ...access,
        phase: "blocked" as const,
        reason: "X_CREDITS_REQUIRED" as const,
        rate: { "retry-after": -1 },
      },
    },
  ])
    assert.doesNotMatch(
      render(props),
      /<form|<button|private-detail|Access verified/,
    );
  assert.match(render({ access }), /<form/);
  assert.ok(
    render({
      access: { ...access, phase: "blocked", reason: "X_CREDITS_REQUIRED" },
    }).includes(m.credits),
  );
});

test("only display names reach staging and only exact receipts are recognized", () => {
  for (const provider of ["x", "tiktok"] as const) {
    const name = "دعم العملاء";
    assert.deepEqual(stageInput(provider, name), { provider, name });
    for (const invalid of [
      "",
      " leading",
      "x".repeat(257),
      "secret://ref",
      "https://example.org",
      "code=abc&state=def",
      "Bearer private",
      "a\u202eb",
    ])
      assert.equal(stageInput(provider, invalid), null);
  }
  assert.ok(receipt.safeParse(staged).success);
  for (const bad of [{ ...staged, version: 0 }, { ...staged, extra: true }, {}])
    assert.equal(receipt.safeParse(bad).success, false);
  for (const status of [408, 500, 502, 503, 504])
    assert.equal(writeFailure({ status }), "uncertain");
});
