import assert from "node:assert/strict";
import test from "node:test";
import {
  PortalWorkspaceController,
  validateWorkspaceRequest,
} from "../services/control-api/dist/portal-workspace.controller.js";
import { InboundProcessor } from "../services/connector-worker/dist/services/connector-worker/src/inbound-processor.js";
import { InboundRepository } from "../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const instanceId = "11000000-0000-4000-8000-000000000001";
const principal = {
  tenantId,
  userId: "30000000-0000-4000-8000-000000000003",
  email: "owner@example.invalid",
  subject: "staff-subject",
  role: "tenant_owner",
  authenticatedAt: Math.floor(Date.now() / 1000),
  authenticationMethods: ["mfa"],
};
const actor = {
  instance_id: instanceId,
  native_user_id: "12",
  revision: 4,
  base_url: "https://case.example.test",
  service_secret_reference: "synthetic-secret",
  privacy_secret_reference: "synthetic-privacy",
};
const rating = {
  operation: "RATING_SAVE",
  input: {
    operation_id: tenantId,
    expected_version: "0",
    enabled: true,
    question_en: "Rate us 1 to 5",
    question_ar: "قيّمنا من 1 إلى 5",
    delay_minutes: 0,
    team_ids: [],
  },
};
const period = { from: "2026-12-01", to: "2026-12-07" };

function controller(t, enabled = true) {
  const previous = {
    issuer: process.env.OIDC_ISSUER,
    audience: process.env.OIDC_AUDIENCE,
  };
  process.env.OIDC_ISSUER = "https://identity.example.test";
  process.env.OIDC_AUDIENCE = "wasalx-api";
  t.after(() => {
    for (const [name, value] of [
      ["OIDC_ISSUER", previous.issuer],
      ["OIDC_AUDIENCE", previous.audience],
    ])
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  return new PortalWorkspaceController(
    {
      rows: async () => [actor],
      withTenant: async (_tenant, block) =>
        block({
          query: async () => ({
            rows: [{ privileged_reauth_minutes: 15, enabled }],
          }),
        }),
    },
    {
      resolveCredentials: async () => ({
        apiToken: "synthetic-token",
        jwtSecret: "synthetic-signing-secret",
      }),
    },
  );
}

test("reports reach the help desk only for supervisors, administrators and owners", async (t) => {
  const instance = controller(t);
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return Response.json({ totals: {} });
  });
  for (const role of ["agent", "auditor"])
    await assert.rejects(
      () =>
        instance.execute(
          { principal: { ...principal, role } },
          { operation: "REPORT_SUMMARY", input: period },
        ),
      (error) =>
        error.getStatus() === 403 &&
        error.message === "Reports are unavailable",
    );
  assert.equal(sent.length, 0);
  for (const role of ["supervisor", "tenant_admin", "tenant_owner"])
    assert.deepEqual(
      await instance.execute(
        { principal: { ...principal, role } },
        { operation: "REPORT_SUMMARY", input: period },
      ),
      { totals: {} },
    );
  assert.deepEqual(
    sent.map(({ operation, input }) => ({ operation, input })),
    Array(3).fill({ operation: "REPORT_SUMMARY", input: period }),
  );
  await instance.execute(
    { principal: { ...principal, role: "agent" } },
    { operation: "WAITING_SUMMARY", input: {} },
  );
  assert.equal(sent.at(-1).operation, "WAITING_SUMMARY");
});

test("a workspace without the reports feature never reaches the help desk", async (t) => {
  const instance = controller(t, false);
  t.mock.method(globalThis, "fetch", async () =>
    assert.fail("no request is sent"),
  );
  await assert.rejects(
    instance.execute(
      { principal: { ...principal, role: "tenant_owner" } },
      { operation: "REPORT_SUMMARY", input: period },
    ),
    (error) =>
      error.getStatus() === 403 &&
      error.getResponse().code === "FEATURE_DISABLED",
  );
});

test("rating settings need the settings permission, and saving needs recent privileged sign-in", async (t) => {
  const instance = controller(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ state: "APPLIED", version: "1" });
  });
  for (const role of ["tenant_admin", "supervisor", "agent", "auditor"])
    await assert.rejects(
      () => instance.execute({ principal: { ...principal, role } }, rating),
      (error) => error.getStatus() === 403,
    );
  for (const role of ["agent"])
    await assert.rejects(
      () =>
        instance.execute(
          { principal: { ...principal, role } },
          { operation: "RATING_SHOW", input: {} },
        ),
      (error) => error.getStatus() === 403,
    );
  await assert.rejects(
    () =>
      instance.execute(
        {
          principal: {
            ...principal,
            authenticatedAt: principal.authenticatedAt - 7200,
          },
        },
        rating,
      ),
    (error) =>
      error.getStatus() === 403 &&
      error.getResponse().code === "REAUTHENTICATION_REQUIRED",
  );
  assert.equal(calls, 0);
  await instance.execute(
    { principal: { ...principal, role: "supervisor" } },
    { operation: "RATING_SHOW", input: {} },
  );
  assert.deepEqual(await instance.execute({ principal }, rating), {
    state: "APPLIED",
    version: "1",
  });
  assert.equal(calls, 2);
});

test("a lost rating save is unknown and is never repeated", async (t) => {
  const instance = controller(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    throw new Error("socket lost after commit");
  });
  await assert.rejects(
    () => instance.execute({ principal }, rating),
    (error) =>
      error.getStatus() === 503 &&
      error.getResponse().code === "WORKSPACE_OUTCOME_UNKNOWN",
  );
  assert.equal(calls, 1);
  assert.throws(
    () => validateWorkspaceRequest({ operation: "RATING_DELETE", input: {} }),
    /request/i,
  );
});

function inbound(
  t,
  {
    text = " ٥ ",
    question = { ticketId: "42", articleId: "77" },
    response = () => Response.json({ captured: true }),
  } = {},
) {
  const completed = [],
    failures = [],
    requests = [],
    lookups = [];
  const event = {
    id: "event-1",
    tenantId: "t1",
    connectionId: "20000000-0000-4000-8000-000000000001",
    provider: "waha",
    providerEventId: "event-1",
    eventType: "message.any",
    attempts: 1,
    payload: {
      event: "message.any",
      payload: {
        id: "message-1",
        from: "12025550102@c.us",
        body: text,
        timestamp: 1_765_000_000,
      },
    },
  };
  const repository = {
    claim: async () => [event],
    messageIsWithinAdmissionWindow: async () => true,
    directContext: async () => ({
      assignmentId: "a1",
      zammadGroup: "2",
      zammadBaseUrl: "https://case.example.test",
      zammadSecretReference: "secret",
    }),
    lastDeliveredTicketArticle: async (_event, chat) => {
      lookups.push(chat);
      return question;
    },
    processDirectMessage: async () => {
      throw new Error("normal path");
    },
    complete: async (_event, _lease, ...result) => completed.push(result),
    fail: async (_event, _lease, retryable) => failures.push(retryable),
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const request = {
      path: new URL(url).pathname,
      method: options.method ?? "GET",
      body: options.body && JSON.parse(options.body),
    };
    requests.push(request);
    if (request.path.endsWith("/rating-answers")) return response();
    return new Response("{}", { status: 422 });
  });
  const run = () =>
    new InboundProcessor(repository, {
      resolve: async () => ({ token: "synthetic-token" }),
    }).drainTenant("t1");
  return { run, completed, failures, requests, lookups };
}

test("a lone number after the delivered question is stored without touching the case or the bot", async (t) => {
  const state = inbound(t);
  assert.deepEqual(await state.run(), { events: 1, acknowledgements: 0 });
  assert.deepEqual(state.completed, [
    ["PROCESSED", true, "CUSTOMER_RATING_RECORDED"],
  ]);
  assert.deepEqual(state.failures, []);
  assert.deepEqual(state.requests, [
    {
      path: "/api/v1/wasalx/tickets/42/rating-answers",
      method: "POST",
      body: {
        article_id: "77",
        connection_id: "20000000-0000-4000-8000-000000000001",
        chat_id: "12025550102@c.us",
        message_id: "message-1",
        text: " ٥ ",
        received_at: new Date(1_765_000_000_000).toISOString(),
      },
    },
  ]);
});

for (const [name, options, asked] of [
  ["other text", { text: "5 days please" }, false],
  ["a number out of range", { text: "6" }, false],
  [
    "a number when the last message was not a person's delivered reply",
    { question: null },
    false,
  ],
  [
    "a number that the help desk did not ask for",
    { response: () => Response.json({ captured: false }) },
    true,
  ],
  [
    "a number for an older add-on without the route",
    { response: () => new Response("{}", { status: 404 }) },
    true,
  ],
])
  test(`${name} stays on the normal path`, async (t) => {
    const state = inbound(t, options);
    await state.run();
    assert.equal(
      state.requests.some((request) =>
        request.path.endsWith("/rating-answers"),
      ),
      asked,
    );
    assert.ok(
      state.requests.some((request) =>
        request.path.startsWith("/api/v1/users"),
      ),
      "the message continues to its conversation",
    );
    assert.deepEqual(state.completed, []);
  });

test("an unavailable help desk retries the answer instead of reopening the case", async (t) => {
  const state = inbound(t, {
    response: () => new Response("{}", { status: 503 }),
  });
  await state.run();
  assert.deepEqual(state.failures, [true]);
  assert.equal(state.requests.length, 1);
});

test("only the last delivered human ticket message can be the question", async () => {
  let row;
  const repository = new InboundRepository({
    connect: async () => ({
      release() {},
      query: async (sql, values) => {
        if (!sql.includes("FROM delivery_outbox"))
          return { rows: [], rowCount: 0 };
        assert.match(sql, /ORDER BY created_at DESC,id DESC LIMIT 1/u);
        assert.match(
          sql,
          /state IN \('SENT','DELIVERED','READ'\) AND direct_origin='HUMAN'/u,
        );
        assert.deepEqual(values, ["t1", "c1", "chat"]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      },
    }),
  });
  const event = { tenantId: "t1", connectionId: "c1" };
  assert.equal(
    await repository.lastDeliveredTicketArticle(event, "chat"),
    null,
  );
  row = { ticket_id: "42", article_id: "77", delivered: false };
  assert.equal(
    await repository.lastDeliveredTicketArticle(event, "chat"),
    null,
  );
  row = { ticket_id: "42", article_id: null, delivered: true };
  assert.equal(
    await repository.lastDeliveredTicketArticle(event, "chat"),
    null,
  );
  row = { ticket_id: "42", article_id: "77", delivered: true };
  assert.deepEqual(await repository.lastDeliveredTicketArticle(event, "chat"), {
    ticketId: "42",
    articleId: "77",
  });
});
