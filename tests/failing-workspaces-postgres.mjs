import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Client } from "pg";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { NativeMembershipService } from "../services/control-api/dist/native-membership.service.js";
import {
  NotificationDispatchService,
  raiseNotification,
} from "../services/control-api/dist/notifications.js";
import { pollFor } from "./support/poll-for.mjs";

const ALERT_PAGE = 100;
const MEMBERSHIP_PAGE = 25;

/** Workspaces whose background work always fails must not hold up the others. */
export async function verifyFailingWorkspaces({
  adminUrl,
  appUrl,
  legacyTenant,
}) {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = appUrl;
  // Two control API instances, each with its own connections.
  const databases = [new DatabaseService(), new DatabaseService()];
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  try {
    const memberships = await verifyMemberships(admin, databases[0]);
    const alerts = await verifyAlerts(admin, adminUrl, databases, legacyTenant);
    return { memberships, alerts };
  } finally {
    await Promise.allSettled(
      databases.map((database) => database.onModuleDestroy()),
    );
    await admin.end();
  }
}

// An upgraded workspace can have no audit history. A new one always has a
// settings audit, so deleting it cannot exercise a successful FK cascade.
export async function seedLegacyRetryWorkspace(admin) {
  const [id] = await createWorkspaces(admin, 1);
  return id;
}

/** One owner in each new workspace. */
async function createWorkspaces(admin, count, state = "ACTIVE") {
  const { rows } = await admin.query(
    `WITH created AS (
       INSERT INTO tenants(id,name,slug,state)
       SELECT id,'Synthetic queue','queue-'||id,$2 FROM (SELECT gen_random_uuid() AS id FROM generate_series(1,$1::int)) fresh
       RETURNING id
     ), people AS (
       INSERT INTO users(id,oidc_subject,email,display_name)
       SELECT id,'queue-'||id,'queue-'||id||'@example.invalid','Synthetic' FROM created RETURNING id
     ) SELECT created.id FROM created JOIN people USING (id)`,
    [count, state],
  );
  const ids = rows.map(({ id }) => id);
  await admin.query(
    "INSERT INTO tenant_memberships(tenant_id,user_id,role) SELECT id,id,'tenant_owner' FROM unnest($1::uuid[]) id",
    [ids],
  );
  return ids;
}

async function verifyMemberships(admin, database) {
  const applied = [];
  const helpDesk = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const change = JSON.parse(body);
      applied.push(change);
      response.end(
        JSON.stringify({
          state: "READY",
          native_user_id: String(40 + applied.length),
          revision: change.revision,
        }),
      );
    });
  });
  await new Promise((resolve) => helpDesk.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${helpDesk.address().port}`;
  // Every other workspace has a help desk that always fails.
  const reachable = new Set();
  const attempted = [];
  const service = new NativeMembershipService(database, {
    resolveCredentials: async (_reference, { tenantId }) => {
      attempted.push(tenantId);
      if (!reachable.has(tenantId))
        throw new Error("synthetic help desk failure");
      return { jwtSecret: "synthetic", apiToken: "synthetic" };
    },
  });
  const pending = () => database.pendingNativeMembershipTenants();
  const queue = (ids, age) =>
    admin.query(
      `INSERT INTO native_membership_projections(tenant_id,user_id,oidc_subject,email,display_name,role,member_state,updated_at)
       SELECT id,id,'queue-'||id,'queue-'||id||'@example.invalid','Synthetic','tenant_owner','ACTIVE',now()-$2::interval
         FROM unnest($1::uuid[]) id`,
      [ids, age],
    );
  const states = async (ids) =>
    (
      await admin.query(
        "SELECT DISTINCT sync_state FROM native_membership_projections WHERE tenant_id=ANY($1::uuid[]) ORDER BY 1",
        [ids],
      )
    ).rows.map((row) => row.sync_state);
  try {
    // Earlier scenarios may have left work; it must not count as this scenario's.
    await admin.query(
      "UPDATE native_membership_projections SET sync_state='UNAVAILABLE' WHERE sync_state='PENDING'",
    );
    const failing = await createWorkspaces(admin, MEMBERSHIP_PAGE);
    const [healthy] = await createWorkspaces(admin, 1);
    reachable.add(healthy);
    await admin.query(
      `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
       SELECT gen_random_uuid(),id,$2,'6.5.0','WORKING','fixture://queue','queue-'||id,'queue-'||id,
              'secret://tenants/'||id||'/zammad/service','secret://tenants/'||id||'/zammad/privacy'
         FROM unnest($1::uuid[]) id`,
      [[...failing, healthy], address],
    );
    await queue(failing, "2 hours");
    await queue([healthy], "1 hour");
    assert.deepEqual((await pending()).toSorted(), failing.toSorted());

    await service.drain();
    // The change is marked before the help desk is asked, so a failure leaves the queue.
    assert.ok(failing.every((id) => attempted.includes(id)));
    assert.deepEqual(await states(failing), ["UNAVAILABLE"]);
    assert.deepEqual(await pending(), [healthy]);
    await service.drain();
    assert.deepEqual(await states([healthy]), ["READY"]);
    assert.deepEqual(await pending(), []);

    // A removal in a workspace that just failed is tried at the next check, without waiting.
    const [left] = failing;
    const [successor] = await createWorkspaces(admin, 1);
    await admin.query(
      "UPDATE tenant_settings SET native_membership_sync_enabled=true WHERE tenant_id=$1",
      [left],
    );
    await admin.query(
      "INSERT INTO tenant_settings(tenant_id,native_membership_sync_enabled) VALUES($1,true) ON CONFLICT (tenant_id) DO NOTHING",
      [left],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES($1,$2,'tenant_owner')",
      [left, successor],
    );
    await admin.query(
      "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$1",
      [left],
    );
    reachable.add(left);
    applied.length = 0;
    assert.deepEqual(await pending(), [left]);
    await service.drain();
    assert.ok(
      applied.some(
        (change) => change.user_id === left && change.state === "REMOVED",
      ),
      "The help desk must receive the removal at once",
    );
    return { failing: failing.length, healthy: "served" };
  } finally {
    helpDesk.closeAllConnections();
    await new Promise((resolve) => helpDesk.close(resolve));
  }
}

async function verifyAlerts(admin, adminUrl, databases, legacyTenant) {
  const [database] = databases;
  const [first, second] = databases.map(
    (instance) => new NotificationDispatchService(instance),
  );
  const pending = () => database.pendingNotificationTenants();
  const breakWorkspaces = (ids) =>
    admin.query(
      "INSERT INTO synthetic_alert_failures SELECT unnest($1::uuid[])",
      [ids],
    );
  const repair = (ids) =>
    admin.query(
      "DELETE FROM synthetic_alert_failures WHERE workspace=ANY($1::uuid[])",
      [ids],
    );
  const queue = (ids, age) =>
    admin.query(
      `INSERT INTO notification_events(tenant_id,action,kind,dedupe_key,created_at)
       SELECT id,'RAISE','connection.attention','queue',now()-$2::interval FROM unnest($1::uuid[]) id`,
      [ids, age],
    );
  const retries = async (ids) =>
    (
      await admin.query(
        "SELECT tenant_id,attempts,next_attempt_at::text AS due FROM notification_dispatch_retries WHERE tenant_id=ANY($1::uuid[]) ORDER BY 1",
        [ids],
      )
    ).rows;
  const attempts = async (id) => (await retries([id]))[0]?.attempts ?? 0;
  const delivered = async (ids) =>
    (
      await admin.query(
        "SELECT tenant_id FROM notifications WHERE tenant_id=ANY($1::uuid[]) AND raised_at>now()-interval '90 days'",
        [ids],
      )
    ).rows.map((row) => row.tenant_id);
  /** The controlled clock: moves everything that waits into the past instead of sleeping. */
  const advance = async (seconds) => {
    for (const [table, column] of [
      ["notification_dispatch_retries", "next_attempt_at"],
      ["notification_events", "created_at"],
    ])
      await admin.query(
        `UPDATE ${table} SET ${column}=${column}-make_interval(secs=>$1::int)`,
        [seconds],
      );
  };

  await admin.query(`
    CREATE TABLE synthetic_alert_failures (workspace uuid PRIMARY KEY);
    GRANT SELECT ON synthetic_alert_failures TO wasalx_app;
    CREATE FUNCTION public.synthetic_alert_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM public.synthetic_alert_failures WHERE workspace=coalesce(NEW.tenant_id,OLD.tenant_id)) THEN
        RAISE EXCEPTION 'synthetic alert failure';
      END IF;
      RETURN coalesce(NEW,OLD);
    END $$;
    CREATE TRIGGER synthetic_alert_failure BEFORE INSERT OR DELETE ON notifications
      FOR EACH ROW EXECUTE FUNCTION public.synthetic_alert_failure();`);
  try {
    // Finish what earlier scenarios left, so the page belongs to this one.
    for (let round = 0; round < 20 && (await pending()).length; round += 1)
      await first.drain();
    assert.deepEqual(await pending(), []);

    const failing = await createWorkspaces(admin, ALERT_PAGE);
    const [healthy] = await createWorkspaces(admin, 1);
    await breakWorkspaces(failing);
    await queue(failing, "2 hours");
    await queue([healthy], "1 hour");
    assert.deepEqual((await pending()).toSorted(), failing.toSorted());
    await first.drain();
    await first.drain();
    assert.deepEqual(
      await delivered([healthy]),
      [healthy],
      "100 failing workspaces must not hold up a healthy one",
    );
    assert.deepEqual(await delivered(failing), []);
    assert.equal((await retries(failing)).length, ALERT_PAGE);

    // Success ends the back-off, and no alert was lost while it lasted.
    const [failed, ...recovering] = failing;
    await repair(recovering);
    await advance(300);
    await first.drain();
    assert.deepEqual(
      (await delivered(recovering)).toSorted(),
      recovering.toSorted(),
    );
    assert.deepEqual(await retries(recovering), []);

    // The wait doubles up to five minutes, then stays there.
    await admin.query(
      "DELETE FROM notification_dispatch_retries WHERE tenant_id=$1",
      [failed],
    );
    for (const [index, seconds] of [
      10, 20, 40, 80, 160, 300, 300, 300,
    ].entries()) {
      const { before } = (
        await admin.query("SELECT clock_timestamp()::text AS before")
      ).rows[0];
      await first.drain();
      const [row] = (
        await admin.query(
          `SELECT attempts,next_attempt_at BETWEEN $2::timestamptz+make_interval(secs=>$3::int)
             AND clock_timestamp()+make_interval(secs=>$3::int) AS expected
             FROM notification_dispatch_retries WHERE tenant_id=$1`,
          [failed, before, seconds],
        )
      ).rows;
      assert.deepEqual(row, { attempts: index + 1, expected: true });
      if (index < 7) await advance(seconds);
    }

    // New work during a back-off neither skips the wait nor makes it longer.
    const waiting = await retries([failed]);
    await database.withTenant(failed, (client) =>
      raiseNotification(client, {
        kind: "connection.attention",
        key: "during-back-off",
      }),
    );
    assert.deepEqual(await pending(), []);
    await first.drain();
    assert.deepEqual(await retries([failed]), waiting);
    await repair([failed]);
    await advance(300);
    assert.deepEqual(await pending(), [failed]);
    await first.drain();
    assert.equal((await delivered([failed])).length, 2);
    assert.deepEqual(await retries([failed]), []);
    // The next failure starts again from the shortest wait.
    await breakWorkspaces([failed]);
    await queue([failed], "1 minute");
    await first.drain();
    assert.equal(await attempts(failed), 1);

    // Two instances that fail on the same workspace together count as one failure.
    await advance(300);
    const locker = new Client({ connectionString: adminUrl });
    await locker.connect();
    await locker.query("BEGIN");
    await locker.query(
      "SELECT 1 FROM notification_dispatch_retries WHERE tenant_id=$1 FOR UPDATE",
      [failed],
    );
    // TypeScript private is an ordinary emitted method: this runs its real SQL.
    const both = [first.backOff(failed), second.backOff(failed)];
    try {
      await pollFor(
        async () =>
          (
            await admin.query(
              `SELECT count(*)::int AS count FROM pg_stat_activity
              WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%notification_dispatch_retries%'`,
            )
          ).rows[0].count === 2,
        "Both instances must wait for the same row",
        10_000,
        10,
      );
    } finally {
      await locker.end();
      await Promise.all(both);
    }
    assert.equal(await attempts(failed), 2);
    // Two instances on a recovered workspace deliver its alert once and leave no back-off.
    await repair([failed]);
    await admin.query("DELETE FROM notifications WHERE tenant_id=$1", [failed]);
    await advance(300);
    await Promise.all([first.drain(), second.drain()]);
    assert.deepEqual(await delivered([failed]), [failed]);
    assert.deepEqual(await retries([failed]), []);

    // Suspended and closing workspaces back off and recover like the others.
    const inactive = [
      ...(await createWorkspaces(admin, 1, "SUSPENDED")),
      ...(await createWorkspaces(admin, 1, "DELETING")),
    ];
    // This one has nothing new to send, only an alert past its age limit to delete.
    const [aged] = await createWorkspaces(admin, 1);
    const unusual = [...inactive, aged];
    await admin.query(
      "INSERT INTO notifications(tenant_id,user_id,kind,dedupe_key,raised_at) VALUES($1,$1,'connection.attention','aged',now()-interval '91 days')",
      [aged],
    );
    await breakWorkspaces(unusual);
    await queue(inactive, "1 hour");
    await first.drain();
    assert.deepEqual(await pending(), []);
    assert.deepEqual(
      (await retries(unusual)).map((row) => row.attempts),
      [1, 1, 1],
    );
    await repair(unusual);
    await advance(10);
    await first.drain();
    assert.deepEqual(
      (await delivered(inactive)).toSorted(),
      inactive.toSorted(),
    );
    assert.deepEqual(await retries(unusual), []);
    assert.deepEqual(await pending(), []);

    // More failing workspaces than fit in two pages, all due again every time: each still gets
    // its turn, and so does a healthy one that arrived last.
    const crowd = await createWorkspaces(admin, 2 * ALERT_PAGE + 19);
    crowd.push(legacyTenant);
    const [last] = await createWorkspaces(admin, 1);
    await breakWorkspaces(crowd);
    await queue(crowd, "2 hours");
    await queue([last], "1 hour");
    for (let round = 0; round < 3; round += 1) {
      await first.drain();
      await advance(300);
    }
    assert.deepEqual(await delivered([last]), [last]);
    assert.equal((await retries(crowd)).length, crowd.length);

    // One workspace cannot see another's back-off, and it leaves with the workspace.
    const [owner] = crowd;
    const visible = await database.withTenant(owner, (client) =>
      client.query("SELECT tenant_id FROM notification_dispatch_retries"),
    );
    assert.deepEqual(visible.rows, [{ tenant_id: owner }]);
    await assert.rejects(
      database.withTenant(owner, (client) =>
        client.query(
          "INSERT INTO notification_dispatch_retries(tenant_id,attempts,next_attempt_at) VALUES($1,1,now())",
          [randomUUID()],
        ),
      ),
      { code: "42501" },
    );
    const retained = await retries([owner]);
    await assert.rejects(
      admin.query("DELETE FROM tenants WHERE id=$1", [owner]),
      {
        code: "42501",
        message: "audit events are append-only",
      },
    );
    assert.deepEqual(await retries([owner]), retained);

    await repair([legacyTenant]);
    const deleted = await admin.query("DELETE FROM tenants WHERE id=$1", [
      legacyTenant,
    ]);
    assert.equal(deleted.rowCount, 1);
    assert.deepEqual(await retries([legacyTenant]), []);

    await repair(crowd);
    for (let round = 0; round < 4 && (await pending()).length; round += 1)
      await first.drain();
    assert.deepEqual(await pending(), []);
    return { failing: failing.length, crowd: crowd.length, healthy: "served" };
  } finally {
    await admin.query(`DROP TRIGGER IF EXISTS synthetic_alert_failure ON notifications;
      DROP FUNCTION IF EXISTS public.synthetic_alert_failure();
      DROP TABLE IF EXISTS synthetic_alert_failures;`);
  }
}
