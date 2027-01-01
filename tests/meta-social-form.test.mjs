import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getMessages } from "../lib/i18n/messages/index.ts";

const vite = await createServer({
  appType: "custom",
  configFile: false,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  oxc: { jsx: { runtime: "automatic" } },
});
after(() => vite.close());

const { availableModes, setupInput } = await vite.ssrLoadModule(
  "/app/channels/meta-social-form.ts",
);
const {
  metaSocialModes: { direct, linked, messenger },
} = await vite.ssrLoadModule("/packages/core/src/meta-social-setup.ts");
const { MetaSocialSetupForm } = await vite.ssrLoadModule(
  "/app/channels/MetaSocialSetupForm.tsx",
);
const { I18nProvider } = await vite.ssrLoadModule("/app/I18nProvider.tsx");

test("only a configured provider with an authorized submitter can start setup", () => {
  const render = (availability, onSubmit) =>
    renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: "en", messages: getMessages("en"), renderedAt: 0 },
        createElement(MetaSocialSetupForm, {
          provider: "instagram",
          availability,
          onSubmit,
        }),
      ),
    );
  const submit = async () => {};
  for (const invalid of [
    undefined,
    null,
    [],
    [messenger],
    [direct, { ...direct, extra: true }],
    [{ ...messenger, authMode: direct.authMode }],
  ]) {
    assert.equal(render(invalid, submit), "");
  }
  assert.equal(render([direct]), "");
  assert.equal(render([direct], true), "");
  for (const [mode, fields] of [
    [direct, 2],
    [linked, 3],
  ]) {
    const form = render([mode], submit);
    assert.match(form, /<form /);
    assert.equal(form.match(/<input /gu)?.length, fields);
    assert.doesNotMatch(form, /type="(?:hidden|password)"|<select /u);
  }
  assert.deepEqual(
    availableModes("instagram", [linked, messenger, direct, linked]),
    [direct, linked],
  );
  assert.deepEqual(availableModes("messenger", [linked, messenger]), [
    messenger,
  ]);
});

const accountId = "98765432109876543210987654321098";
const pageId = "54321";
const name = "فريق الدعم";

test("handoff includes exactly the selected identifiers as strings", () => {
  for (const mode of [direct, linked, messenger]) {
    assert.deepEqual(setupInput(mode, name, accountId, pageId), {
      name,
      selection: { ...mode, accountId, ...(mode === linked ? { pageId } : {}) },
    });
  }
});

test("invalid account, linked Page and display name never produce a request", () => {
  for (const invalid of [
    12345,
    "",
    "1234",
    "0" + pageId,
    accountId + "9",
    "١٢٣٤٥",
    "1e+10",
    " 54321",
  ]) {
    assert.equal(setupInput(direct, name, invalid, ""), null);
    assert.equal(setupInput(messenger, name, invalid, ""), null);
    assert.equal(setupInput(linked, name, accountId, invalid), null);
  }
  for (const invalid of [
    "",
    " name",
    "name ",
    "hidden\u200b",
    "secret://example",
    "a".repeat(257),
  ]) {
    assert.equal(setupInput(linked, invalid, accountId, pageId), null);
  }
  assert.equal(
    setupInput(direct, "a".repeat(256), pageId, "")?.name.length,
    256,
  );
});
