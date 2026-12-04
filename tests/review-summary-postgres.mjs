import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

// The Overview counts open reviews from this aggregate, so it must agree with every page of the queue.
export async function verifyReviewSummary(f, review) {
  const sent = randomUUID(), failed = randomUUID(), unknown = randomUUID();
  await withFixtureTenant(f.admin, f.tenantId, async () => {
    for (const [id, state] of [[sent, "SENT"], [failed, "FAILED_TERMINAL"], [unknown, "OUTCOME_UNKNOWN"]]) {
      const inserted = await f.admin.query(
        `INSERT INTO delivery_outbox
          (id,tenant_id,connection_id,group_workspace_group_id,delivery_origin,message_body,content_type,idempotency_key,state)
         SELECT $1::uuid,tenant_id,connection_id,id,'GROUP_WORKSPACE','Synthetic review delivery','text/plain',$1::uuid::text,$4
         FROM whatsapp_groups WHERE tenant_id=$2 AND connection_id=$3 ORDER BY id LIMIT 1`,
        [id, f.tenantId, f.connectionId, state],
      );
      assert.equal(inserted.rowCount, 1, "fixture delivery was seeded");
    }
    // An unknown outcome opens its own review through the delivery trigger.
    await f.admin.query(
      `INSERT INTO quarantine_records (tenant_id,connection_id,delivery_id,source_kind,reason_code,safe_summary)
       SELECT $1,$2,id,'OUTBOUND','PROVIDER_DELIVERY_FAILED','Synthetic delivery review'
       FROM unnest($3::uuid[]) AS ids(id)`,
      [f.tenantId, f.connectionId, [sent, failed]],
    );
  });

  const open = [];
  let cursor;
  let pages = 0;
  do {
    const headers = new Map();
    const page = await review.list(f.request, "OPEN", cursor, undefined, {
      header: (name, value) => headers.set(name, value),
    });
    open.push(...page.map((row) => row.id));
    cursor = headers.get("x-next-cursor");
    pages += 1;
  } while (cursor);
  assert.ok(pages > 1 && open.length > 100, "open reviews span more than one page");
  assert.equal(new Set(open).size, open.length);
  assert.deepEqual(
    await review.summary(f.request),
    { open: open.length, attention: open.length - 2 },
    "every open review counts once; reviews of failed or unknown deliveries count with the delivery",
  );

  const otherTenant = { ...f.request, principal: { ...f.request.principal, tenantId: randomUUID() } };
  assert.deepEqual(await review.summary(otherTenant), { open: 0, attention: 0 }, "another workspace sees none of these reviews");
}
