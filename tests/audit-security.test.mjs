import assert from "node:assert/strict";
import test from "node:test";
import {
  appendAudit,
  appendSecurityAudit,
  auditRequestMetadata,
  redactClientIp,
} from "../services/control-api/dist/audit.js";

test("tenant security audits bind one value per column and preserve denial metadata", async () => {
  const tenantId = "10000000-0000-4000-8000-000000000001";
  const actorId = "20000000-0000-4000-8000-000000000002";
  const metadata = {
    traceId: "trace-1",
    clientIp: "203.0.113.0/24",
    userAgent: "Synthetic browser",
    outcome: "DENIED",
    failureCode: "rate_limited",
    eventSource: "tenant_api",
    impersonatorSubject: "operator-1",
  };
  for (const target of [
    { actorType: "USER" },
    {
      actorType: "API_KEY",
      targetType: "rate_limit",
      targetId: `api_key:${actorId}`,
      newValue: { denied: true },
    },
  ]) {
    const calls = [];
    await appendSecurityAudit(
      { query: async (...args) => calls.push(args) },
      {
        tenantId,
        actorId,
        action: "rate_limit.denied",
        requestId: "request-1",
        metadata,
        ...target,
      },
    );
    assert.equal(calls.length, 1);
    const [[sql, values]] = calls;
    const [, columns, expressions] = sql.match(
      /INSERT INTO audit_events\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/u,
    );
    assert.deepEqual(
      expressions.split(/,\s*/u),
      values.map((_, index) => `$${index + 1}`),
    );
    const names = columns.split(/,\s*/u);
    assert.equal(names.length, values.length);
    assert.deepEqual(
      Object.fromEntries(names.map((name, i) => [name, values[i]])),
      {
        tenant_id: tenantId,
        actor_type: target.actorType,
        actor_id: actorId,
        action: "rate_limit.denied",
        target_type: target.targetType ?? "security",
        target_id: target.targetId ?? tenantId,
        previous_value: null,
        new_value: target.newValue ?? null,
        request_id: "request-1",
        trace_id: metadata.traceId,
        client_ip: metadata.clientIp,
        user_agent: metadata.userAgent,
        outcome: metadata.outcome,
        failure_code: metadata.failureCode,
        event_source: metadata.eventSource,
        impersonator_subject: metadata.impersonatorSubject,
      },
    );
  }
});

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
