import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CaseWorkspaceHealthConfig } from "../services/control-api/dist/case-workspace-health.config.js";
import { DeliveriesController } from "../services/control-api/dist/deliveries.controller.js";
import { TenantHealthController } from "../services/control-api/dist/tenant-health.controller.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

// The Overview counts open reviews from this aggregate, so it must agree with every page of the queue.
export async function verifyReviewSummary(f, review, database) {
  const sent = randomUUID();
  const failed = randomUUID();
  const unknown = randomUUID();
  const deliveries = [
    [sent, "SENT"],
    [failed, "FAILED_TERMINAL"],
    [unknown, "OUTCOME_UNKNOWN"],
  ];
  await withFixtureTenant(f.admin, f.tenantId, async () => {
    for (const [id, state] of deliveries) {
      const inserted = await f.admin.query(
        `INSERT INTO delivery_outbox
          (id, tenant_id, connection_id, group_workspace_group_id, delivery_origin, message_body, content_type, idempotency_key, state)
         SELECT $1::uuid, tenant_id, connection_id, id, 'GROUP_WORKSPACE', 'Synthetic review delivery', 'text/plain', $1::uuid::text, $4
         FROM whatsapp_groups WHERE tenant_id = $2 AND connection_id = $3 ORDER BY id LIMIT 1`,
        [id, f.tenantId, f.connectionId, state],
      );
      assert.equal(inserted.rowCount, 1, "fixture delivery was seeded");
    }
    // An unknown outcome opens its own review through the delivery trigger.
    await f.admin.query(
      `INSERT INTO quarantine_records (tenant_id, connection_id, delivery_id, source_kind, reason_code, safe_summary)
       SELECT $1, $2, id, 'OUTBOUND', 'PROVIDER_DELIVERY_FAILED', 'Synthetic delivery review'
       FROM unnest($3::uuid[]) AS ids(id)`,
      [f.tenantId, f.connectionId, [sent, failed]],
    );
  });

  const open = [];
  let cursor;
  let pages = 0;
  do {
    const headers = new Map();
    const reply = { header: (name, value) => headers.set(name, value) };
    const page = await review.list(f.request, "OPEN", cursor, undefined, reply);
    open.push(...page.map((row) => row.id));
    cursor = headers.get("x-next-cursor");
    pages += 1;
  } while (cursor);
  assert.ok(pages > 1 && open.length > 100, "open reviews span more than one");
  assert.equal(new Set(open).size, open.length);
  const summary = await review.summary(f.request);
  const expected = { open: open.length, attention: open.length - 2 };
  const summaryMsg = "every open review counts once across pages";
  assert.deepEqual(summary, expected, summaryMsg);

  const otherPrincipal = { ...f.request.principal, tenantId: randomUUID() };
  const otherTenant = { ...f.request, principal: otherPrincipal };
  const otherSummary = await review.summary(otherTenant);
  const otherMsg = "another workspace sees none of these reviews";
  assert.deepEqual(otherSummary, { open: 0, attention: 0 }, otherMsg);

  // Health reads every delivery state in one pass, so each count must still match its own state.
  const health = new TenantHealthController(
    database,
    new CaseWorkspaceHealthConfig(),
  );
  const states = (
    await f.admin.query(
      `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE state IN ('SENT','DELIVERED','READ'))::int AS successful,
            count(*) FILTER (WHERE state = 'FAILED_TERMINAL')::int AS terminal,
            count(*) FILTER (WHERE state = 'OUTCOME_UNKNOWN')::int AS outcome_unknown,
            count(*) FILTER (WHERE state IN ('FAILED_RETRYABLE','FAILED_TERMINAL','OUTCOME_UNKNOWN'))::int AS attention
       FROM delivery_outbox WHERE tenant_id = $1`,
      [f.tenantId],
    )
  ).rows[0];
  assert.ok(
    states.successful && states.terminal && states.outcome_unknown,
    "each counted state has a delivery",
  );
  const { deliveries: counted } = await health.health(f.request);
  for (const key of Object.keys(states))
    assert.equal(counted[key], states[key], `health counts ${key} deliveries`);
  const { deliveries: empty } = await health.health(otherTenant);
  assert.deepEqual(
    [empty.total, empty.success_rate, empty.queue_age_seconds],
    [0, null, 0],
    "a workspace without deliveries has no rate or queue age",
  );

  // Pages list the newest problems and count the rest from health, so both must mean the same deliveries.
  const list = new DeliveriesController(database, null, null);
  const every = await list.list(f.request, undefined, "200");
  assert.ok(every.length < 200, "the fixture fits on one page");
  const problems = await list.list(f.request, undefined, "200", "true");
  assert.equal(problems.length, states.attention);
  assert.deepEqual(
    problems,
    every.filter((row) => /^FAILED_|^OUTCOME_UNKNOWN$/u.test(row.state)),
  );
  const newest = await list.list(f.request, undefined, "2", "true");
  assert.deepEqual(newest, problems.slice(0, 2));
  assert.deepEqual(await list.list(otherTenant, undefined, "5", "true"), []);
  assert.throws(
    () => list.list(f.request, undefined, "5", "no"),
    /Delivery filter is invalid/u,
  );
}
