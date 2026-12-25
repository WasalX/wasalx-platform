import assert from "node:assert/strict";
import test, { after } from "node:test";
import { registerHooks } from "node:module";
import {
  failureKey,
  templateActions,
  templateName,
  templatePreview,
  templateState,
} from "../lib/message-templates.ts";
import type { MessageTemplateSubmission } from "../packages/core/src/message-template-contract.ts";

// Real authentication, CSRF and body parsing. The session store and the control API are doubles.
const fixture = globalThis as typeof globalThis & {
  writtenSession?: {
    userId: string;
    tenantId: string;
    role: string;
    csrfToken: string;
  };
  writtenCalls?: unknown[][];
  writtenFailure?: { code: string; status: number };
};
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "./portal-session-store.ts" &&
      context.parentURL?.endsWith("/lib/portal-session.ts")
    )
      return {
        url: "data:text/javascript,export async function loadStoredPortalSession(){return globalThis.writtenSession}",
        shortCircuit: true,
      };
    if (
      context.parentURL &&
      decodeURIComponent(context.parentURL).endsWith(
        "/message-templates/[[...path]]/route.ts",
      )
    ) {
      if (specifier.endsWith("/control-plane-data"))
        return {
          url: "data:text/javascript,export class ControlPlaneError extends Error{};export async function messageTemplatesPortalRequest(...args){globalThis.writtenCalls.push(args);if(globalThis.writtenFailure)throw Object.assign(new ControlPlaneError('synthetic text'),globalThis.writtenFailure);return {ok:true}}",
          shortCircuit: true,
        };
      if (!specifier.endsWith(".ts"))
        return nextResolve(
          new URL(`${specifier}.ts`, context.parentURL).href,
          context,
        );
    }
    return nextResolve(specifier, context);
  },
});
const route = await import("../app/api/message-templates/[[...path]]/route.ts");
after(() => hooks.deregister());

const id = (n: number) =>
  `95000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("the portal route admits only listed requests from people who may make them", async () => {
  const env = {
    PORTAL_DATA_BACKEND: "control-plane",
    PORTAL_COOKIE_SECURE: "false",
    PORTAL_PUBLIC_ORIGIN: "https://portal.example",
  };
  const previous = new Map(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  fixture.writtenSession = {
    userId: "actor-a",
    tenantId: id(10),
    role: "tenant_owner",
    csrfToken: "synthetic-csrf",
  };
  const calls: unknown[][] = (fixture.writtenCalls = []);
  type Method = "GET" | "POST" | "PUT" | "DELETE";
  const invoke = (
    method: Method,
    suffix = "",
    value?: unknown,
    changed: Record<string, string> = {},
  ) =>
    route[method](
      new Request(
        `${env.PORTAL_PUBLIC_ORIGIN}/api/message-templates${suffix}`,
        {
          method,
          headers: {
            cookie: "wasalx_session=synthetic-cookie",
            origin: env.PORTAL_PUBLIC_ORIGIN,
            "content-type": "application/json",
            "x-wasalx-csrf": "synthetic-csrf",
            ...changed,
          },
          ...(method === "POST" || method === "PUT"
            ? {
                body: typeof value === "string" ? value : JSON.stringify(value),
              }
            : {}),
        },
      ),
      {
        params: Promise.resolve({
          path: suffix.split("?")[0]!.split("/").filter(Boolean),
        }),
      },
    );
  try {
    const body = { any: "body" };
    const accepted: Array<[Method, string, unknown]> = [
      ["GET", "", undefined],
      ["POST", "", body],
      ["PUT", `/${id(1)}`, body],
      ["DELETE", `/${id(1)}`, undefined],
      ["POST", `/${id(1)}/submit`, body],
      ["POST", `/${id(1)}/check`, body],
    ];
    for (const [method, suffix, value] of accepted) {
      const response = await invoke(method, suffix, value);
      assert.equal(response.status, 200, `${method} ${suffix}`);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/u);
      const call = calls.at(-1)!;
      // The workspace comes from the session, never from the request.
      assert.equal((call[0] as { tenantId: string }).tenantId, id(10));
      assert.deepEqual(call.slice(1, 4), [suffix.slice(1), method, value]);
    }
    assert.equal((await invoke("GET", `?cursor=${id(3)}`)).status, 200);
    assert.equal(calls.at(-1)![4], id(3));

    const count = calls.length;
    const refused: Array<
      [number, Method, string, unknown?, Record<string, string>?]
    > = [
      [401, "GET", "", undefined, { cookie: "" }],
      [403, "POST", "", body, { "x-wasalx-csrf": "wrong" }],
      [
        403,
        "DELETE",
        `/${id(1)}`,
        undefined,
        { origin: "https://else.example" },
      ],
      [400, "GET", "?cursor=bad"],
      [400, "POST", "", "{"],
      [400, "POST", "", "x".repeat(70_000)],
      [404, "PUT", "", body],
      [404, "GET", `/${id(1)}`],
      [404, "POST", `/${id(1)}/delete`, body],
      [404, "POST", "/not-an-id/submit", body],
      [404, "POST", `/${id(1)}/submit/more`, body],
    ];
    for (const [status, method, suffix, value, changed] of refused)
      assert.equal(
        (await invoke(method, suffix, value, changed)).status,
        status,
        `${method} ${suffix}`,
      );
    fixture.writtenSession.role = "auditor";
    assert.equal((await invoke("POST", "", body)).status, 403);
    assert.equal(calls.length, count);
    assert.equal((await invoke("GET")).status, 200);

    fixture.writtenSession.role = "tenant_owner";
    fixture.writtenFailure = { code: "TEMPLATE_CHANGED", status: 409 };
    const conflict = await invoke("PUT", `/${id(1)}`, body);
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { code: "TEMPLATE_CHANGED" });
    fixture.writtenFailure = { code: "INTERNAL_DETAIL", status: 500 };
    assert.deepEqual(await (await invoke("GET")).json(), {
      code: "TEMPLATE_UNAVAILABLE",
    });
  } finally {
    delete fixture.writtenFailure;
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});

test("each status offers only what Meta accepts next", () => {
  const on = (
    changed: Partial<MessageTemplateSubmission>,
  ): MessageTemplateSubmission => ({
    connectionId: id(1),
    state: "SUBMITTED",
    current: true,
    status: "APPROVED",
    category: "UTILITY",
    reason: null,
    quality: null,
    error: null,
    checkedAt: null,
    ...changed,
  });
  const cases: Array<
    [
      MessageTemplateSubmission | undefined,
      string,
      "new" | "change" | null,
      boolean,
    ]
  > = [
    [undefined, "draft", "new", false],
    [on({ state: "RUNNING", status: null }), "sending", null, false],
    [on({ state: "OUTCOME_UNKNOWN" }), "unknown", null, true],
    [on({ state: "FAILED", status: null }), "failed", "new", false],
    [on({}), "approved", null, true],
    [on({ current: false }), "approved", "change", true],
    [on({ state: "FAILED" }), "approved", "change", true],
    [on({ current: false, status: "PENDING" }), "review", null, true],
    [on({ current: false, status: "REJECTED" }), "rejected", "change", true],
    [on({ current: false, status: "DISABLED" }), "disabled", null, true],
    [on({ status: "DELETED" }), "deleted", "new", true],
    [on({ status: "SOMETHING_NEW" }), "other", null, true],
  ];
  for (const [submission, state, send, check] of cases) {
    assert.equal(templateState(submission), state);
    assert.deepEqual(templateActions(submission), { send, check }, state);
  }
});

test("names, previews and failures are made readable", () => {
  assert.equal(templateName("Order Ready - 2!"), "order_ready_2");
  assert.deepEqual(
    templatePreview({ body: "A {{1}} b {{2}}.", examples: ["x"] }),
    [
      { text: "A ", blank: false },
      { text: "x", blank: true },
      { text: " b ", blank: false },
      { text: "{{2}}", blank: true },
      { text: ".", blank: false },
    ],
  );
  assert.equal(
    failureKey("TEMPLATE_BUSY"),
    "messageTemplates.failure.TEMPLATE_BUSY",
  );
  assert.equal(failureKey("else"), "messageTemplates.failure.other");
});
