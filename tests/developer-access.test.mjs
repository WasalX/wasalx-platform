import assert from "node:assert/strict";
import test from "node:test";
import {
  API_KEY_SCOPES,
  API_OPERATIONS,
  API_ROUTES,
  API_VERSION,
  API_WRITE_OPERATIONS,
  isApiRoute,
  openApiDocument,
  parseWebhookUrl,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_RETRY_SECONDS,
  webhookSettings,
  webhookReplay,
} from "../packages/core/dist/developer-api.js";
import {
  can,
  tenantPermissions,
} from "../packages/core/dist/tenant-permissions.js";
import { safeHttpsRequest } from "../services/connector-worker/dist/services/connector-worker/src/bot-action.js";
import {
  signWebhook,
  WebhookSender,
  WebhookDeliveryRepository,
} from "../services/connector-worker/dist/services/connector-worker/src/webhook-sender.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const endpointId = "20000000-0000-4000-8000-000000000001";

test("webhook addresses that can never be public are refused when saved", () => {
  assert.equal(
    parseWebhookUrl(" https://hooks.example.com/a?b=c "),
    "https://hooks.example.com/a?b=c",
  );
  for (const value of [
    null,
    "",
    "nonsense",
    "http://hooks.example.com",
    "ftp://hooks.example.com",
    "https://hooks.example.com:444/",
    "https://user@hooks.example.com/",
    "https://hooks.example.com/#x",
    "https://127.0.0.1/",
    "https://0x7f.1/",
    "https://2130706433/",
    "https://[::ffff:127.0.0.1]/",
    "https://localhost/",
    "https://x.localhost/",
    "https://redis/",
    "https://db.internal/",
    "https://db.internal./",
    "https://api.default.svc/",
    `https://hooks.example.com/${"a".repeat(2_000)}`,
  ])
    assert.equal(parseWebhookUrl(value), null, String(value));
});

test("signatures match the published Standard Webhooks example", () => {
  assert.equal(
    signWebhook(
      "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
      "msg_p5jXN8AQM9LWM0D4loKWxJek",
      1614265330,
      '{"test": 2432232314}',
    ),
    "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
  );
});

async function deliver(
  request,
  resolve = async () => ({ hmacKey: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" }),
) {
  const outcomes = [];
  let claimed = false;
  const repository = {
    async claim() {
      if (claimed) return [];
      claimed = true;
      return [
        {
          id: "d",
          endpointId,
          eventId: "e",
          url: "https://hooks.example.com/",
          body: "{}",
          attempts: 1,
        },
      ];
    },
    async secretReferences() {
      return ["secret://reference"];
    },
    async finish(_tenant, _lease, _job, outcome) {
      outcomes.push(outcome);
    },
    async purge() {},
  };
  await new WebhookSender(repository, { resolve }, request).drainTenant(
    tenantId,
  );
  assert.equal(outcomes.length, 1);
  return outcomes[0];
}

test("a public name that resolves to an internal address is never contacted", async () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "192.168.1.1",
    "::1",
    "fd00::1",
    "::ffff:10.0.0.1",
  ]) {
    let contacted = false;
    const outcome = await deliver(
      (url, method, headers, body, timeout, limit) =>
        safeHttpsRequest(url, method, headers, body, timeout, limit, {
          // One public answer beside the internal one must not get it through.
          lookup: async () => [
            { address: "93.184.216.34", family: 4 },
            { address, family: address.includes(":") ? 6 : 4 },
          ],
          call: async () => {
            contacted = true;
            return { status: 200, headers: {}, body: "" };
          },
        }),
    );
    assert.equal(contacted, false, address);
    assert.equal(outcome.errorCode, "ADDRESS_NOT_PUBLIC", address);
  }
});

test("the connection goes to the address that was checked", async () => {
  let used;
  const outcome = await deliver((url, method, headers, body, timeout, limit) =>
    safeHttpsRequest(url, method, headers, body, timeout, limit, {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      call: async (_url, _method, _headers, _body, address) => {
        used = address.address;
        return { status: 204, headers: {}, body: "" };
      },
    }),
  );
  assert.equal(used, "93.184.216.34");
  assert.equal(outcome.delivered, true);
});

test("redirects, errors and missing secrets are failures with a safe code", async () => {
  const status = (value) => async () => ({
    status: value,
    headers: { location: "http://127.0.0.1/" },
    body: "secret text",
  });
  assert.deepEqual(
    { ...(await deliver(status(302))), durationMs: 0 },
    {
      delivered: false,
      responseStatus: 302,
      errorCode: "REDIRECT_NOT_FOLLOWED",
      durationMs: 0,
    },
  );
  assert.equal((await deliver(status(500))).errorCode, "HTTP_ERROR");
  assert.equal(
    (
      await deliver(async () => {
        throw Object.assign(new Error("slow"), { name: "AbortError" });
      })
    ).errorCode,
    "TIMED_OUT",
  );
  assert.equal(
    (
      await deliver(async () => {
        throw new Error("getaddrinfo ENOTFOUND");
      })
    ).errorCode,
    "CONNECTION_FAILED",
  );
  assert.equal(
    (
      await deliver(
        async () => assert.fail("must not send unsigned"),
        async () => {
          throw new Error("down");
        },
      )
    ).errorCode,
    "SIGNING_UNAVAILABLE",
  );
});

test("API permissions are staff permissions and every published route is scoped", () => {
  for (const scope of API_KEY_SCOPES) {
    assert.ok(tenantPermissions.includes(scope));
  }
  assert.deepEqual(
    new Set(API_ROUTES.map((operation) => operation.scope)),
    new Set(API_KEY_SCOPES),
  );
  assert.equal(can("tenant_admin", "developer:write"), true);
  assert.equal(can("auditor", "developer:write"), false);
  assert.equal(can("agent", "developer:read"), false);
});

test("the OpenAPI file lists every route and event", () => {
  const document = openApiDocument("https://portal.example.invalid");
  assert.deepEqual(
    Object.keys(document.paths),
    API_ROUTES.map((operation) => operation.path),
  );
  assert.equal(document.openapi, "3.1.0");
  assert.equal(document.info.version, API_VERSION);
  assert.ok(document.paths[API_WRITE_OPERATIONS[0].path].post);
  assert.ok(
    document.paths[API_OPERATIONS[0].path].get.responses[200].headers[
      "X-API-Version"
    ],
  );
  assert.ok(document.components.headers.Deprecation);
  assert.ok(document.components.headers.Sunset);
  assert.equal(isApiRoute("GET", "/api/v1/groups"), true);
  assert.equal(
    isApiRoute(
      "POST",
      "/api/v1/groups/10000000-0000-4000-8000-000000000001/notes",
    ),
    true,
  );
  assert.equal(isApiRoute("GET", "/api/v1/groups/example/notes"), false);
  assert.deepEqual(Object.keys(document.webhooks), [...WEBHOOK_EVENT_TYPES]);
  assert.doesNotThrow(() => JSON.stringify(document));
});

test("webhook settings and replay accept only bounded, typed options", () => {
  assert.deepEqual(webhookReplay({}), { limit: 25, state: "DEAD_LETTER", deliveryIds: undefined });
  assert.deepEqual(webhookReplay({ state: "FAILED", limit: 100, deliveryIds: [endpointId] }),
    { state: "FAILED", limit: 100, deliveryIds: [endpointId] });
  for (const input of [{ limit: 101 }, { limit: 0 }, { limit: 1.5 }, { limit: "2" }, { state: "SUCCEEDED" },
    { deliveryIds: [] }, { deliveryIds: ["bad"] }, { deliveryIds: Array(101).fill(endpointId) }, { tenantId }])
    assert.equal(webhookReplay(input), null);
  for (const input of [{ failureThreshold: 2 }, { failureThreshold: 101 }, { failureThreshold: null },
    { circuitCooldownSeconds: 29 }, { circuitCooldownSeconds: 86401 }, { circuitCooldownSeconds: 30.1 }])
    assert.equal(webhookSettings(input), null);
  const settings = { failureThreshold: 100, circuitCooldownSeconds: 86400 };
  assert.deepEqual(webhookSettings(settings), settings);
});

test("only current leases and circuit revisions can change webhook health", async () => {
  async function finish({ failures, probe = false, delivered = false, stale = false, reset = false }) {
    const writes = {};
    const endpoint = { failures, url: "https://hooks.example.com/", failure_threshold: 4,
      revision: reset ? "2" : "1", circuit_state: probe ? "HALF_OPEN" : "CLOSED" };
    const client = {
      release() {},
      async query(sql, args) {
        if (sql.startsWith("SELECT consecutive_failures")) return { rows: [endpoint] };
        if (sql.startsWith("UPDATE webhook_deliveries")) {
          writes.delivery = args.slice(3);
          return { rowCount: stale ? 0 : 1 };
        }
        if (sql.startsWith("UPDATE webhook_endpoints")) writes.health = args.slice(2);
        if (sql.includes("app.raise_notification")) writes.alert = "raise";
        if (sql.includes("app.resolve_notification")) writes.alert = "resolve";
      },
    };
    const repository = new WebhookDeliveryRepository({ connect: async () => client });
    const job = { id: "delivery", endpointId, probe, revision: "1", attempts: WEBHOOK_RETRY_SECONDS.length + 1 };
    await repository.finish(tenantId, "lease", job, { delivered, durationMs: 9,
      responseStatus: delivered ? 204 : 500, errorCode: delivered ? null : "HTTP_ERROR" });
    return writes;
  }
  const warning = await finish({ failures: 2 });
  assert.equal(warning.alert, "raise");
  assert.deepEqual(warning.health, [false, 9, true, false]);
  const opened = await finish({ failures: 3 });
  assert.equal(opened.alert, undefined);
  assert.deepEqual(opened.health, [false, 9, true, true]);
  assert.deepEqual(opened.delivery, ["DEAD_LETTER", 0, 500, "HTTP_ERROR", 9]);
  assert.deepEqual((await finish({ failures: 1, probe: true })).health, [false, 9, true, true]);
  const recovered = await finish({ failures: 4, probe: true, delivered: true });
  assert.deepEqual(recovered.health, [true, 9, true, false]);
  assert.equal(recovered.alert, "resolve");
  assert.equal((await finish({ failures: 2, stale: true })).health, undefined);
  const fenced = await finish({ failures: 2, reset: true });
  assert.deepEqual(fenced.health, [false, 9, false, false]);
  assert.equal(fenced.alert, undefined);
});
