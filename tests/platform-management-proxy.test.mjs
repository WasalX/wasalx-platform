import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { platformRequest } from "../lib/platform-client.ts";
import {
  PLATFORM_SETTING_DEFAULTS,
  PLATFORM_SETTING_KEYS,
} from "../packages/core/src/platform-settings.ts";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { PlatformOperatorGuard } from "../services/control-api/dist/platform-operator-auth.js";
import { PlatformSettingsController } from "../services/control-api/dist/platform-settings.controller.js";
import { PlatformSettingsService } from "../services/control-api/dist/platform-settings.service.js";
import { PlatformStatusController } from "../services/control-api/dist/status.controller.js";
import { PlatformOperationsService } from "../services/control-api/dist/platform-operations.service.js";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "./platform-portal-session-store.ts" &&
      context.parentURL?.endsWith("/lib/platform-request-auth.ts")
    ) {
      return {
        url: 'data:text/javascript,export async function loadStoredPlatformSession(){return {csrfToken:"fixture-csrf",accessToken:"fixture-access"}}',
        shortCircuit: true,
      };
    }
    if (
      context.parentURL &&
      decodeURIComponent(context.parentURL).endsWith(
        "/app/api/platform-console/[...path]/route.ts",
      ) &&
      specifier.startsWith("../../../../lib/") &&
      !specifier.endsWith(".ts")
    ) {
      return nextResolve(
        new URL(`${specifier}.ts`, context.parentURL).href,
        context,
      );
    }
    return nextResolve(specifier, context);
  },
});
const route =
  await import("../app/api/platform-console/[...path]/route.ts").finally(() =>
    hook.deregister(),
  );
const id = "11000000-0000-4000-8000-000000000001";
const operator = { csrfToken: "fixture-csrf" };
const origin = "https://portal.example";
const control = "https://control.example/platform/v1/";
const registry = "settings/registry";
const component = `status/component/${id}`;
const payload = {
  key: "inbox",
  nameEn: "Inbox",
  nameAr: "الوارد",
  descriptionEn: "Messages",
  descriptionAr: "الرسائل",
  state: "OPERATIONAL",
  position: 1,
};
const cookie = "wasalx_platform_session=" + "s".repeat(43);

function fixture(t, upstream) {
  for (const [key, value] of Object.entries({
    PORTAL_DATA_BACKEND: "control-plane",
    PORTAL_COOKIE_SECURE: "false",
    PORTAL_PUBLIC_ORIGIN: origin,
    CONTROL_API_URL: "https://control.example",
    META_WEBHOOK_APPS_FILE: "",
    META_APP_ID: "",
    META_APP_SECRET_REFERENCE: "",
  })) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
  }
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).startsWith("/api/platform-console/")) {
      return invoke(
        init.method,
        url.slice("/api/platform-console/".length),
        init.body,
        init.headers,
      );
    }
    calls.push({ url: String(url), ...init });
    return upstream?.(calls.at(-1)) ?? Response.json({});
  });
  function invoke(
    method,
    path,
    body,
    headers = {
      "content-type": "application/json",
      "x-wasalx-platform-csrf": operator.csrfToken,
    },
  ) {
    return route[method](
      new Request(`${origin}/api/platform-console/${path}`, {
        method,
        headers: { origin, cookie, ...headers },
        body,
      }),
      {
        params: Promise.resolve({
          path: path.split("?")[0].split("/").map(decodeURIComponent),
        }),
      },
    );
  }
  return { calls, invoke };
}

test("registry loads, saves a typed value at its displayed version and returns the updated list", async (t) => {
  let setting = {
    key: "notification_defaults",
    version: 3,
    value: PLATFORM_SETTING_DEFAULTS.notification_defaults,
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const { calls } = fixture(t, async ({ method, body, headers, url }) => {
    const request = {
      platformOperator: { subject: "fixture-operator" },
      id: headers["x-request-id"],
    };
    try {
      return Response.json(
        method === "GET"
          ? await controller.registry()
          : await controller.setPlatformSetting(
              request,
              url.split("/").at(-1),
              JSON.parse(body),
            ),
      );
    } catch (error) {
      return Response.json(error.getResponse(), { status: error.getStatus() });
    }
  });
  const writes = [];
  const controller = new PlatformSettingsController(
    new PlatformSettingsService({
      isConfigured: () => true,
      platformSettings: async () => ({ items: [setting] }),
      setPlatformSetting: async (key, value, version, actor, requestId) => {
        writes.push({ key, value, version, actor, requestId });
        if (version !== setting.version)
          throw Object.assign(new Error(), { code: "40001" });
        setting = { ...setting, value, version: version + 1 };
        return setting;
      },
    }),
  );
  const {
    items: [original],
  } = await platformRequest(operator, registry);
  assert.deepEqual(original, setting);
  const path = `${registry}/${original.key}`;
  const value = { inApp: false, email: true };
  const save = (body) =>
    platformRequest(operator, path, { method: "PUT", body });
  const saved = await save({ value, expectedVersion: original.version });
  assert.deepEqual(saved, { ...original, value, version: 4 });
  assert.deepEqual(await platformRequest(operator, registry), {
    items: [saved],
  });
  assert.deepEqual(
    calls.map(({ method, url }) => [method, url]),
    [
      ["GET", control + registry],
      ["PUT", control + path],
      ["GET", control + registry],
    ],
  );
  assert.deepEqual(writes, [
    {
      key: original.key,
      value,
      version: 3,
      actor: { subject: "fixture-operator" },
      requestId: calls[1].headers["x-request-id"],
    },
  ]);
  await assert.rejects(save({ value: original.value, expectedVersion: 3 }), {
    status: 409,
    code: "PLATFORM_SETTING_CHANGED",
  });
  for (const body of [
    { value },
    { value, expectedVersion: 0 },
    { value, expectedVersion: "4" },
    { value, expectedVersion: 4, actor: "other" },
    { value: { ...value, extra: true }, expectedVersion: 4 },
  ])
    await assert.rejects(save(body), { status: 400 });
  assert.equal(writes.length, 2);
  assert.deepEqual(setting, saved);
});

test("only canonical registry keys and status records reach platform v1, with session authority and no caching", async (t) => {
  const snapshot = {
    components: [],
    incidents: [],
    maintenance: [],
    notices: [],
  };
  const { invoke, calls } = fixture(t, ({ method }) => {
    if (method === "GET") return Response.json(snapshot);
    return Response.json({}, { status: method === "POST" ? 201 : 200 });
  });
  for (const key of PLATFORM_SETTING_KEYS) {
    const path = `${registry}/${key}`;
    const body = JSON.stringify({
      value: PLATFORM_SETTING_DEFAULTS[key],
      expectedVersion: 1,
    });
    const response = await invoke("PUT", path, body);
    assert.equal(response.status, 200);
    assert.equal(calls.at(-1).url, control + path);
    assert.equal(calls.at(-1).body, body);
  }
  assert.deepEqual(await platformRequest(operator, "status"), snapshot);
  assert.equal(calls.at(-1).url, control + "status");
  const text = {
    titleEn: "Update",
    titleAr: "تحديث",
    bodyEn: "Messages",
    bodyAr: "الرسائل",
  };
  const startsAt = "2026-01-02T00:00:00Z";
  const records = {
    component: payload,
    incident: { ...text, state: "INVESTIGATING", startedAt: startsAt },
    maintenance: {
      ...text,
      startsAt,
      endsAt: "2026-01-02T01:00:00Z",
      timeZone: "Asia/Riyadh",
    },
    notice: {
      ...text,
      scope: "GLOBAL",
      startsAt,
      acknowledgementRequired: true,
    },
  };
  for (const [kind, record] of Object.entries(records)) {
    for (const query of [
      "",
      "?expectedVersion=4",
      "?requestId=fixture-1&expectedVersion=5",
    ]) {
      const path = `status/${kind}/${id}${query}`;
      const response = await invoke("POST", path, JSON.stringify(record), {
        "content-type": "application/json",
        "x-wasalx-platform-csrf": operator.csrfToken,
        authorization: "Bearer other",
      });
      assert.equal(response.status, 201);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const call = calls.at(-1);
      assert.equal(call.url, control + path);
      assert.equal(call.method, "POST");
      assert.deepEqual(JSON.parse(call.body), record);
      assert.equal(call.headers.authorization, "Bearer fixture-access");
      assert.equal(call.headers.cookie, undefined);
      assert.equal(call.headers["x-wasalx-platform-csrf"], undefined);
      assert.equal(call.redirect, "error");
    }
  }
});

test("near misses return 404, and invalid query, tenant and mutation contexts never dispatch", async (t) => {
  const { invoke, calls } = fixture(t);
  for (const [method, path] of [
    ["GET", "settings/platform"],
    ["PUT", "settings/platform/retention"],
    ["GET", registry + "/retention"],
    ["POST", registry],
    ["PUT", registry],
    ["PUT", registry + "/Retention"],
    ["PUT", registry + "/unknown"],
    ["PUT", registry + "/constructor"],
    ["PUT", registry + "/retention/extra"],
    ["PUT", registry + "%2Fretention"],
    ["GET", "status/notices"],
    ["POST", "status"],
    ["GET", component],
    ["PUT", component],
    ["PATCH", component],
    ["POST", component + "/extra"],
    ["POST", `status/Component/${id}`],
    ["POST", `status/other/${id}`],
    ["POST", `status/notice/${"-".repeat(36)}`],
    ["POST", `status/notice/${id.replace("4000", "0000")}`],
  ])
    assert.equal((await invoke(method, path)).status, 404, path);
  for (const [method, path] of [
    ["GET", "status?tenantId=x"],
    ["GET", registry + "?limit=1"],
    ["PUT", registry + "/guardrails?expectedVersion=1"],
    ...[
      "other=1",
      "expectedVersion=2&expectedVersion=3",
      "requestId=a&requestId=b",
      "requestId=",
      "requestId=a%0Ab",
      ...["", "0", "-1", "01", "1.2", "1e3", "0x10", "9007199254740992"].map(
        (v) => "expectedVersion=" + v,
      ),
    ].map((query) => ["POST", component + "?" + query]),
  ])
    assert.equal(
      (
        await invoke(
          method,
          path,
          method === "GET" ? undefined : JSON.stringify(payload),
        )
      ).status,
      400,
      path,
    );
  for (const body of [
    "{",
    "null",
    "[]",
    ...["version", "expectedVersion", "requestId"].map((key) =>
      JSON.stringify({ ...payload, [key]: 2 }),
    ),
  ]) {
    assert.equal((await invoke("POST", component, body)).status, 400);
  }
  for (const [method, path] of [
    ["PUT", registry + "/retention"],
    ["POST", component],
  ]) {
    for (const [headers, status] of [
      [{ cookie: "" }, 401],
      [{ "x-wasalx-tenant-id": id }, 401],
      [{ origin: "https://other.example" }, 403],
      [{ "content-type": "text/plain" }, 403],
      [{ "x-wasalx-platform-csrf": "wrong" }, 403],
    ])
      assert.equal(
        (
          await invoke(method, path, "{}", {
            "content-type": "application/json",
            "x-wasalx-platform-csrf": operator.csrfToken,
            ...headers,
          })
        ).status,
        status,
      );
  }
  assert.equal(calls.length, 0);
});

test("operator guard requires settings management even to read tenant-targeted status notices", async () => {
  const denied = [];
  let roles;
  const guard = new PlatformOperatorGuard(
    { authenticate: async () => ({ subject: "fixture-operator" }) },
    new Reflector(),
    {
      resolveOperatorRoles: async () => roles,
      recordPlatformSecurityAudit: async ({ action }) => denied.push(action),
    },
  );
  for (const [controller, name, method] of [
    [PlatformSettingsController, "registry", "GET"],
    [PlatformSettingsController, "setPlatformSetting", "PUT"],
    [PlatformStatusController, "snapshot", "GET"],
    [PlatformStatusController, "save", "POST"],
  ]) {
    assert.ok(
      Reflect.getMetadata("__guards__", controller).includes(
        PlatformOperatorGuard,
      ),
    );
    const request = { method, headers: {}, id: "fixture-request" };
    const context = {
      getClass: () => controller,
      getHandler: () => controller.prototype[name],
      switchToHttp: () => ({ getRequest: () => request }),
    };
    roles = ["platform_owner"];
    assert.equal(await guard.canActivate(context), true);
    for (roles of [
      ["viewer"],
      ["support"],
      ["reviewer"],
      ["finance"],
      ["workspace_manager"],
      [],
    ]) {
      await assert.rejects(
        guard.canActivate(context),
        (error) =>
          error.getStatus() === 403 &&
          error.message === "Missing permission settings:manage",
        `${roles.join() || "unassigned"} must not access ${controller.name}.${name}`,
      );
      if (roles[0] === "viewer") {
        assert.deepEqual(request.platformOperator.permissions, [
          "platform:read",
        ]);
      }
      assert.equal(denied.pop(), "operator.permission_denied");
    }
  }
});

test("status creates omit the version, edits bind it to the request and conflicts remain 409", async (t) => {
  const writes = [];
  const controller = new PlatformStatusController(
    new PlatformOperationsService({
      isConfigured: () => true,
      saveStatusRecord: async (...args) => {
        writes.push(args);
        if (args[2] !== null && args[2] !== 1)
          throw Object.assign(new Error(), { code: "40001" });
        return { id, kind: "component", version: (args[2] ?? 0) + 1 };
      },
    }),
  );
  const principal = { subject: "fixture-operator" };
  const { invoke } = fixture(t, async ({ url, headers, body }) => {
    const query = new URL(url).searchParams;
    try {
      const result = await controller.save(
        { id: headers["x-request-id"], platformOperator: principal },
        "component",
        id,
        query.get("expectedVersion") ?? undefined,
        JSON.parse(body),
        query.get("requestId") ?? undefined,
      );
      return Response.json(result, { status: 201 });
    } catch (error) {
      return Response.json(error.getResponse(), { status: error.getStatus() });
    }
  });
  for (const [query, expected] of [
    ["", null],
    ["?expectedVersion=1&requestId=fixture-2", 1],
  ]) {
    const response = await invoke(
      "POST",
      component + query,
      JSON.stringify(payload),
    );
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      id,
      kind: "component",
      version: (expected ?? 0) + 1,
    });
    assert.deepEqual(writes.at(-1), [
      "component",
      id,
      expected,
      payload,
      principal,
      expected ? "fixture-2" : response.headers.get("x-request-id"),
    ]);
  }
  assert.equal(
    (
      await invoke(
        "POST",
        component + "?expectedVersion=7",
        JSON.stringify(payload),
      )
    ).status,
    409,
  );
});
