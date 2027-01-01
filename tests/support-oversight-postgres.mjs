import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { permissionsForPlatformRoles } from "../packages/core/dist/platform-permissions.js";
import { SupportAccessRepository } from "../services/control-api/dist/support-access.repository.js";
import { SupportAccessService } from "../services/control-api/dist/support-access.service.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

export async function verifySupportOversight(admin, supportUrl, otherClients) {
  const tenantId = "10000000-0000-4000-8000-000000000001";
  const ownerId = "10100000-0000-4000-8000-000000000001";
  const id = randomUUID();
  const phone = "+12025550138";
  const reason = "Check connectivity for " + phone;
  const requester = {
    subject: "support-requester",
    permissions: permissionsForPlatformRoles(["support"]),
  };
  const manager = {
    subject: "support-manager",
    permissions: permissionsForPlatformRoles(["platform_owner"]),
  };
  const previous = process.env.SUPPORT_ACCESS_DATABASE_URL;
  process.env.SUPPORT_ACCESS_DATABASE_URL = supportUrl.toString();
  const repository = new SupportAccessRepository();
  if (previous === undefined) delete process.env.SUPPORT_ACCESS_DATABASE_URL;
  else process.env.SUPPORT_ACCESS_DATABASE_URL = previous;
  const service = new SupportAccessService({}, repository);

  try {
    await withFixtureTenant(admin, tenantId, () =>
      admin.query(
        `INSERT INTO platform_support_access_requests
        (id,tenant_id,operator_subject,operator_email,operator_display_name,reason,
         requested_duration_seconds,state,approved_by,approved_at,access_expires_at)
       VALUES ($1,$2,$3,'requester@example.invalid','Synthetic requester',$4,
               900,'APPROVED',$5,now(),now()+interval '15 minutes')`,
        [id, tenantId, requester.subject, reason, ownerId],
      ),
    );
    for (const client of otherClients) {
      await assert.rejects(
        client.query(
          "SELECT app.operator_get_support_access_global($1,$2,$3)",
          [id, manager.subject, "denied"],
        ),
        { code: "42501" },
      );
    }

    await service.assign(id, manager.subject, manager, "assign");
    const queue = await service.globalList(null, 50, manager, "queue");
    const item = queue.items.find((row) => row.id === id);
    assert.equal(item.assigned_operator_subject, manager.subject);
    assert.equal(item.is_requester, false);
    assert.equal("reason" in item, false);
    const trace = randomUUID();
    const detail = await service.operatorGet(id, manager, trace);
    assert.deepEqual(Object.keys(detail).sort(), [
      "access_expires_at",
      "approved_at",
      "id",
      "is_requester",
      "request_expires_at",
      "requested_at",
      "requested_duration_seconds",
      "revoked_at",
      "scope",
      "state",
      "tenant_id",
      "version",
    ]);
    assert.deepEqual(item, {
      ...detail,
      tenant_name: "Tenant A",
      assigned_operator_subject: manager.subject,
    });
    assert.equal(detail.state, "APPROVED");
    assert.equal(detail.tenant_id, tenantId);
    assert.equal(JSON.stringify(item).includes(phone), false);
    const audit = await admin.query(
      `SELECT actor_id,new_value FROM audit_events
       WHERE tenant_id=$1 AND target_type='platform_support_access' AND target_id=$2
       AND action='support_access.status_inspected' AND request_id=$3`,
      [tenantId, id, trace],
    );
    assert.deepEqual(audit.rows, [
      {
        actor_id: manager.subject,
        new_value: { state: "APPROVED", source: "global_queue" },
      },
    ]);

    const assignedOnly = { ...manager, permissions: requester.permissions };
    await assert.rejects(
      service.operatorGet(id, assignedOnly, "assigned-only"),
      { status: 404 },
    );
    await assert.rejects(
      service.operatorGet(randomUUID(), manager, "missing"),
      { status: 404 },
    );
    await assert.rejects(service.overview(id, manager, "no-overview"), {
      status: 404,
    });
    const cancel = (operator) =>
      service.cancel(id, {
        operator,
        idempotencyKey: randomUUID(),
        requestId: randomUUID(),
      });
    await assert.rejects(cancel(manager), { status: 404 });

    const own = await service.operatorGet(id, requester, "requester");
    assert.equal(own.is_requester, true);
    assert.equal(own.reason, reason);
    const overview = await service.overview(
      id,
      requester,
      "authorized-overview",
    );
    assert.equal(overview.support_access.id, id);
    assert.ok(overview.connections.length > 0);
    assert.ok(overview.connections.every((row) => !("phone_e164" in row)));
    assert.equal((await cancel(requester)).state, "REVOKED");
    assert.equal(
      (await service.operatorGet(id, manager, "updated")).state,
      "REVOKED",
    );
  } finally {
    await repository.onModuleDestroy();
  }
}
