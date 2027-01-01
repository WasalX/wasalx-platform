import assert from "node:assert/strict";
import { mockPoolDispatcher } from "./helpers/x-mock-dispatcher.mjs";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { stageMessagingCredentials } from "../services/control-api/dist/messaging-credentials.js";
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
    await assert.rejects(
      stageMessagingCredentials({}, {}, {}, "test", {}, input),
      (error) =>
        error.getStatus?.() === 400 && !JSON.stringify(error).includes(token),
    );
  }
});

test("dispatch once even on 421, accept only 204 and redact sidecar failures", async (t) => {
  const origin = "https://sidecar.invalid";
  const before = process.env;
  process.env = {
    ...before,
    SECRET_SIDECAR_URL: origin,
    SECRET_SIDECAR_WRITE_TOKEN: "synthetic-write",
  };
  t.after(() => {
    process.env = before;
  });
  const service = new SecretProvisioningService();
  t.after(() => service.onModuleDestroy());
  const requests = [];
  const reference = `secret://${randomUUID()}/connections/${randomUUID()}/telegram/${randomUUID()}`;
  const deadline = "2027-01-01T05:59:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(deadline) - 100 });
  const path = "/v1/store-staged";
  const { calls, reply } = mockPoolDispatcher(t, "secret-staging", origin);
  reply(path, 421, {});
  const store = (value, until = deadline) =>
    service.storeMessagingCredential(reference, value, until);
  await assert.rejects(store(primary), { code: "SECRET_SIDECAR_UNAVAILABLE" });
  assert.deepEqual(calls, [["POST", path]]);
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
  const value = { ...primary, hmacKey: "a".repeat(43) };
  const now = new Date().toISOString();
  for (const invalid of [deadline.replace(".000", ""), now])
    await assert.rejects(store(value, invalid), /window closed/);
  await store(value);
  await assert.rejects(store({ ...value, nested: {} }), /Invalid messaging/);
  for (const status of statuses.slice(1))
    await assert.rejects(
      store(primary),
      (error) =>
        error.code ===
          (status === 503
            ? "SECRET_SIDECAR_TEMPORARY_FAILURE"
            : "SECRET_SIDECAR_REQUEST_REJECTED") &&
        !JSON.stringify(error).includes(token),
    );
  assert.ok(Date.now() > Date.parse(deadline) + 60_000);
  await assert.rejects(store(primary), /window closed/);
  assert.deepEqual(
    requests,
    statuses.map((status) => [
      path,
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
