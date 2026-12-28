import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { InboundRepository } from "../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

const EVENTS = 12;
const CHAT = "12025550170@c.us";
// Fixed IDs that fall while arrival rises. Rows are also inserted newest first, so reading them
// by table position, by ID or by ID hash gives the same wrong order on every run.
const arrivals = eventIds("5c1a0000", EVENTS).toReversed();
const tied = eventIds("5c1b0000", EVENTS);

/** A claim must hand over events in the order they were accepted, because each chat is worked through in that order. */
export async function verifyInboundClaimOrder({ adminUrl, workerConfig }) {
  const admin = new Client({ connectionString: adminUrl });
  const pool = new Pool({ ...workerConfig, max: 1 });
  const repository = new InboundRepository(pool);
  const [tenant, foreign] = [randomUUID(), randomUUID()];
  await admin.connect();
  try {
    const connection = await seedConnection(admin, tenant);
    const foreignConnection = await seedConnection(admin, foreign);
    await addEvents(
      admin,
      tenant,
      connection,
      arrivals.map((id, index) => ({ id, second: index })).toReversed(),
    );
    await addEvents(admin, foreign, foreignConnection, [
      { id: randomUUID(), second: 0 },
    ]);
    await assertWorkerIsolation(pool, tenant);

    const failures = [];
    const check = (label, events, expected, attempts) => {
      try {
        assert.deepEqual(
          events.map((event) => event.id),
          expected,
          label,
        );
        assert.ok(
          events.every(
            (event) => event.tenantId === tenant && event.attempts === attempts,
          ),
          `${label}: workspace and attempts`,
        );
      } catch (error) {
        failures.push(error);
      }
    };

    const firstLease = randomUUID();
    const first = await repository.claim(tenant, firstLease, EVENTS);
    check("new events are claimed in arrival order", first, arrivals, 1);

    // The oldest event becomes available last, as after a longer backoff. All are due again.
    const dueAt = Date.now() - 60_000;
    for (const event of first)
      await repository.fail(
        event,
        firstLease,
        true,
        "Synthetic retry",
        new Date(dueAt - arrivals.indexOf(event.id) * 1_000).toISOString(),
      );
    check(
      "retried events keep their arrival order",
      await repository.claim(tenant, randomUUID(), EVENTS),
      arrivals,
      2,
    );

    await addEvents(
      admin,
      tenant,
      connection,
      tied.map((id) => ({ id, second: EVENTS })).toReversed(),
    );
    check(
      "events accepted at the same instant are claimed in a stable order",
      await repository.claim(tenant, randomUUID(), EVENTS),
      tied,
      1,
    );

    const untouched = await withFixtureTenant(
      admin,
      foreign,
      async () =>
        (
          await admin.query(
            "SELECT count(*)::integer AS count FROM event_inbox WHERE tenant_id=$1 AND status='ACCEPTED' AND attempts=0",
            [foreign],
          )
        ).rows[0].count,
    );
    assert.equal(untouched, 1, "another workspace keeps its event");
    if (failures.length)
      throw new AggregateError(failures, "Inbound claims are out of order");
    return { fresh: EVENTS, retried: EVENTS, tied: EVENTS };
  } finally {
    await repository.close();
    try {
      for (const id of [tenant, foreign])
        await withFixtureTenant(admin, id, () =>
          admin.query("DELETE FROM event_inbox WHERE tenant_id=$1", [id]),
        );
    } finally {
      await admin.end();
    }
  }
}

function eventIds(prefix, count) {
  return Array.from(
    { length: count },
    (_, index) =>
      `${prefix}-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  );
}

async function seedConnection(admin, tenant) {
  const connection = randomUUID();
  await admin.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Claim order',$2,'ACTIVE')",
    [tenant, `claim-order-${tenant}`],
  );
  await withFixtureTenant(admin, tenant, () =>
    admin.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
       VALUES($1::uuid,$2::uuid,'Claim order','WAHA','GOWS','WORKING','secret://'||$2||'/connections/'||$1||'/waha')`,
      [connection, tenant],
    ),
  );
  return connection;
}

/** Inserts one chat's messages in the given table order; `second` is when each was accepted. */
async function addEvents(admin, tenant, connection, events) {
  await withFixtureTenant(admin, tenant, async () => {
    for (const { id, second } of events)
      await admin.query(
        `INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,received_at,available_at)
         SELECT $1::uuid,$2,$3,'WAHA',$1::uuid::text,'message',$4,repeat('0',64),'ACCEPTED',accepted.at,accepted.at
           FROM (SELECT date_trunc('hour',now())-interval '2 hours'+$5*interval '1 second' AS at) accepted`,
        [
          id,
          tenant,
          connection,
          { event: "message", payload: { from: CHAT } },
          second,
        ],
      );
  });
}

/** The claims must run as the worker role with row-level security, not as an owner that bypasses it. */
async function assertWorkerIsolation(pool, tenant) {
  const client = await pool.connect();
  try {
    await withFixtureTenant(client, tenant, async () => {
      const role = (
        await client.query(
          `SELECT current_user AS name,rolsuper OR rolbypassrls AS bypasses,
                  row_security_active('public.event_inbox') AS secured,
                  (SELECT count(*)::integer FROM event_inbox) AS visible
             FROM pg_roles WHERE rolname=current_user`,
        )
      ).rows[0];
      assert.deepEqual(role, {
        name: "wasalx_connector_worker",
        bypasses: false,
        secured: true,
        visible: EVENTS,
      });
    });
  } finally {
    client.release();
  }
}
