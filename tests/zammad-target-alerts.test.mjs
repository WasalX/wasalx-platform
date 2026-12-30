import assert from "node:assert/strict";
import test from "node:test";
import { ZammadTargetAlertsController } from "../services/control-api/dist/zammad-target-alerts.controller.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const instanceId = "11000000-0000-4000-8000-000000000001";
const [first, second] = [
  "30000000-0000-4000-8000-000000000001",
  "30000000-0000-4000-8000-000000000002",
];
/** What the add-on sends; its own contract test asserts the same shape. */
const soon = {
  action: "RAISE",
  kind: "DUE_SOON",
  ticket_id: "1",
  due_at: "2026-12-25T10:05:00.000Z",
  ticket_number: "10001",
  users: ["11"],
};
const missed = { ...soon, kind: "MISSED", users: ["21", "22", "99"] };
const answered = {
  action: "RESOLVE",
  kind: "DUE_SOON",
  ticket_id: "1",
  due_at: soon.due_at,
};

function setup({ members = {}, denied = false } = {}) {
  const calls = [];
  const audits = [];
  const controller = new ZammadTargetAlertsController(
    {
      withTenant: async (tenant, block) => {
        assert.equal(tenant, tenantId);
        return block({
          query: async (sql, values) => {
            if (sql.includes("native_membership_projections")) {
              assert.match(sql, /m\.state='ACTIVE'/u);
              assert.match(sql, /p\.role<>'auditor'/u);
              assert.match(sql, /p\.sync_state='READY'/u);
              assert.deepEqual(values.slice(0, 2), [tenantId, instanceId]);
              return {
                rows: values[2]
                  .filter((id) => members[id])
                  .map((id) => ({ native_user_id: id, user_id: members[id] })),
              };
            }
            if (sql.includes("INSERT INTO audit_events")) {
              audits.push(values);
              return { rows: [] };
            }
            calls.push([/app\.(\w+)/u.exec(sql)[1], ...values]);
            return { rows: [] };
          },
        });
      },
    },
    {
      verify: async (authorization, scope, request) => {
        if (denied) throw new Error("synthetic denial");
        assert.equal(authorization, "signed");
        assert.equal(scope, "zammad:target-alerts");
        assert.equal(request.url, "/internal/v1/zammad/target-alerts");
        return { tenantId, instanceId };
      },
    },
  );
  const receive = (alerts) =>
    controller.receive(
      "signed",
      { alerts },
      { method: "POST", url: "/internal/v1/zammad/target-alerts" },
    );
  return { calls, audits, controller, receive };
}

test("alerts name current members, hold only the conversation number and end by the same key", async () => {
  const { calls, audits, receive } = setup({
    members: { 11: first, 21: second },
  });
  assert.deepEqual(await receive([soon, missed, answered]), { accepted: 3 });
  const key = `1:${soon.due_at}`;
  const params = JSON.stringify({ ticket: "10001" });
  assert.deepEqual(calls, [
    ["raise_notification_once", "reply_target.due_soon", key, [first], params],
    ["raise_notification_once", "reply_target.missed", key, [second], params],
    ["resolve_notification", "reply_target.due_soon", key],
  ]);
  assert.equal(audits.length, 1);
  assert.equal(audits[0][0], tenantId);
  assert.equal(audits[0][1], "ZAMMAD_SERVICE");
  assert.equal(audits[0][3], "zammad.target_alerts_applied");
});

test("nobody is alerted when no named person is a current member", async () => {
  const { calls, audits, receive } = setup();
  assert.deepEqual(await receive([soon]), { accepted: 1 });
  assert.deepEqual(calls, []);
  assert.equal(audits.length, 1);
  assert.equal(audits[0][3], "zammad.target_alerts_applied");
});

test("an unsigned or malformed request stores nothing", async () => {
  await assert.rejects(setup({ denied: true }).receive([soon]), /denial/u);
  const { calls, controller, receive } = setup({ members: { 11: first } });
  await assert.rejects(
    controller.receive("signed", null, {
      url: "/internal/v1/zammad/target-alerts",
    }),
    /invalid/u,
  );
  for (const alerts of [
    undefined,
    [],
    Array.from({ length: 101 }, () => soon),
    [null],
    [{ ...soon, action: "DELETE" }],
    [{ ...soon, kind: "toString" }],
    [{ ...soon, ticket_id: 1 }],
    [{ ...soon, ticket_id: "0" }],
    [{ ...soon, due_at: "2026-12-25" }],
    [{ ...soon, due_at: "2026-13-25T10:05:00.000Z" }],
    [{ ...soon, ticket_number: "A customer" }],
    [{ ...soon, users: [] }],
    [{ ...soon, users: ["11", "x"] }],
    [soon, { ...soon, users: undefined }],
  ])
    await assert.rejects(
      receive(alerts),
      (error) => error.getStatus() === 400,
      JSON.stringify(alerts)?.slice(0, 200),
    );
  assert.deepEqual(calls, []);
});
