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
const { createMetaSocialAttempt } = await vite.ssrLoadModule(
  "/app/channels/meta-social-attempt.ts",
);
const { MetaSocialSetupForm, createMetaSocialRenderer } =
  await vite.ssrLoadModule("/app/channels/MetaSocialSetupForm.tsx");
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

const binding = {
  workspaceKey: "workspace:session",
  provider: direct.provider,
  revision: "revision-1",
};
const authority = { ...binding, authorized: true };
const context = { ...binding, onChanged() {} };
const headers = { "x-wasalx-csrf": "synthetic" };
const receipt = {
  connectionId: "30000000-0000-4000-8000-000000000003",
  version: 17,
};
const created = () => Response.json(receipt, { status: 201 });

test("the Portal renderer requires an exact live authority, modes and handoff", () => {
  const start = async () => {};
  for (const [access, modes, callback] of [
    [null, [direct], start],
    [{ ...authority, authorized: false }, [direct], start],
    [authority, [], start],
    [authority, [messenger], start],
    [authority, [direct, { ...linked, extra: true }], start],
    [authority, [direct], undefined],
    [authority, [direct], true],
  ]) {
    assert.equal(
      createMetaSocialRenderer(access, modes, headers, callback)(context),
      null,
    );
  }
  const render = createMetaSocialRenderer(
    authority,
    [linked, messenger],
    headers,
    start,
  );
  for (const mismatch of [
    { provider: "messenger" },
    { workspaceKey: "workspace:other-session" },
    { revision: "revision-2" },
    { onChanged: null },
  ])
    assert.equal(render({ ...context, ...mismatch }), null);
  for (const mismatch of [
    { provider: "slack" },
    { revision: "  " },
    { workspaceKey: "" },
  ]) {
    const invalid = createMetaSocialRenderer(
      { ...authority, ...mismatch },
      [direct],
      headers,
      start,
    );
    assert.equal(invalid({ ...context, ...mismatch }), null);
  }
  const html = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: "ar", messages: getMessages("ar"), renderedAt: 0 },
      render(context),
    ),
  );
  assert.match(html, /إعداد إنستغرام/u);
  assert.equal(html.match(/<input /gu)?.length, 3);
  assert.doesNotMatch(html, /synthetic|workspace:session|revision-1|<select/u);
});

function scenario(t, mode = linked) {
  const access = { ...authority, provider: mode.provider };
  const modes = [mode];
  const onChanged = t.mock.fn();
  const editor = { ...binding, provider: mode.provider, onChanged };
  const oauth = t.mock.fn(async () => {});
  const post = t.mock.method(globalThis, "fetch", async () => created());
  const attempt = createMetaSocialAttempt(access, modes, headers, oauth);
  const close = attempt.mount(editor);
  const input = setupInput(mode, name, accountId, pageId);
  return {
    access,
    modes,
    editor,
    onChanged,
    oauth,
    post,
    attempt,
    close,
    input,
  };
}

for (const mode of [direct, linked, messenger]) {
  test(`one stage and one version-bound handoff for ${mode.provider} ${mode.authMode}`, async (t) => {
    const { editor, onChanged, post, oauth, attempt, input, close } = scenario(
      t,
      mode,
    );
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    oauth.mock.mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
    const first = attempt.submit(editor, input);
    await attempt.submit(editor, input);
    await started.promise;
    const [url, init] = post.mock.calls[0].arguments;
    assert.equal(url, "/api/messaging/connections/stage");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["x-wasalx-csrf"], headers["x-wasalx-csrf"]);
    assert.deepEqual(JSON.parse(init.body), { name, provider: mode.provider });
    assert.deepEqual(oauth.mock.calls[0].arguments, [
      {
        connectionId: receipt.connectionId,
        expectedVersion: receipt.version,
        selection: input.selection,
      },
    ]);
    assert.equal(attempt.getSnapshot().phase, "busy");
    await attempt.submit(editor, input);
    pending.resolve();
    await first;
    close();
    const next = { ...editor };
    attempt.mount(next);
    await attempt.submit(next, input);
    assert.deepEqual(attempt.getSnapshot(), { phase: "accepted" });
    assert.equal(post.mock.callCount(), 1);
    assert.equal(oauth.mock.callCount(), 1);
    assert.equal(onChanged.mock.callCount(), 1);
  });
}

test("collapse during staging requires explicit continuation and never repeats the POST", async (t) => {
  const { editor, onChanged, post, oauth, attempt, input, close } = scenario(t);
  const response = Promise.withResolvers();
  post.mock.mockImplementation(() => response.promise);
  const pending = attempt.submit(editor, input);
  close();
  const next = { ...editor, onChanged: t.mock.fn() };
  attempt.mount(next);
  await attempt.submit(next, input);
  response.resolve(created());
  await pending;
  assert.equal(attempt.getSnapshot().phase, "resume");
  assert.equal(oauth.mock.callCount(), 0);
  assert.equal(onChanged.mock.callCount(), 0);
  assert.equal(next.onChanged.mock.callCount(), 1);
  await attempt.submit(editor, input);
  assert.equal(oauth.mock.callCount(), 0);
  await attempt.submit(next, input);
  assert.equal(post.mock.callCount(), 1);
  assert.equal(oauth.mock.callCount(), 1);
  assert.equal(next.onChanged.mock.callCount(), 1);
});

test("revocation, workspace, revision and availability changes cancel late handoffs", async (t) => {
  for (const revoke of [
    ({ access }) => {
      access.authorized = false;
    },
    ({ access }) => {
      access.revision = "new";
    },
    ({ access }) => {
      access.workspaceKey = "other";
    },
    ({ modes }) => {
      modes.length = 0;
    },
    ({ close }) => close(),
  ]) {
    const s = scenario(t);
    const response = Promise.withResolvers();
    s.post.mock.mockImplementation(() => response.promise);
    const pending = s.attempt.submit(s.editor, s.input);
    revoke(s);
    response.resolve(created());
    await pending;
    await s.attempt.submit(s.editor, s.input);
    assert.equal(s.oauth.mock.callCount(), 0);
    assert.equal(s.onChanged.mock.callCount(), 0);
    assert.equal(s.post.mock.callCount(), 1);
    s.post.mock.restore();
  }
});

test("a rejected OAuth handoff can only reuse its original staged selection", async (t) => {
  const { editor, onChanged, post, oauth, attempt, input, close } = scenario(t);
  oauth.mock.mockImplementationOnce(async () => {
    throw new Error("private");
  });
  await attempt.submit(editor, input);
  assert.deepEqual(attempt.getSnapshot(), { phase: "retry", input });
  close();
  const next = { ...editor };
  attempt.mount(next);
  assert.equal(oauth.mock.callCount(), 1);
  await attempt.submit(next, setupInput(direct, "Different", pageId, ""));
  assert.deepEqual(
    oauth.mock.calls[1].arguments,
    oauth.mock.calls[0].arguments,
  );
  assert.equal(post.mock.callCount(), 1);
  assert.equal(onChanged.mock.callCount(), 1);
  assert.deepEqual(attempt.getSnapshot(), { phase: "accepted" });
});

test("a stale OAuth completion cannot refresh a departed workspace", async (t) => {
  const { editor, onChanged, oauth, attempt, input, close } = scenario(t);
  oauth.mock.mockImplementation(async () => {
    close();
  });
  await attempt.submit(editor, input);
  assert.equal(onChanged.mock.callCount(), 0);
  assert.deepEqual(attempt.getSnapshot(), { phase: "accepted" });
});

test("unknown stage outcomes remain locked across reopen without exposing errors", async (t) => {
  for (const fail of [
    async () => {
      throw new TypeError("private");
    },
    async () => Response.json({ error: "private" }, { status: 503 }),
    async () =>
      Response.json({ ...receipt, secret: "private" }, { status: 201 }),
  ]) {
    const { editor, onChanged, post, oauth, attempt, input, close } =
      scenario(t);
    post.mock.mockImplementation(fail);
    await attempt.submit(editor, input);
    close();
    const next = { ...editor };
    attempt.mount(next);
    await attempt.submit(next, input);
    assert.deepEqual(attempt.getSnapshot(), { phase: "uncertain" });
    assert.equal(post.mock.callCount(), 1);
    assert.equal(oauth.mock.callCount(), 0);
    assert.equal(onChanged.mock.callCount(), 0);
    post.mock.restore();
  }
});

test("explicit stage validation rejection permits a corrected submission", async (t) => {
  const { editor, post, oauth, attempt, input } = scenario(t);
  post.mock.mockImplementationOnce(async () =>
    Response.json(
      { code: "VALIDATION_ERROR", error: "private" },
      { status: 400 },
    ),
  );
  await assert.rejects(attempt.submit(editor, input), {
    message: "Stage rejected",
  });
  assert.deepEqual(attempt.getSnapshot(), { phase: "idle" });
  assert.equal(post.mock.callCount(), 1);
  assert.equal(oauth.mock.callCount(), 0);
  await attempt.submit(editor, { ...input, name: "Corrected" });
  assert.equal(post.mock.callCount(), 2);
  assert.equal(oauth.mock.callCount(), 1);
});

test("reopening during OAuth keeps one handoff and refreshes only the current editor", async (t) => {
  const { editor, onChanged, post, oauth, attempt, input, close } = scenario(t);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  oauth.mock.mockImplementation(() => {
    started.resolve();
    return pending.promise;
  });
  const first = attempt.submit(editor, input);
  await started.promise;
  close();
  const next = { ...editor, onChanged: t.mock.fn() };
  attempt.mount(next);
  await attempt.submit(next, input);
  assert.equal(next.onChanged.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), 1);
  assert.equal(oauth.mock.callCount(), 1);
  pending.resolve();
  await first;
  assert.equal(onChanged.mock.callCount(), 0);
  assert.equal(next.onChanged.mock.callCount(), 1);
  assert.deepEqual(attempt.getSnapshot(), { phase: "accepted" });
});
