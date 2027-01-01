import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { PlatformAuditController } from "../services/control-api/dist/platform-audit.controller.js";
import { PlatformOperationsRepository } from "../services/control-api/dist/platform-operations.repository.js";
import { PlatformOperationsService } from "../services/control-api/dist/platform-operations.service.js";
import {
  RateLimitGuard,
  RateLimitService,
} from "../services/control-api/dist/rate-limit.js";
import {
  assertPlatformOperatorClaims,
  PlatformOperatorGuard,
} from "../services/control-api/dist/platform-operator-auth.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import {
  assertDenialCsv,
  assertDenialList,
  permissionDenied as action,
  verifyDenialHistory,
} from "./support/operator-denial-assertions.mjs";

function fixtureRepository(url) {
  const saved = process.env.PLATFORM_OPERATIONS_DATABASE_URL;
  try {
    process.env.PLATFORM_OPERATIONS_DATABASE_URL = url;
    return new PlatformOperationsRepository();
  } finally {
    if (saved === undefined)
      delete process.env.PLATFORM_OPERATIONS_DATABASE_URL;
    else process.env.PLATFORM_OPERATIONS_DATABASE_URL = saved;
  }
}

// The hosted operator journey also exercises signature verification and HTTP.
export async function verifyPlatformDenial(f, operationsUrl) {
  const subject = f.actorId;
  const reader = randomUUID();
  const operations = fixtureRepository(operationsUrl);
  const audit = new PlatformAuditController(
    new PlatformOperationsService(operations),
  );
  const authorize = async (request, handler, sub, amr = ["otp"]) => {
    const guard = new PlatformOperatorGuard(
      {
        authenticate: async () =>
          assertPlatformOperatorClaims(
            {
              sub,
              email: "private@example.test",
              name: sub === reader ? "Synthetic reader" : undefined,
              platform_role: "platform_operator",
              auth_time: 100,
              amr,
            },
            100,
            900,
          ),
      },
      new Reflector(),
      operations,
    );
    return guard.canActivate({
      getClass: () => PlatformAuditController,
      getHandler: () => PlatformAuditController.prototype[handler],
      switchToHttp: () => ({ getRequest: () => request }),
    });
  };
  const request = () => ({ method: "GET", id: randomUUID(), headers: {} });
  try {
    await f.admin.query(
      "INSERT INTO platform_operators(subject,roles) VALUES ($1,ARRAY['viewer'])",
      [reader],
    );
    const { first, denials } = await verifyDenialHistory(
      f.admin,
      subject,
      async (id, status, amr, headers = {}) => {
        const req = { id, method: "GET", headers };
        await assert.rejects(
          authorize(req, "list", subject, amr),
          (error) => error.getStatus() === status,
        );
      },
    );

    // Even a colliding workspace actor and request ID must neither hide a
    // denial nor attribute it to a platform operator with the same subject.
    await withFixtureTenant(f.admin, f.tenantId, () =>
      f.admin.query(
        `INSERT INTO audit_events
         (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,new_value,outcome)
       VALUES ($1,'USER',$2,$3,'authorization','route',$4,$5,'DENIED')`,
        [
          f.tenantId,
          subject,
          action,
          first,
          { email: "private@example.test", token: "private-marker" },
        ],
      ),
    );
    const list = async (filter) => {
      const req = request();
      assert.equal(await authorize(req, "list", reader), true);
      return (await audit.list(req, filter)).items;
    };
    const download = async (filter, format) => {
      const req = request();
      assert.equal(await authorize(req, "export", reader), true);
      let body;
      await audit.export(
        req,
        { ...filter, format },
        {
          header() {
            return this;
          },
          send(value) {
            body = value;
          },
        },
      );
      assert.doesNotMatch(body, /private@example|private-marker/u);
      return body;
    };
    const filter = { operator: subject, action, outcome: "DENIED" };
    const items = await list(filter);
    assertDenialList(items, denials);
    assert.deepEqual(JSON.parse(await download(filter, "json")), {
      items,
      truncated: false,
    });
    const header = assertDenialCsv(await download(filter, "csv"), items);
    const assertNoMatches = async (mismatch) => {
      assert.deepEqual(await list(mismatch), []);
      assert.deepEqual(JSON.parse(await download(mismatch, "json")), {
        items: [],
        truncated: false,
      });
      assert.deepEqual(
        (await download(mismatch, "csv")).trimEnd().split("\r\n"),
        [header],
      );
    };
    for (const other of [
      { operator: subject.slice(0, -1) },
      { outcome: "SUCCESS" },
      { action: "operator.permission" },
    ])
      await assertNoMatches({ ...filter, ...other });
    const tenant = { tenantId: f.tenantId, action, outcome: "DENIED" };
    assert.deepEqual(await list({ ...tenant, operator: subject }), []);
    const local = await list(tenant);
    assert.equal(local.length, 1);
    assert.equal(local[0].operator_subject, "system:tenant-security");
    assert.equal(local[0].target_id, "unknown");
    assert.equal(local[0].operator_name, null);
    assert.deepEqual(local[0].details, {});
    assert.deepEqual(JSON.parse(await download(tenant, "json")).items, local);
    assert.ok(
      (await download(tenant, "csv")).includes('"system:tenant-security"'),
    );
    assert.deepEqual(
      (
        await list({
          operator: subject,
          action: "platform.operator_registered",
          outcome: "SUCCESS",
          targetId: subject,
        })
      ).map((row) => row.request_id),
      [first],
    );
    await verifyRateLimitTargets(f, first, reader, {
      list,
      download,
      assertNoMatches,
    });
  } finally {
    await operations.onModuleDestroy();
  }
}

async function verifyRateLimitTargets(
  f,
  requestId,
  reader,
  { list, download, assertNoMatches },
) {
  // Exercise the real guard and tenant writer. Only the counter and quota telemetry are synthetic.
  class ExhaustedLimits extends RateLimitService {
    connect() {
      return { eval: async () => [100001, 42], disconnect() {} };
    }
  }
  const limits = new ExhaustedLimits();
  limits.onModuleInit();
  const guard = new RateLimitGuard(limits, new Reflector(), {
    withTenant: (tenant, run) => f.tx(f.app, tenant, run),
    async recordApiKeyUsage() {},
  });
  // Both workspace actors collide with the verified operator and request above.
  const { tenantId, actorId } = f;
  try {
    for (const identity of [
      { principal: { tenantId, userId: actorId } },
      { apiKey: { tenantId, id: actorId } },
    ]) {
      await assert.rejects(
        guard.canActivate({
          switchToHttp: () => ({
            getRequest: () => ({ id: requestId, ...identity }),
            getResponse: () => ({ header() {} }),
          }),
        }),
        (error) => error.getStatus() === 429,
      );
    }
  } finally {
    limits.onModuleDestroy();
  }
  const { rows } = await f.tx(f.app, tenantId, (client) =>
    client.query(
      `SELECT id,actor_type,target_id,trace_id,outcome,failure_code,event_source,
              previous_value,new_value FROM audit_events
       WHERE tenant_id=$1 AND request_id=$2 AND actor_id=$3 AND action='rate_limit.denied'
       ORDER BY created_at DESC,id DESC`,
      [tenantId, requestId, actorId],
    ),
  );
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.trace_id, requestId);
    assert.equal(row.outcome, "DENIED");
    assert.equal(row.failure_code, "rate_limited");
    assert.equal(row.event_source, "control_api");
    assert.equal(row.previous_value, null);
    assert.equal(row.new_value, null);
  }
  const targets = [`member:${actorId}`, `api_key:${actorId}`];
  assert.deepEqual(
    Object.fromEntries(rows.map((row) => [row.actor_type, row.target_id])),
    {
      USER: targets[0],
      API_KEY: targets[1],
    },
  );
  const filter = {
    tenantId,
    action: "rate_limit.denied",
    outcome: "DENIED",
    targetType: "rate_limit",
  };
  const projected = {
    ...filter,
    operator: "system:tenant-security",
    targetId: "unknown",
  };
  const items = await list(filter);
  assert.deepEqual(
    items.map((row) => row.id),
    rows.map((row) => row.id),
  );
  for (const row of items) {
    assert.deepEqual(row, {
      id: row.id,
      created_at: row.created_at,
      request_id: requestId,
      operator_subject: projected.operator,
      operator_name: null,
      is_self: false,
      action: filter.action,
      outcome: filter.outcome,
      details: {},
      target_type: filter.targetType,
      target_id: projected.targetId,
      tenant_id: tenantId,
      tenant_name: "Managed fixture",
    });
  }
  assert.deepEqual(await list(projected), items);
  assert.deepEqual(JSON.parse(await download(projected, "json")), {
    items,
    truncated: false,
  });
  assert.deepEqual(
    (await download(projected, "csv")).trimEnd().split("\r\n").slice(1),
    items.map(
      (row) =>
        `"${new Date(row.created_at).toISOString()}","system:tenant-security","","rate_limit.denied","DENIED","rate_limit","unknown","${tenantId}","Managed fixture","${requestId}","{}"`,
    ),
  );
  for (const targetId of [...targets, "unknow"])
    await assertNoMatches({ ...filter, targetId });
  await assertNoMatches({ ...filter, operator: actorId });
  await verifyFilterReceipts(f, reader, targets, list, download);
}

async function verifyFilterReceipts(f, reader, targets, list, download) {
  const receiptQuery = `SELECT safe_metadata FROM platform_operations_audit_events
     WHERE operator_subject=$1 AND safe_metadata->>'action_filter'='rate_limit.denied'`;
  const { rows } = await f.admin.query(receiptQuery, [reader]);
  assert.ok(rows.some((row) => row.safe_metadata.rows === 0));
  assert.ok(
    rows.some((row) => row.safe_metadata.target_id_filter === "unknown"),
  );
  assert.doesNotMatch(JSON.stringify(rows), /member:|api_key:/u);

  // Old receipts stay immutable even when their public details must be redacted.
  const history = [randomUUID(), randomUUID()];
  await f.admin.query(
    `INSERT INTO platform_operations_audit_events
       (operator_subject,action,target_type,target_id,safe_metadata,request_id)
     VALUES ($1,'platform.audit_inspected','platform_audit','all',$2,$3),
            ($1,'platform.audit_exported','platform_audit','all',$4,$5)`,
    [
      reader,
      ...targets.flatMap((target, i) => [
        { target_id_filter: target, target_type_filter: "rate_limit" },
        history[i],
      ]),
    ],
  );
  const filter = {
    operator: reader,
    reads: "include",
    targetType: "platform_audit",
  };
  for (const receipts of [
    await list(filter),
    JSON.parse(await download(filter, "json")).items,
  ]) {
    assert.doesNotMatch(JSON.stringify(receipts), /member:|api_key:/u);
    for (const id of history)
      assert.deepEqual(receipts.find((row) => row.request_id === id)?.details, {
        target_type_filter: "rate_limit",
      });
    assert.ok(
      receipts.some((row) => row.details.target_id_filter === "unknown"),
    );
  }
  const csv = await download(filter, "csv");
  assert.doesNotMatch(csv, /member:|api_key:/u);
  for (const id of history) assert.ok(csv.includes(id));
  assert.ok(csv.includes('""target_id_filter"":""unknown""'));
  const original = await f.admin.query(
    `SELECT safe_metadata->>'target_id_filter' AS target
       FROM platform_operations_audit_events WHERE request_id=ANY($1::text[])
       ORDER BY array_position($1::text[],request_id)`,
    [history],
  );
  assert.deepEqual(
    original.rows.map((row) => row.target),
    targets,
  );
}
