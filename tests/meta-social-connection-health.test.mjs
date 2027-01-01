import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { getMessages } from "../lib/i18n/messages/index.ts";

const vite = await createServer({
  appType: "custom",
  configFile: false,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  oxc: { jsx: { runtime: "automatic" } },
});
after(() => vite.close());

const { MetaSocialHealth } = await vite.ssrLoadModule(
  "/packages/core/src/meta-social-setup.ts",
);
const { MetaSocialConnectionHealth } = await vite.ssrLoadModule(
  "/app/channels/MetaSocialConnectionHealth.tsx",
);
const { I18nProvider } = await vite.ssrLoadModule("/app/I18nProvider.tsx");

test("social health accepts only public fields and UTC epoch seconds", () => {
  const verified = {
    status: "VERIFIED",
    subscribed: false,
    routeActive: true,
    expiresAt: null,
  };
  for (const row of [
    { status: "UNAVAILABLE" },
    { status: "PROBE_FAILED" },
    verified,
    { ...verified, expiresAt: 253_402_300_799 },
  ]) {
    assert.deepEqual(MetaSocialHealth.parse(row), row);
    assert.equal(
      MetaSocialHealth.safeParse({ ...row, detail: "private" }).success,
      false,
    );
  }
  for (const invalid of [
    null,
    { status: "OK" },
    { status: "VERIFIED" },
    { status: "UNAVAILABLE", routeActive: false },
    { ...verified, subscribed: 0 },
    { ...verified, routeActive: "true" },
    ...[undefined, "123", 0, -1, 1.5, 253_402_300_800, 1_893_456_000_000].map(
      (expiresAt) => ({ ...verified, expiresAt }),
    ),
  ])
    assert.equal(MetaSocialHealth.safeParse(invalid).success, false);
});

test("only a scoped operator with a valid social connection may request a check", () => {
  const binding = {
    provider: "instagram",
    connectionId: "aa000000-0000-4000-8000-000000000001",
    expectedVersion: 7,
  };
  const render = (patch) =>
    renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: "en", messages: getMessages("en"), renderedAt: 0 },
        createElement(MetaSocialConnectionHealth, {
          workspaceKey: "workspace",
          authorityKey: "authority",
          sessionKey: "session",
          binding,
          onCheck: () => assert.fail("unsolicited check"),
          ...patch,
        }),
      ),
    );
  assert.match(render({}), /<button /u);
  for (const invalid of [
    { onCheck: undefined },
    { onCheck: true },
    { workspaceKey: " " },
    { authorityKey: "" },
    { sessionKey: null },
    { binding: null },
    ...[
      { provider: "x" },
      { connectionId: binding.connectionId.toUpperCase() },
      { connectionId: "invalid" },
      { expectedVersion: "7" },
      { expectedVersion: 0 },
      { expectedVersion: Number.MAX_SAFE_INTEGER },
      { channelType: "SOCIAL" },
      { token: "private" },
    ].map((patch) => ({ binding: { ...binding, ...patch } })),
  ])
    assert.equal(render(invalid), "");
});
