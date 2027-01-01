import assert from "node:assert/strict";
import test from "node:test";
import {
  appendAudit,
  auditRequestMetadata,
  recordSecurityEvent,
  redactClientIp,
} from "../services/control-api/dist/audit.js";

test("audit request metadata is redacted and bounded", () => {
  assert.equal(redactClientIp("203.0.113.45"), "203.0.113.0/24");
  assert.equal(
    redactClientIp("2001:db8:abcd:1234:5678::1"),
    "2001:db8:abcd:1234::/64",
  );
  assert.equal(redactClientIp("10.0.0.1"), "10.0.0.0/24");
  assert.equal(redactClientIp("not-an-ip"), null);
  const metadata = auditRequestMetadata(
    {
      id: "req-123\u0000",
      ip: "203.0.113.45",
      headers: { "user-agent": "Synthetic browser\u0007" },
    },
    "tenant_api",
  );
  assert.deepEqual(metadata, {
    traceId: "req-123",
    clientIp: "203.0.113.0/24",
    userAgent: "Synthetic browser",
    outcome: "SUCCESS",
    failureCode: null,
    eventSource: "tenant_api",
    impersonatorSubject: null,
  });
});

test("tenant security denials bind every audit parameter and redact the request", async () => {
  const tenantId = "10000000-0000-4000-8000-000000000001";
  const calls = [];
  await recordSecurityEvent(
    {
      withTenant: async (tenant, run) => {
        assert.equal(tenant, tenantId);
        await run({ query: async (...args) => calls.push(args) });
      },
    },
    {
      id: "denied-request",
      ip: "203.0.113.45",
      headers: { authorization: "Bearer private-marker" },
    },
    {
      tenantId,
      actorType: "SYSTEM",
      actorId: "auth.guard",
      action: "auth.missing_or_invalid_credentials",
      metadata: {
        outcome: "DENIED",
        failureCode: "missing_or_invalid_credentials",
      },
    },
  );
  assert.equal(calls.length, 1);
  const [[sql, values]] = calls;
  const parameters = [...sql.matchAll(/\$(\d+)/gu)].map((match) =>
    Number(match[1]),
  );
  assert.equal(Math.max(...parameters), values.length);
  assert.deepEqual(values, [
    tenantId,
    "SYSTEM",
    "auth.guard",
    "auth.missing_or_invalid_credentials",
    "security",
    tenantId,
    null,
    null,
    "denied-request",
    "denied-request",
    "203.0.113.0/24",
    null,
    "DENIED",
    "missing_or_invalid_credentials",
    "control_api",
    null,
  ]);
});

test("the established USER audit statement keeps action at parameter three", async () => {
  const calls = [];
  await appendAudit(
    { query: async (...args) => calls.push(args) },
    {
      tenantId: "10000000-0000-4000-8000-000000000001",
      userId: "20000000-0000-4000-8000-000000000002",
    },
    {
      action: "delivery.retry_stopped",
      targetType: "delivery",
      targetId: "30000000-0000-4000-8000-000000000003",
      requestId: "request-1",
      metadata: auditRequestMetadata({ id: "request-1" }),
    },
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /VALUES \(\$1,'USER',\$2,\$3/u);
  assert.equal(calls[0][1][2], "delivery.retry_stopped");
  assert.equal(calls[0][1].length, 15);
});
