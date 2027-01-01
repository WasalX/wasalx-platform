import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { XTikTokSetupProps } from "../app/channels/XTikTokSetup";
import { textDirection } from "../lib/i18n/locales.ts";
import { arabicXTikTokSetup } from "../lib/i18n/messages/ar/x-tiktok-setup.ts";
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
const { XTikTokSetup, createXTikTokRenderer } = (await vite.ssrLoadModule(
  "/app/channels/XTikTokSetup.tsx",
)) as typeof import("../app/channels/XTikTokSetup");
const { MessagingStageReceipt } = (await vite.ssrLoadModule(
  "/packages/core/src/messaging-providers.ts",
)) as typeof import("../packages/core/src/messaging-providers");
const { stageInput, writeFailure, createXTikTokStage } =
  (await vite.ssrLoadModule(
    "/app/channels/x-tiktok-setup.ts",
  )) as typeof import("../app/channels/x-tiktok-setup");

const scope = { workspaceKey: "one", provider: "x" } as const;
const access = { ...scope, revision: "first", phase: "available" } as const;
const staged = {
  connectionId: "44000000-0000-4000-8000-000000000001",
  version: 1,
} as const;
const markup = (child: ReactNode, locale: "en" | "ar" = "en") =>
  renderToStaticMarkup(
    createElement(
      I18nProvider,
      {
        locale,
        messages: getMessages(locale),
        renderedAt: 0,
      },
      createElement("main", { dir: textDirection(locale) }, child),
    ),
  );
const render = (props: Partial<XTikTokSetupProps>) =>
  markup(
    createElement(XTikTokSetup, {
      ...scope,
      onStage: async () => staged,
      ...props,
    }),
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
  assert.ok(MessagingStageReceipt.safeParse(staged).success);
  for (const bad of [{ ...staged, version: 0 }, { ...staged, extra: true }, {}])
    assert.equal(MessagingStageReceipt.safeParse(bad).success, false);
  for (const status of [408, 500, 502, 503, 504])
    assert.equal(writeFailure({ status }), "uncertain");
});

const headers = { "x-wasalx-csrf": "synthetic" };
const binding = { ...scope, revision: "first" };
const authority = { ...binding, authorized: true };
const context = { ...binding, onChanged: () => assert.fail("stale refresh") };
const input = { provider: "x", name: "Support" } as const;

test("only an exact, authorized X or TikTok catalog context mounts a staging form", () => {
  for (const invalid of [
    null,
    { ...authority, authorized: false },
    { ...authority, workspaceKey: " " },
    { ...authority, revision: " " },
    { ...authority, provider: "slack" },
  ]) {
    const render = createXTikTokRenderer(invalid, headers);
    assert.equal(render({ ...context, ...invalid }), null);
  }
  const render = createXTikTokRenderer(authority, headers);
  for (const stale of [
    { workspaceKey: "two" },
    { provider: "tiktok" },
    { revision: "second" },
  ])
    assert.equal(render({ ...context, ...stale }), null);

  for (const provider of ["x", "tiktok"] as const) {
    const snapshot = { ...authority, provider };
    const setup = createXTikTokRenderer(snapshot, headers);
    for (const locale of ["en", "ar"] as const) {
      const labels = locale === "en" ? m : arabicXTikTokSetup;
      const html = markup(setup({ ...context, provider }), locale);
      assert.ok(html.includes('dir="' + textDirection(locale) + '"'));
      assert.match(html, /<form/);
      assert.match(html, /<input[^>]+dir="auto"/);
      assert.ok(html.includes(labels.submit));
      assert.ok(
        !html.includes(labels.verified) && !html.includes(labels.signIn),
      );
    }
    snapshot.authorized = false;
    assert.equal(setup({ ...context, provider }), null);
  }
});

test("catalog staging uses the Portal client once and refreshes only a live binding", async (t) => {
  const requests: RequestInit[] = [];
  let response = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    assert.equal(url, "/api/messaging/connections/stage");
    requests.push(init);
    return response.promise;
  });
  for (const provider of ["x", "tiktok"] as const) {
    const setup = createXTikTokStage({ ...authority, provider }, headers)!;
    const changes = t.mock.fn();
    const editor = { ...context, provider, onChanged: changes };
    const unmount = setup.mount(editor, () => {});
    const body = { provider, name: "دعم العملاء" };
    const saving = setup.stage(body);
    unmount();
    assert.equal(setup.read(), "saving");
    setup.mount(editor, () => {});
    await assert.rejects(setup.stage(body), { status: 409 });
    response.resolve(Response.json(staged, { status: 201 }));
    assert.deepEqual(await saving, staged);
    assert.equal(setup.read(), "pending");
    assert.equal(changes.mock.callCount(), 1);
    await assert.rejects(setup.stage(body), { status: 409 });
    assert.equal(requests.length, 1);
    const request = requests.pop()!;
    assert.equal(request.method, "POST");
    assert.equal(
      new Headers(request.headers).get("x-wasalx-csrf"),
      headers["x-wasalx-csrf"],
    );
    assert.deepEqual(JSON.parse(String(request.body)), body);
    response = Promise.withResolvers<Response>();
  }
});

test("a successful stage while collapsed refreshes the next matching mount exactly once", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(staged, { status: 201 }),
  );
  const setup = createXTikTokStage(authority, headers)!;
  const close = setup.mount(context, () => {});
  const saving = setup.stage(input);
  close();
  await saving;
  const onChanged = t.mock.fn();
  const editor = { ...context, onChanged };
  setup.mount(editor, () => {})();
  setup.mount(editor, () => {});
  assert.equal(onChanged.mock.callCount(), 1);
  assert.equal(setup.read(), "pending");
});

test("revocation or a switch while staging cannot notify a different workspace, provider or revision", async (t) => {
  const requests = t.mock.method(globalThis, "fetch", async () =>
    Response.json(staged, { status: 201 }),
  );
  for (const change of [
    { authorized: false },
    { workspaceKey: "two" },
    { provider: "tiktok" },
    { revision: "second" },
    null,
  ]) {
    const snapshot = { ...authority };
    const setup = createXTikTokStage(snapshot, headers)!;
    const detach = setup.mount(context, () => {});
    await assert.rejects(setup.stage({ ...input, provider: "tiktok" }), {
      status: 409,
    });
    const saving = setup.stage(input);
    if (change) Object.assign(snapshot, change);
    else detach();
    await saving;
    await assert.rejects(setup.stage(input), { status: 409 });
  }
  assert.equal(requests.mock.callCount(), 5);
});

test("only explicit refusals allow resubmission, including after reopening the editor", async (t) => {
  let reply: Response;
  const requests = t.mock.method(globalThis, "fetch", async () => reply);
  for (const [response, state] of [
    [
      Response.json({ code: "REAUTHENTICATION_REQUIRED" }, { status: 403 }),
      "mfa",
    ],
    [Response.json({}, { status: 403 }), "stale"],
    [Response.json({}, { status: 409 }), "stale"],
    [Response.json({}, { status: 503 }), "uncertain"],
    [Response.json(staged, { status: 200 }), "uncertain"],
    [Response.json({ ...staged, extra: true }, { status: 201 }), "uncertain"],
    [
      new Response(null, {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
      "uncertain",
    ],
    [Response.json({}, { status: 400 }), "available"],
    [Response.json({}, { status: 429 }), "available"],
  ] as const) {
    const setup = createXTikTokStage(authority, headers)!;
    const changes = t.mock.fn();
    const editor = { ...context, onChanged: changes };
    const close = setup.mount(editor, () => {});
    reply = response;
    const before = requests.mock.callCount();
    await assert.rejects(setup.stage(input));
    close();
    setup.mount(editor, () => {});
    assert.equal(setup.read(), state);
    assert.equal(changes.mock.callCount(), 0);
    reply = Response.json(staged, { status: 201 });
    if (state === "available") {
      await setup.stage(input);
      assert.equal(changes.mock.callCount(), 1);
      assert.equal(requests.mock.callCount(), before + 2);
    } else {
      await assert.rejects(setup.stage(input), { status: 409 });
      assert.equal(requests.mock.callCount(), before + 1);
    }
  }
});
