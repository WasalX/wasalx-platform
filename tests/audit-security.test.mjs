import assert from "node:assert/strict";
import test from "node:test";
import {
  auditRequestMetadata,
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
