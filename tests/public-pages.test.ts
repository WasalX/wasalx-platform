import assert from "node:assert/strict";
import test from "node:test";
import { POST } from "../app/api/access-requests/route.ts";
import { arabicPublicMessages } from "../lib/i18n/messages/ar/public.ts";
import { englishPublicMessages } from "../lib/i18n/messages/en/public.ts";
import { helpTopics } from "../lib/public-content/help.ts";
import { DEFAULT_LEGAL_TEXT } from "../lib/public-content/legal.ts";
import { allowedPlatformProxyRoute } from "../lib/platform-proxy-routes.ts";
import { legalDocument } from "../lib/public-site.ts";
import {
  checkServiceStatus,
  readPublicStatusPayload,
} from "../lib/service-status.ts";
import { parseAccessRequest } from "../packages/core/src/access-request.ts";
import {
  COMPANY_DETAIL_NAMES,
  companyDetailKeys,
  legalSections,
  missingCompanyDetails,
  parseCompanyDetails,
  parseLegalText,
} from "../packages/core/src/public-site.ts";
import { PLATFORM_PERMISSION } from "../services/control-api/dist/platform-operator-auth.js";
import { PublicSiteEditorController } from "../services/control-api/dist/public-site-editor.controller.js";
import {
  AccessRequestReviewController,
  PublicSiteController,
} from "../services/control-api/dist/public-site.controller.js";

const emptyStatus = {
  components: [],
  incidents: [],
  maintenance: [],
  notices: [],
};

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
    publicStatusOverview: async () => ({
      ...emptyStatus,
      updatedBy: "private",
      workspace: "outage",
    }),
  };
  assert.deepEqual(await build(healthy).status(), {
    ...emptyStatus,
    workspace: "operational",
    messaging: "operational",
  });
  assert.deepEqual(await build(healthy, false, false).status(), {
    ...emptyStatus,
    workspace: "degraded",
    messaging: "outage",
  });
  assert.deepEqual(
    await build({
      ...healthy,
      publicMessagingState: async () => "private",
      publicStatusOverview: async () => ({
        ...emptyStatus,
        notices: [{ scope: "TENANT", tenantId: id }],
      }),
    }).status(),
    { workspace: "operational", messaging: "unknown" },
  );
  const down = async () => {
    throw new Error("database password in a driver message");
  };
  assert.deepEqual(
    await build({
      ready: down,
      publicMessagingState: down,
      publicStatusOverview: down,
    }).status(),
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
      {
        controlApi: answer(
          api && !(api instanceof Error) ? { ...emptyStatus, ...api } : api,
        ),
        signIn: answer(signIn),
      },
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

test("public status accepts the database-supported notice body boundary", async () => {
  const response = new Response(
    JSON.stringify({
      workspace: "operational",
      messaging: "operational",
      components: [],
      incidents: [],
      maintenance: [],
      notices: [
        {
          id,
          version: 1,
          scope: "GLOBAL",
          tenantId: null,
          title: { en: "Update", ar: "تحديث" },
          body: { en: "x".repeat(2_000), ar: "س".repeat(2_000) },
          startsAt: "2026-12-25T07:00:00Z",
          endsAt: null,
          autoClearAt: null,
          acknowledgementRequired: false,
          acknowledgedAt: null,
        },
      ],
    }),
    { headers: { "content-type": "application/json" } },
  );
  const payload = await readPublicStatusPayload(response);
  const notice = payload.notices[0]!;
  assert.equal(notice.body.en.length, 2_000);
});

test("operators reach only the review commands, with a checked cursor and state", () => {
  assert.ok(allowedPlatformProxyRoute("GET", "access-requests"));
  assert.ok(allowedPlatformProxyRoute("POST", `access-requests/${id}/state`));
  assert.ok(allowedPlatformProxyRoute("POST", `access-requests/${id}/delete`));
  assert.ok(allowedPlatformProxyRoute("POST", `access-requests/${id}/resume`));
  assert.ok(!allowedPlatformProxyRoute("GET", `access-requests/${id}/resume`));
  assert.ok(!allowedPlatformProxyRoute("POST", "access-requests"));
  assert.ok(!allowedPlatformProxyRoute("GET", `access-requests/${id}`));
  const calls: unknown[][] = [];
  const record = (...values: unknown[]) => {
    calls.push(values);
  };
  const controller = new AccessRequestReviewController(
    {
      accessRequests: record,
      setAccessRequestState: record,
      deleteAccessRequest: record,
    } as never,
    {} as never,
  );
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

const complete = {
  "legalName.en": "Example Trading",
  "legalName.ar": "شركة المثال",
  registrationNumber: "1000000000",
  "address.en": "Example Street",
  "address.ar": "شارع المثال",
  contactEmail: "contact@example.invalid",
  "hosting.en": "Example Cloud",
  "hosting.ar": "سحابة المثال",
  backupDays: "30",
  exportDays: "14",
  "governingLaw.en": "Example law",
  "governingLaw.ar": "نظام المثال",
  prevailingLanguage: "ar",
};

test("public text matches between English and Arabic, and the default legal text never shows a gap", () => {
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
  assert.deepEqual(shape(helpTopics.ar), shape(helpTopics.en));
  assert.deepEqual(missingCompanyDetails(complete), []);
  assert.deepEqual(parseCompanyDetails(complete), {
    ok: true,
    content: complete,
  });
  for (const kind of ["terms", "privacy"] as const) {
    assert.deepEqual(parseLegalText(DEFAULT_LEGAL_TEXT[kind]), {
      ok: true,
      content: DEFAULT_LEGAL_TEXT[kind],
    });
    // Nothing filled in, everything filled in, and each detail missing on its own.
    for (const content of [
      {},
      complete,
      ...COMPANY_DETAIL_NAMES.map((name) =>
        Object.fromEntries(
          Object.entries(complete).filter(
            ([key]) => !companyDetailKeys(name).includes(key),
          ),
        ),
      ),
    ]) {
      const site = {
        company: { version: 1, content, effectiveFrom: null },
      } as Parameters<typeof legalDocument>[0];
      const en = legalDocument(site, kind, "en").sections;
      const ar = legalDocument(site, kind, "ar").sections;
      assert.deepEqual(shape(ar), shape(en));
      assert.ok(en.length > 5);
      for (const { title, body } of [...en, ...ar])
        for (const words of [title, ...body].flat())
          assert.doesNotMatch(words, /[[\]{}|]|undefined| {2}| [.,،:;]/u);
    }
  }
  assert.deepEqual(
    Object.keys(arabicPublicMessages),
    Object.keys(englishPublicMessages),
  );
  assert.doesNotMatch(
    JSON.stringify([
      englishPublicMessages,
      arabicPublicMessages,
      helpTopics,
      DEFAULT_LEGAL_TEXT,
    ]),
    /zammad|\bwaha\b|gows|control plane/iu,
  );
});

test("legal text drops a line that needs a missing detail, and rejects text that can't be shown", () => {
  const text = `## One
{legalName|The company} runs this.
Ask by {contactEmail}.
- first
- registered as {registrationNumber}

## Two
{governingLaw}`;
  assert.deepEqual(legalSections(text, "en", {}), [
    {
      id: "section-1",
      title: "One",
      body: ["The company runs this.", ["first"]],
    },
  ]);
  assert.deepEqual(
    legalSections(text, "ar", complete).map(({ body }) => body),
    [
      [
        "شركة المثال runs this.",
        "Ask by contact@example.invalid.",
        ["first", "registered as 1000000000"],
      ],
      ["نظام المثال"],
    ],
  );
  const problem = (en: string) => {
    const parsed = parseLegalText({ en, ar: "## عنوان\nنص" });
    return parsed.ok ? null : parsed.problems.en;
  };
  assert.equal(problem("## A\r\ntext  \n"), null);
  assert.equal(problem(" \n"), "empty");
  assert.equal(problem("text"), "heading");
  assert.equal(problem("## A\n{companyName}"), "detail");
  assert.equal(problem("## A\n{legalName"), "detail");
  assert.equal(problem("## A\n{constructor}"), "detail");
  assert.equal(problem("## A\n\u202etext"), "characters");
  assert.equal(problem(`## A\n${"a".repeat(14_000)}`), "tooLong");
  assert.deepEqual(
    parseCompanyDetails({
      contactEmail: "nobody",
      backupDays: "0",
      prevailingLanguage: "fr",
      "legalName.en": "  ",
    }),
    {
      ok: false,
      invalid: ["contactEmail", "backupDays", "prevailingLanguage"],
    },
  );
  assert.deepEqual(parseCompanyDetails({ owner: "x" }), {
    ok: false,
    invalid: [],
  });
});

test("operators save only checked public text", () => {
  const calls: unknown[][] = [];
  const record = (...values: unknown[]) => {
    calls.push(values);
  };
  const controller = new PublicSiteEditorController({
    savePublicSite: record,
    publicSiteHistory: record,
    publicSiteVersion: record,
  } as never);
  const request = {
    platformOperator: { subject: "operator" },
    id: "request",
  } as never;
  const content = { en: "## A\ntext", ar: "## أ\nنص" };
  const terms = { expectedVersion: 0, content, effectiveFrom: "2030-01-31" };
  controller.save(request, "terms", terms);
  controller.save(request, "company", {
    expectedVersion: 2,
    content: { registrationNumber: " 1 " },
  });
  assert.deepEqual(
    calls.map(([input]) => input),
    [
      {
        kind: "terms",
        expectedVersion: 0,
        content,
        effectiveFrom: "2030-01-31",
      },
      {
        kind: "company",
        expectedVersion: 2,
        content: { registrationNumber: "1" },
        effectiveFrom: null,
      },
    ],
  );
  for (const [kind, body] of [
    ["terms", null],
    ["terms", { ...terms, effectiveFrom: "2030-02-30" }],
    ["terms", { ...terms, effectiveFrom: undefined }],
    ["terms", { ...terms, expectedVersion: -1 }],
    ["terms", { ...terms, extra: true }],
    ["terms", { ...terms, content: { en: content.en } }],
    ["company", { ...terms, content: {} }],
    ["company", { expectedVersion: 0, content: { contactEmail: "x" } }],
  ] as const)
    assert.throws(() => controller.save(request, kind, body), /invalid/u);
  assert.throws(() => controller.save(request, "help", terms), /not found/u);
  assert.throws(() => controller.history("terms", "0"), /invalid/u);
  assert.throws(() => controller.version("terms", "x"), /invalid/u);
  assert.equal(calls.length, 2);
  assert.ok(allowedPlatformProxyRoute("GET", "public-site"));
  assert.ok(allowedPlatformProxyRoute("GET", "public-site/terms/history"));
  assert.ok(allowedPlatformProxyRoute("GET", "public-site/company/versions/3"));
  assert.ok(allowedPlatformProxyRoute("POST", "public-site/privacy"));
  assert.ok(!allowedPlatformProxyRoute("POST", "public-site"));
  assert.ok(!allowedPlatformProxyRoute("GET", "public-site/help/history"));
});

test("a legal page keeps the last known text and never falls back to the default after a failure", async (context) => {
  const names = ["PORTAL_DATA_BACKEND", "CONTROL_API_URL"] as const;
  const previous = names.map((name) => process.env[name]);
  context.after(() =>
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }),
  );
  process.env.PORTAL_DATA_BACKEND = "control-plane";
  process.env.CONTROL_API_URL = "http://control-api.invalid";
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const saved = { company: { version: 1, content: complete } };
  let up = false;
  let calls = 0;
  context.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    return up ? Response.json(saved) : new Response(null, { status: 503 });
  });
  const { publicContactEmail, readPublicSite } =
    await import("../lib/public-site.ts");
  assert.equal(await readPublicSite(), null);
  up = true;
  assert.equal(await readPublicSite(), null);
  context.mock.timers.tick(5_000);
  assert.deepEqual(await readPublicSite(), saved);
  await readPublicSite();
  assert.equal(calls, 2);
  up = false;
  context.mock.timers.tick(31_000);
  assert.deepEqual(await readPublicSite(), saved);
  assert.equal(calls, 3);
  assert.equal(await publicContactEmail(), "contact@example.invalid");
});

test("every operator endpoint for the public pages names its permission", () => {
  for (const [controller, permission] of [
    [AccessRequestReviewController, "workspaces:manage"],
    [PublicSiteEditorController, "settings:manage"],
  ] as const)
    for (const name of Object.getOwnPropertyNames(controller.prototype))
      if (name !== "constructor")
        assert.equal(
          Reflect.getMetadata(
            PLATFORM_PERMISSION,
            Reflect.get(controller.prototype, name) as object,
          ),
          permission,
          name,
        );
});
