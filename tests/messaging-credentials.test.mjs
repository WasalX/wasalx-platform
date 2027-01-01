import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  messagingCredentialSet,
  stageMessagingCredentials,
} from "../services/control-api/dist/messaging-credentials.js";
import { SecretProvisioningService } from "../services/control-api/dist/secret-provisioning.service.js";
import { deleteMessagingCredentials } from "../services/control-api/dist/secret-cleanup.service.js";

const token = "synthetic-token-for-testing";
const primary = { accessToken: token };
test("reject invalid fields, paths, and unreadable sidecar records before reserving cleanup", async () => {
  for (const input of [
    null,
    {},
    { primary: "secret://foreign" },
    { primary, secretReference: { value: token } },
    { primary, username: { value: "SECRET://foreign/path" } },
    { primary, key: { apiKey: " ".repeat(20) } },
    { primary, signing: { hmacKey: token + "\n" } },
    { primary, refresh: { refreshToken: token } },
    { primary: { ...primary, token } },
    { primary: { ...primary, toJSON: () => ({ value: token }) } },
    { primary: { token: "غ".repeat(2049) } },
    { primary: { accessToken: '"'.repeat(4096), hmacKey: '"'.repeat(4096) } },
    { primary: { accessToken: "short" } },
  ]) {
    assert.throws(
      () => messagingCredentialSet(input, "telegram"),
      /Invalid messaging credentials/,
    );
    await assert.rejects(
      stageMessagingCredentials({}, {}, {}, "test", {}, input),
      (error) =>
        error.getStatus?.() === 400 && !JSON.stringify(error).includes(token),
    );
  }
});

function writer(t) {
  const before = process.env;
  process.env = {
    ...before,
    SECRET_SIDECAR_URL: "https://sidecar.invalid",
    SECRET_SIDECAR_WRITE_TOKEN: "synthetic-write",
  };
  t.after(() => {
    process.env = before;
  });
  const service = new SecretProvisioningService();
  t.after(() => service.onModuleDestroy());
  const deadline = "2027-01-01T05:59:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(deadline) - 100 });
  return { service, deadline };
}

const hmacKey = "synthetic-callback-key";
const unifonic = { token, hmacKey };
const vonage = { ...unifonic, apiKey: "test0001" };
const routeToken = "r".repeat(43);
const pathFor = (provider) =>
  `secret://${randomUUID()}/connections/${randomUUID()}/${provider}/${randomUUID()}`;
function hidden(record) {
  const result = {};
  for (const [key, value] of Object.entries(record))
    Object.defineProperty(result, key, { value });
  return Object.freeze(result);
}

test("stage exactly one named SMS primary and serialize only its validated fields", async (t) => {
  const { service, deadline } = writer(t);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    requests.push([url.pathname, JSON.parse(opts.body)]);
    return new Response(null, { status: 204 });
  });
  for (const [provider, value] of [
    ["vonage-sms", vonage],
    ["unifonic-sms", unifonic],
  ]) {
    const input = Object.freeze({ primary: hidden(value) });
    const set = messagingCredentialSet(input, provider);
    assert.deepEqual([...set], [["primary", value]]);
    assert.equal(Object.isFrozen(set.get("primary")), true);
    assert.equal(JSON.stringify(input), '{"primary":{}}');
    const reference = pathFor(provider);
    await service.storeMessagingCredential(
      reference,
      set.get("primary"),
      deadline,
    );
    assert.deepEqual(requests.pop(), [
      "/v1/store-staged",
      {
        reference,
        value,
        writeBefore: deadline,
      },
    ]);
    assert.throws(
      () =>
        messagingCredentialSet({ ...input, signing: hidden(value) }, provider),
      /Invalid messaging credentials/,
    );
  }
});

test("reject incomplete, crossed or untrusted SMS records without a write or disclosure", async (t) => {
  const { service, deadline } = writer(t);
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail());
  let reads = 0;
  const getter = Object.defineProperty({ token }, "hmacKey", {
    get() {
      reads++;
      return hmacKey;
    },
  });
  for (const [provider, value] of [
    ["vonage-sms", unifonic],
    ["vonage-sms", { ...vonage, apiKey: "test000!" }],
    ["vonage-sms", { ...vonage, apiKey: token }],
    ["vonage-sms", { ...vonage, hmacKey: "x".repeat(513) }],
    ["vonage-sms", { ...vonage, token: "https://example.invalid" }],
    ["unifonic-sms", vonage],
    ["unifonic-sms", { token }],
    ["unifonic-sms", { ...unifonic, token: "غ".repeat(2049) }],
    ["unifonic-sms", { ...unifonic, hmacKey: token }],
    ["unifonic-sms", { ...unifonic, hmacKey: hmacKey + "!" }],
    ["unifonic-sms", { ...unifonic, routeToken }],
    ["unifonic-sms", hidden({ ...unifonic, extra: token })],
    ["unifonic-sms", getter],
    ["twilio-sms", { token }],
    ["twilio-sms", hidden({ token, routeToken })],
    ["twilio-sms", hidden({ ...unifonic, routeToken })],
    ["telegram", vonage],
    ["custom_http", unifonic],
    ["custom_http", { apiKey: vonage.apiKey }],
  ]) {
    assert.throws(() => messagingCredentialSet({ primary: value }, provider), {
      message: "Invalid messaging credentials",
    });
    await assert.rejects(
      service.storeMessagingCredential(pathFor(provider), value, deadline),
      (error) =>
        error.message === "Invalid messaging credential" &&
        ![token, hmacKey, vonage.apiKey, routeToken].some((part) =>
          JSON.stringify(error).includes(part),
        ),
    );
  }
  await assert.rejects(
    service.storeMessagingCredential(
      pathFor("vonage-sms").replace(/[^/]+$/u, "key"),
      vonage,
      deadline,
    ),
    /Invalid messaging credential reference/,
  );
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("write only the worker-readable record, never resolve or relay a sidecar error", async (t) => {
  const { service, deadline } = writer(t);
  const requests = [];
  const statuses = [204, 400, 404, 409, 503, 200, 202, 409];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    requests.push([
      url.pathname,
      opts.method,
      opts.headers.authorization,
      JSON.parse(opts.body),
    ]);
    // Last dispatch stalls beyond cleanup eligibility after the local check.
    if (requests.length === statuses.length) t.mock.timers.tick(60_101);
    const status = statuses[requests.length - 1];
    return new Response(status === 204 ? null : token, { status });
  });
  const reference = `secret://${randomUUID()}/connections/${randomUUID()}/telegram/${randomUUID()}`;
  const value = { ...primary, hmacKey: "a".repeat(43) };
  for (const invalid of [
    deadline.replace(".000", ""),
    new Date().toISOString(),
  ])
    await assert.rejects(
      service.storeMessagingCredential(reference, value, invalid),
      /window closed/,
    );
  await service.storeMessagingCredential(reference, value, deadline);
  await assert.rejects(
    service.storeMessagingCredential(
      reference,
      { ...value, nested: {} },
      deadline,
    ),
    /Invalid messaging/,
  );
  for (const status of statuses.slice(1))
    await assert.rejects(
      service.storeMessagingCredential(reference, primary, deadline),
      (error) =>
        error.code ===
          (status === 503
            ? "SECRET_SIDECAR_TEMPORARY_FAILURE"
            : "SECRET_SIDECAR_REQUEST_REJECTED") &&
        !JSON.stringify(error).includes(token),
    );
  assert.ok(Date.now() > Date.parse(deadline) + 60_000);
  await assert.rejects(
    service.storeMessagingCredential(reference, primary, deadline),
    /window closed/,
  );
  assert.deepEqual(
    requests,
    statuses.map((status) => [
      "/v1/store-staged",
      "POST",
      "Bearer synthetic-write",
      {
        reference,
        value: status === 204 ? value : primary,
        writeBefore: deadline,
      },
    ]),
  );
});

test("cleanup retries incomplete sets without suppressing independent completions", async () => {
  const row = () => ({
    id: randomUUID(),
    tenant_id: randomUUID(),
    connection_id: randomUUID(),
    provider: "slack",
    credential_ids: [randomUUID(), randomUUID()],
  });
  const a = row(),
    b = row();
  const path = (s, i) =>
    `secret://${s.tenant_id}/connections/${s.connection_id}/slack/${s.credential_ids[i]}`;
  const deleted = [],
    completed = [];
  const repository = {
    claimMessagingCredentials: async () =>
      [a, b].filter((s) => !completed.includes(s.id)),
    completeMessagingCredentials: async (id) => completed.push(id),
  };
  await assert.rejects(
    deleteMessagingCredentials(repository, {
      async deleteSecret(ref) {
        if (ref === path(a, 1)) throw new Error(token);
        deleted.push(ref);
      },
    }),
    { message: "Messaging credential cleanup incomplete" },
  );
  assert.deepEqual(completed, [b.id]);
  await deleteMessagingCredentials(repository, {
    deleteSecret: async (ref) => deleted.push(ref),
  });
  assert.deepEqual(completed, [b.id, a.id]);
  assert.deepEqual(
    deleted.sort(),
    [path(a, 0), path(a, 0), path(a, 1), path(b, 0), path(b, 1)].sort(),
  );
});
