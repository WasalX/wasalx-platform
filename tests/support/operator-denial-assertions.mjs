import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export const permissionDenied = "operator.permission_denied";

// Exercise the same sequence through the restricted repository and signed HTTP.
export async function verifyDenialHistory(admin, subject, deny) {
  const forbidden = randomUUID();
  const rejected = randomUUID();
  const first = randomUUID();
  const returning = randomUUID();
  assert.notEqual(first, returning);
  await deny(forbidden, 401, ["otp"], { "x-wasalx-tenant-id": randomUUID() });
  await deny(rejected, 401, ["pwd"]);
  await deny(first, 403, ["otp"]);
  await deny(returning, 403, ["otp"]);

  const expected = [
    [forbidden, "operator.tenant_header_forbidden", "anonymous"],
    [rejected, "operator.claims_rejected", "anonymous"],
    [first, permissionDenied, subject],
    [returning, permissionDenied, subject],
  ];
  const { rows } = await admin.query(
    `SELECT id,created_at,request_id,trace_id,operator_subject,action,outcome,failure_code,safe_metadata
       FROM platform_operations_audit_events
      WHERE request_id=ANY($1::text[]) AND outcome='DENIED'
      ORDER BY created_at DESC,id DESC`,
    [expected.map(([id]) => id)],
  );
  assert.equal(rows.length, expected.length);
  for (const [requestId, action, actor] of expected) {
    const row = rows.find((event) => event.request_id === requestId);
    assert.ok(row, `Missing denial for ${requestId}`);
    assert.deepEqual(row, {
      id: row.id,
      created_at: row.created_at,
      request_id: requestId,
      trace_id: requestId,
      operator_subject: actor,
      action,
      outcome: "DENIED",
      failure_code: action.slice("operator.".length),
      safe_metadata: {},
    });
  }
  const registrations = await admin.query(
    `SELECT request_id FROM platform_operations_audit_events
      WHERE operator_subject=$1 AND action='platform.operator_registered'`,
    [subject],
  );
  assert.deepEqual(registrations.rows, [{ request_id: first }]);
  return {
    first,
    denials: rows.filter((row) => row.action === permissionDenied),
  };
}

export function assertDenialList(items, denials) {
  assert.equal(items.length, 2);
  assert.deepEqual(
    items.map((item) => ({ ...item, created_at: new Date(item.created_at) })),
    denials.map((event) => ({
      id: event.id,
      request_id: event.request_id,
      created_at: event.created_at,
      operator_subject: event.operator_subject,
      operator_name: null,
      is_self: false,
      action: permissionDenied,
      outcome: "DENIED",
      target_type: "platform_operator",
      target_id: "unknown",
      tenant_id: null,
      tenant_name: null,
      details: {},
    })),
  );
}

export function assertDenialCsv(body, items) {
  const lines = body.trimEnd().split("\r\n");
  assert.deepEqual(
    lines.slice(1),
    items.map(
      (row) =>
        `"${new Date(row.created_at).toISOString()}","${row.operator_subject}","","${permissionDenied}","DENIED","platform_operator","unknown","","","${row.request_id}","{}"`,
    ),
  );
  return lines[0];
}
