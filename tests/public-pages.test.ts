import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { POST } from "../app/api/access-requests/route.ts";
import { arabicPublicMessages } from "../lib/i18n/messages/ar/public.ts";
import { englishPublicMessages } from "../lib/i18n/messages/en/public.ts";
import { helpTopics } from "../lib/public-content/help.ts";
import { privacyPolicy, termsOfService } from "../lib/public-content/legal.ts";
import { allowedPlatformProxyRoute } from "../lib/platform-proxy-routes.ts";
import { checkServiceStatus } from "../lib/service-status.ts";
import { parseAccessRequest } from "../packages/core/src/access-request.ts";
import {
  AccessRequestReviewController,
  PublicSiteController,
} from "../services/control-api/dist/public-site.controller.js";

const valid = {
  fullName: " Synthetic Person ",
  email: "Person@Example.invalid",
  organization: "Example",
  teamSize: "6-20",
  message: "Line one\r\nLine two",
  locale: "ar",
};
const id = "10000000-0000-4000-8000-000000000001";

test("an access request is normalized once and names each field to correct", () => {
  assert.deepEqual(parseAccessRequest(valid), {
    ok: true,
    request: {
      ...valid,
      fullName: "Synthetic Person",
      email: "person@example.invalid",
      message: "Line one\nLine two",
    },
  });
  assert.deepEqual(parseAccessRequest({ locale: "en" }), {
    ok: false,
    invalid: ["fullName", "email", "organization", "teamSize"],
  });
  for (const email of [
    "person",
    "person@host",
    "a b@example.invalid",
    "a@b@example.invalid",
    "a@example.",
    `${"a".repeat(250)}@example.invalid`,
  ])
    assert.deepEqual(
      parseAccessRequest({ ...valid, email }),
      { ok: false, invalid: ["email"] },
      email,
    );
  assert.deepEqual(parseAccessRequest({ ...valid, message: "a\u0000b" }), {
    ok: false,
    invalid: ["message"],
  });
  assert.deepEqual(
    parseAccessRequest({ ...valid, message: "a".repeat(2_001) }),
    { ok: false, invalid: ["message"] },
  );
  assert.deepEqual(parseAccessRequest({ ...valid, extra: true }), {
    ok: false,
    invalid: [],
  });
});

test("the public form route validates, drops bots and passes on only known outcomes", async (context) => {
  const forwarded: unknown[] = [];
  let upstream = 202;
  context.mock.method(
    globalThis,
    "fetch",
    async (_url: URL, init: RequestInit) => {
      forwarded.push(JSON.parse(String(init.body)));
      return Response.json({ detail: "internal" }, { status: upstream });
    },
  );
  const previous = process.env.CONTROL_API_URL;
  context.after(() => {
    if (previous === undefined) delete process.env.CONTROL_API_URL;
    else process.env.CONTROL_API_URL = previous;
  });
  process.env.CONTROL_API_URL = "http://control-api.invalid";
  const send = async (body: unknown, type = "application/json") => {
    const response = await POST(
      new Request("http://portal.invalid/api/access-requests", {
        method: "POST",
        headers: { "content-type": type },
        body: JSON.stringify(body),
      }),
    );
    return [response.status, await response.json()];
  };
  assert.deepEqual(await send(valid, "text/plain"), [
    400,
    { code: "ACCESS_REQUEST_INVALID", fields: [] },
  ]);
  assert.deepEqual(await send({ ...valid, email: "x" }), [
    400,
    { code: "ACCESS_REQUEST_INVALID", fields: ["email"] },
  ]);
  assert.deepEqual(await send({ ...valid, website: "https://spam.invalid" }), [
    202,
    { accepted: true },
  ]);
  assert.equal(forwarded.length, 0);
  assert.deepEqual(await send({ ...valid, website: "" }), [
    202,
    { accepted: true },
  ]);
  assert.equal(
    (forwarded[0] as { email: string }).email,
    "person@example.invalid",
  );
  upstream = 429;
  assert.deepEqual(await send(valid), [429, { code: "ACCESS_REQUEST_LIMIT" }]);
  upstream = 500;
  assert.deepEqual(await send(valid), [
    503,
    { code: "ACCESS_REQUEST_UNAVAILABLE" },
  ]);
});

test("the control API reports coarse service states and maps form failures", async () => {
  const build = (database: object, redis = true, secrets = true) =>
    new PublicSiteController(
      database as never,
      { ready: async () => redis } as never,
      { ready: async () => secrets } as never,
    );
  const healthy = {
    ready: async () => true,
    publicMessagingState: async () => "operational",
  };
  assert.deepEqual(await build(healthy).status(), {
    workspace: "operational",
    messaging: "operational",
  });
  assert.deepEqual(await build(healthy, false, false).status(), {
    workspace: "degraded",
    messaging: "outage",
  });
  const down = async () => {
    throw new Error("database password in a driver message");
  };
  assert.deepEqual(
    await build({ ready: down, publicMessagingState: down }).status(),
    { workspace: "outage", messaging: "unknown" },
  );
  const failing = (code: string) =>
    build({
      submitAccessRequest: async () => {
        throw Object.assign(new Error("x"), { code });
      },
    }).requestAccess(valid);
  await assert.rejects(
    failing("54000"),
    (error: { getStatus(): number }) => error.getStatus() === 429,
  );
  await assert.rejects(
    failing("08006"),
    (error: { getStatus(): number }) => error.getStatus() === 503,
  );
  await assert.rejects(
    build({}).requestAccess({}),
    (error: { getStatus(): number }) => error.getStatus() === 400,
  );
});

test("the status page never reports an unchecked service as working", async () => {
  const now = new Date("2026-12-25T07:00:00.000Z");
  const check = async (
    api: Record<string, unknown> | null | Error,
    signIn: boolean | Error,
  ) => {
    const answer =
      <T>(value: T | Error) =>
      async () => {
        if (value instanceof Error) throw value;
        return value;
      };
    const { overall, services } = await checkServiceStatus(
      { controlApi: answer(api), signIn: answer(signIn) },
      now,
    );
    return [overall, services.workspace, services.signIn, services.messaging];
  };
  assert.deepEqual(
    await check({ workspace: "operational", messaging: "operational" }, true),
    ["operational", "operational", "operational", "operational"],
  );
  assert.deepEqual(
    await check({ workspace: "operational", messaging: "degraded" }, true),
    ["degraded", "operational", "operational", "degraded"],
  );
  assert.deepEqual(
    await check({ workspace: "operational", messaging: "invented" }, true),
    ["unknown", "operational", "operational", "unknown"],
  );
  assert.deepEqual(
    await check({ workspace: "operational", messaging: "unused" }, true),
    ["operational", "operational", "operational", undefined],
  );
  assert.deepEqual(await check(new Error("timeout"), new Error("timeout")), [
    "outage",
    "outage",
    "outage",
    "unknown",
  ]);
  assert.deepEqual(await check(null, true), [
    "outage",
    "outage",
    "operational",
    "unknown",
  ]);
});

test("operators reach only the review commands, with a checked cursor and state", () => {
  assert.ok(allowedPlatformProxyRoute("GET", "access-requests"));
  assert.ok(allowedPlatformProxyRoute("POST", `access-requests/${id}/state`));
  assert.ok(allowedPlatformProxyRoute("POST", `access-requests/${id}/delete`));
  assert.ok(!allowedPlatformProxyRoute("POST", "access-requests"));
  assert.ok(!allowedPlatformProxyRoute("GET", `access-requests/${id}`));
  const calls: unknown[][] = [];
  const record = (...values: unknown[]) => {
    calls.push(values);
  };
  const controller = new AccessRequestReviewController({
    accessRequests: record,
    setAccessRequestState: record,
    deleteAccessRequest: record,
  } as never);
  const request = {
    platformOperator: { subject: "operator" },
    id: "request",
  } as never;
  controller.list(request, "closed", `2026-12-25T07:00:00.123456Z_${id}`);
  assert.deepEqual(calls[0]![0], {
    open: false,
    cursorTime: "2026-12-25T07:00:00.123456Z",
    cursorId: id,
  });
  for (const [view, cursor] of [
    ["all", undefined],
    ["open", id],
    ["open", `2026-99-25T07:00:00.123456Z_${id}`],
  ] as const)
    assert.throws(() => controller.list(request, view, cursor), /invalid/u);
  for (const body of [
    null,
    {},
    { state: "NEW", expectedVersion: 1 },
    { state: "ACCEPTED", expectedVersion: 0 },
    { state: "ACCEPTED", expectedVersion: 1, extra: 1 },
  ])
    assert.throws(() => controller.setState(request, id, body), /invalid/u);
  assert.throws(() => controller.remove(request, "x"), /invalid/u);
  assert.equal(calls.length, 1);
});

test("public text matches between English and Arabic, and unapproved legal text stays a marked draft", async () => {
  const shape = (
    sections: readonly {
      id: string;
      body: readonly (string | readonly string[])[];
    }[],
  ) =>
    sections.map(({ id: section, body }) => [
      section,
      body.map((block) => (typeof block === "string" ? "text" : block.length)),
    ]);
  for (const sections of [
    helpTopics,
    termsOfService.sections,
    privacyPolicy.sections,
  ])
    assert.deepEqual(shape(sections.ar), shape(sections.en));
  assert.deepEqual(
    Object.keys(arabicPublicMessages),
    Object.keys(englishPublicMessages),
  );
  const all = JSON.stringify([
    englishPublicMessages,
    arabicPublicMessages,
    helpTopics,
    termsOfService,
    privacyPolicy,
  ]);
  assert.doesNotMatch(all, /zammad|\bwaha\b|gows|control plane/iu);
  // An approved document cannot still contain a bracketed gap.
  for (const document of [termsOfService, privacyPolicy])
    if (document.effectiveFrom)
      assert.doesNotMatch(
        JSON.stringify(document.sections),
        /\[(?:Confirm|Legal|List|تأكيد|تلزم|إدراج|legal entity|اسم الكيان)/u,
      );
  const page = await readFile(
    new URL("../app/public-pages/LegalPage.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    page,
    /document\.effectiveFrom\s*\?\s*\{\}\s*:\s*\{ robots: \{ index: false/u,
  );
});
