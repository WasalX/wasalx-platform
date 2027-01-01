import assert from "node:assert/strict";
import { auditIdentity, settingsAudit } from "./support/tenant-audit.mjs";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { NotificationsController } from "../services/control-api/dist/notifications.controller.js";
import {
  NotificationDispatchService,
  raiseNotification,
  raiseNotificationOnce,
  resolveNotification,
} from "../services/control-api/dist/notifications.js";
import { NotificationMailerProcessor } from "../services/invitation-mailer/dist/notification-processor.js";
import { PostgresInvitationMailerStore } from "../services/invitation-mailer/dist/repository.js";

/** Runs the real API role, mailer role and triggers against two synthetic tenants. */
export async function verifyNotifications(
  adminUrl,
  appUrl,
  workerConfig,
  mailerUrl,
) {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  const worker = new Pool({ ...workerConfig, max: 1 });
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = appUrl;
  const database = new DatabaseService();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  const store = new PostgresInvitationMailerStore(mailerUrl);
  const dispatcher = new NotificationDispatchService(database);
  const controller = new NotificationsController(database);
  const [tenant, foreign, connection] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const person = (tenantId, role) => ({ tenantId, role, userId: randomUUID() });
  const owner = person(tenant, "tenant_owner");
  const agent = person(tenant, "agent");
  const suspended = person(tenant, "tenant_owner");
  const outsider = person(foreign, "tenant_owner");
  const email = ({ userId }) => `${userId}@example.invalid`;
  const request = (principal) => ({
    principal,
    id: `notifications-${principal.userId}`,
  });
  const list = (principal, query) => controller.list(request(principal), query);
  const raise = (tenantId, input) =>
    database.withTenant(tenantId, (client) => raiseNotification(client, input));
  const setConnection = (state) =>
    admin.query("UPDATE connections SET state=$1 WHERE id=$2", [
      state,
      connection,
    ]);
  const emails = async () =>
    (
      await admin.query(
        `SELECT email.state,alert.user_id,alert.kind FROM notification_emails email
           JOIN notifications alert ON alert.id=email.notification_id
          WHERE email.tenant_id=$1 ORDER BY email.created_at,alert.kind`,
        [tenant],
      )
    ).rows;
  const makeDue = () =>
    admin.query(
      "UPDATE notification_emails SET available_at=now()-interval '1 second' WHERE tenant_id=$1 AND state='PENDING'",
      [tenant],
    );
  const denied = (action) =>
    assert.rejects(action, (error) => error.code === "42501");

  try {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1::uuid,'Synthetic alerts','alerts-'||$1::text,'ACTIVE'),($2::uuid,'Foreign alerts','alerts-'||$2::text,'ACTIVE')",
      [tenant, foreign],
    );
    for (const member of [owner, agent, suspended, outsider]) {
      await admin.query("SELECT set_config('app.tenant_id',$1,false)", [
        member.tenantId,
      ]);
      await admin.query(
        "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1::uuid,$1::text,$2,'Synthetic')",
        [member.userId, email(member)],
      );
      await admin.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,$3,$4)",
        [
          member.tenantId,
          member.userId,
          member.role,
          member === suspended ? "SUSPENDED" : "ACTIVE",
        ],
      );
    }
    await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenant]);
    await admin.query(
      "INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference) VALUES($1,$2,'Support line','WAHA','GOWS','WORKING','secret://synthetic')",
      [connection, tenant],
    );

    // A failing number reaches every active member of its tenant, and nobody else.
    await setConnection("FAILED");
    await setConnection("DEGRADED");
    await dispatcher.dispatchTenant(tenant);
    const first = await list(owner);
    assert.equal(first.unread, 1);
    const [failing] = first.items;
    assert.deepEqual(
      [
        failing.kind,
        failing.view,
        failing.target,
        failing.occurrences,
        failing.text.en.title,
      ],
      [
        "connection.attention",
        "connections",
        { connection },
        1,
        "\u2068Support line\u2069 needs attention",
      ],
    );
    assert.match(failing.text.ar.title, /يحتاج إلى متابعة/u);
    assert.equal((await list(agent)).unread, 1);
    assert.equal((await list(suspended)).items.length, 0);
    assert.equal((await list(outsider)).items.length, 0);
    assert.equal((await list({ ...owner, tenantId: foreign })).items.length, 0);

    // Only a person who can fix the number is emailed by default, once it lasted two minutes.
    assert.deepEqual(await emails(), [
      { state: "PENDING", user_id: owner.userId, kind: "connection.attention" },
    ]);
    // The connector worker samples before any mailer runs, without access to jobs.
    await denied(worker.query("SELECT state FROM notification_emails"));
    const queueMetrics = async (client) =>
      (
        await client.query(
          `SELECT * FROM app.observability_runtime_metrics()
          WHERE dimension='notification_email' ORDER BY metric`,
        )
      ).rows;
    const expectedQueue = (age, depth) => [
      {
        metric: "queue_age_seconds",
        dimension: "notification_email",
        value: age,
      },
      { metric: "queue_depth", dimension: "notification_email", value: depth },
    ];
    assert.deepEqual(await queueMetrics(worker), expectedQueue(0, 0));
    // now() is fixed throughout the transaction. Roll back to the original delayed job.
    await admin.query("BEGIN");
    try {
      await admin.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      for (const [state, due, lease, age, depth] of [
        ["PENDING", -301, null, 301, 1],
        ["FAILED_RETRYABLE", 60, null, 0, 0],
        ["FAILED_RETRYABLE", -420, null, 420, 1],
        ["SENDING", -600, 30, 0, 0],
        ["SENDING", -600, -330, 330, 1],
        ["FAILED_TERMINAL", -600, null, 0, 0],
        ["CANCELLED", -600, null, 0, 0],
      ]) {
        await admin.query(
          `UPDATE notification_emails
              SET state=$2,available_at=now()+make_interval(secs=>$3),
                  lease_id=CASE WHEN $2='SENDING' THEN gen_random_uuid() END,
                  lease_expires_at=now()+make_interval(secs=>$4)
            WHERE tenant_id=$1`,
          [tenant, state, due, lease],
        );
        await admin.query("SET LOCAL ROLE wasalx_connector_worker");
        assert.deepEqual(
          await queueMetrics(admin),
          expectedQueue(age, depth),
          state,
        );
        await admin.query("RESET ROLE");
      }
    } finally {
      await admin.query("ROLLBACK");
    }
    const sent = [];
    const mailer = new NotificationMailerProcessor(
      {
        workerId: randomUUID(),
        batchSize: 10,
        maxAttempts: 3,
        portalOrigin: "https://portal.invalid",
        sender: "alerts@example.invalid",
      },
      store,
      {
        sendNotification: async (message) => (
          sent.push(message),
          { messageId: `receipt-${sent.length}` }
        ),
      },
    );
    await mailer.drainOnce();
    assert.equal(sent.length, 0);
    await makeDue();
    await mailer.drainOnce();
    assert.deepEqual(
      sent.map(({ recipient }) => recipient),
      [email(owner)],
    );
    assert.match(sent[0].subject, /^Support line needs attention · /u);
    assert.match(
      sent[0].text,
      /https:\/\/portal\.invalid\/app\?view=connections/u,
    );
    assert.equal((await emails())[0].state, "SENT");
    assert.deepEqual(await queueMetrics(worker), expectedQueue(0, 0));

    // Recovery closes the alert. A second outage soon after waits out the hour.
    await setConnection("WORKING");
    await dispatcher.dispatchTenant(tenant);
    const recovered = await list(owner);
    assert.equal(recovered.unread, 0);
    assert.ok(recovered.items[0].resolved_at);
    await setConnection("FAILED");
    await dispatcher.dispatchTenant(tenant);
    assert.equal((await list(owner)).unread, 1);
    const wait = await admin.query(
      "SELECT available_at>now()+interval '50 minutes' AS throttled FROM notification_emails WHERE tenant_id=$1 AND state='PENDING'",
      [tenant],
    );
    assert.deepEqual(wait.rows, [{ throttled: true }]);

    // Reading an alert in the portal cancels its waiting email, for that person only.
    const throughId = (await list(owner)).items[0].id;
    // The selector includes the resolved alert as well as the new outage.
    assert.deepEqual(await controller.read(request(owner), { throughId }), {
      updated: 2,
    });
    assert.equal((await list(owner)).unread, 0);
    assert.equal((await list(agent)).unread, 1);
    assert.deepEqual(
      await controller.read(request(outsider), {
        ids: [(await list(agent)).items[0].id],
      }),
      { updated: 0 },
    );
    assert.equal((await list(agent)).unread, 1);
    await makeDue();
    await mailer.drainOnce();
    assert.equal(sent.length, 1);
    assert.deepEqual(
      (await emails()).map(({ state }) => state),
      ["SENT", "CANCELLED"],
    );

    // The worker raises through its own role; repeats count on one alert, then start again once read.
    const workerRaise = async () => {
      const client = await worker.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [
          tenant,
        ]);
        await client.query(
          "SELECT app.raise_notification('message.not_sent','messages')",
        );
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    };
    await workerRaise();
    await workerRaise();
    await dispatcher.dispatchTenant(tenant);
    const [counted] = (await list(agent)).items;
    assert.equal(counted.occurrences, 2);
    assert.deepEqual(
      await controller.read(request(agent), { ids: [counted.id] }),
      { updated: 1 },
    );
    await workerRaise();
    await dispatcher.dispatchTenant(tenant);
    const [again] = (await list(agent)).items;
    assert.deepEqual(
      [again.id, again.occurrences, again.read_at],
      [counted.id, 1, null],
    );

    // Pages follow each other without gaps.
    const page = await list(agent, { limit: "1" });
    const next = await list(agent, { limit: "1", cursor: page.next_cursor });
    assert.deepEqual(
      [page.items[0].kind, next.items[0].kind],
      ["message.not_sent", "connection.attention"],
    );

    // Each person's choice is respected and audited once.
    const choice = { kind: "message.not_sent", inApp: false, email: true };
    await controller.updatePreference(request(agent), choice);
    await controller.updatePreference(request(agent), choice);
    const {
      inApp,
      email: byEmail,
      label,
    } = (await controller.preferences(request(agent))).find(
      ({ kind }) => kind === choice.kind,
    );
    assert.deepEqual({ inApp, email: byEmail }, { inApp: false, email: true });
    assert.ok(label.en && label.ar);
    assert.equal(
      (await controller.preferences(request(agent))).some(
        ({ kind }) => kind === "support.access_requested",
      ),
      false,
    );
    await assert.rejects(
      controller.updatePreference(request(agent), {
        kind: "support.access_requested",
        inApp: true,
        email: true,
      }),
      /invalid/u,
    );
    const audits = async (tenantId) =>
      (
        await admin.query(
          "SELECT * FROM audit_events WHERE tenant_id=$1 ORDER BY chain_seq",
          [tenantId],
        )
      ).rows;
    const actor = (person) => ({
      tenant_id: person.tenantId,
      actor_type: "USER",
      actor_id: person.userId,
      request_id: request(person).id,
      outcome: "SUCCESS",
    });
    const readAudit = (person, id) => ({
      ...actor(person),
      action: "notification.read",
      target_type: "notification",
      target_id: id,
    });
    const local = await audits(tenant);
    assert.deepEqual(local.map(auditIdentity), [
      settingsAudit(tenant),
      readAudit(owner, throughId),
      readAudit(agent, "batch"),
      {
        ...actor(agent),
        action: "notification.preference_updated",
        target_type: "user",
        target_id: agent.userId,
      },
    ]);
    assert.deepEqual(local[1].previous_value, {
      readAt: null,
      selector: throughId,
    });
    assert.deepEqual(local[1].new_value, { readAt: "set", count: 2 });
    assert.deepEqual(local[2].previous_value, {
      readAt: null,
      selector: "ids",
    });
    assert.deepEqual(local[2].new_value, { readAt: "set", count: 1 });
    assert.deepEqual(local[3].previous_value, {
      kind: choice.kind,
      inApp: true,
      email: false,
    });
    assert.deepEqual(local[3].new_value, choice);
    const remote = await audits(foreign);
    assert.deepEqual(remote.map(auditIdentity), [
      settingsAudit(foreign),
      readAudit(outsider, "batch"),
    ]);
    assert.deepEqual(remote[1].previous_value, {
      readAt: null,
      selector: "ids",
    });
    assert.deepEqual(remote[1].new_value, { readAt: "set", count: 0 });
    assert.deepEqual(
      (
        await admin.query(
          "SELECT kind,in_app,email FROM notification_preferences WHERE tenant_id=$1 AND user_id=$2",
          [tenant, agent.userId],
        )
      ).rows,
      [{ kind: choice.kind, in_app: false, email: true }],
    );
    await workerRaise();
    await dispatcher.dispatchTenant(tenant);
    assert.equal(
      (await list(agent)).items.some(({ kind }) => kind === choice.kind),
      false,
    );
    assert.equal((await list(owner)).items[0].kind, choice.kind);
    assert.ok(
      (await emails()).some(
        (row) =>
          row.user_id === agent.userId &&
          row.kind === choice.kind &&
          row.state === "PENDING",
      ),
    );

    // A support request reaches approvers and closes with the request.
    const support = randomUUID();
    await admin.query(
      `INSERT INTO platform_support_access_requests(id,tenant_id,operator_subject,operator_email,operator_display_name,reason,requested_duration_seconds)
       VALUES($1,$2,'synthetic-operator','operator@example.invalid','Synthetic operator','Synthetic alert check',3600)`,
      [support, tenant],
    );
    await dispatcher.dispatchTenant(tenant);
    assert.equal((await list(owner)).items[0].kind, "support.access_requested");
    assert.equal(
      (await list(agent)).items.some(({ kind }) => kind.startsWith("support.")),
      false,
    );

    // A reply target alert reaches only the named members, once for its key, also after it ended.
    const target = {
      kind: "reply_target.missed",
      key: "42:2026-12-25T10:05:00.000Z",
      userIds: [agent.userId, suspended.userId, outsider.userId],
      params: { ticket: "10042" },
    };
    const raiseTarget = (input = target) =>
      database.withTenant(tenant, (client) =>
        raiseNotificationOnce(client, input),
      );
    const targetAlerts = async (principal) =>
      (await list(principal)).items.filter(({ kind }) => kind === target.kind);
    await Promise.all([raiseTarget(), raiseTarget()]);
    await dispatcher.dispatchTenant(tenant);
    await raiseTarget();
    await dispatcher.dispatchTenant(tenant);
    const [missed, ...repeated] = await targetAlerts(agent);
    assert.deepEqual(
      [missed.occurrences, missed.view, missed.target, repeated],
      [1, "inbox", { ticket: "10042" }, []],
    );
    assert.deepEqual(await targetAlerts(owner), []);
    assert.deepEqual(await targetAlerts(outsider), []);
    await database.withTenant(tenant, (client) =>
      resolveNotification(client, target),
    );
    await dispatcher.dispatchTenant(tenant);
    await raiseTarget();
    await dispatcher.dispatchTenant(tenant);
    const [ended, ...later] = await targetAlerts(agent);
    assert.ok(ended.resolved_at);
    assert.deepEqual(later, []);
    await raiseTarget({ ...target, key: "42:2026-12-26T10:05:00.000Z" });
    await dispatcher.dispatchTenant(tenant);
    assert.equal((await targetAlerts(agent)).length, 2);

    // A rolled-back change leaves no alert, and unknown kinds are dropped.
    await assert.rejects(
      database.withTenant(tenant, async (client) => {
        await raiseNotification(client, {
          kind: "message.not_sent",
          key: "rolled-back",
        });
        throw new Error("rollback");
      }),
    );
    await raise(tenant, { kind: "synthetic.unknown", key: "x" });
    await database.withTenant(tenant, (client) =>
      resolveNotification(client, {
        kind: "message.not_sent",
        key: "messages",
      }),
    );
    await dispatcher.dispatchTenant(tenant);
    assert.equal(
      (
        await admin.query(
          "SELECT 1 FROM notification_events WHERE tenant_id=$1",
          [tenant],
        )
      ).rowCount,
      0,
    );
    assert.equal(
      (
        await admin.query(
          "SELECT 1 FROM notifications WHERE dedupe_key IN ('rolled-back','x')",
        )
      ).rowCount,
      0,
    );
    assert.ok(
      (await list(owner)).items.find(({ kind }) => kind === "message.not_sent")
        .resolved_at,
    );

    // An abandoned send is never repeated.
    await admin.query(
      `UPDATE notification_emails SET state='SENDING',lease_id=gen_random_uuid(),lease_expires_at=now()-interval '1 second'
        WHERE tenant_id=$1 AND state='PENDING' AND notification_id IN (SELECT id FROM notifications WHERE user_id=$2)`,
      [tenant, agent.userId],
    );
    await mailer.drainOnce();
    assert.equal(sent.length, 1);
    assert.ok(
      (await emails()).some(
        (row) =>
          row.user_id === agent.userId && row.state === "FAILED_TERMINAL",
      ),
    );

    // Roles hold only what they need.
    await denied(
      database.withTenant(tenant, (client) =>
        client.query(
          "INSERT INTO notification_events(tenant_id,action,kind,dedupe_key) VALUES($1,'RAISE','a.b','c')",
          [tenant],
        ),
      ),
    );
    await denied(
      database.withTenant(tenant, (client) =>
        client.query(
          "SELECT * FROM app.claim_notification_emails(gen_random_uuid(),1)",
        ),
      ),
    );
    const mailerClient = new Client({ connectionString: mailerUrl });
    await mailerClient.connect();
    try {
      await denied(mailerClient.query("SELECT 1 FROM notifications"));
      await denied(
        mailerClient.query("SELECT app.raise_notification('a.b','c')"),
      );
      await denied(
        mailerClient.query(
          "SELECT app.raise_notification_once('a.b','c',ARRAY[gen_random_uuid()],'{}')",
        ),
      );
      await denied(
        mailerClient.query(
          "SELECT * FROM app.claim_notification_emails(gen_random_uuid(),1)",
        ),
      );
    } finally {
      await mailerClient.end();
    }

    // Alerts leave with the person and after 90 days.
    await admin.query(
      "UPDATE notifications SET raised_at=now()-interval '91 days' WHERE tenant_id=$1 AND user_id=$2",
      [tenant, owner.userId],
    );
    assert.ok((await database.pendingNotificationTenants()).includes(tenant));
    await dispatcher.dispatchTenant(tenant);
    assert.equal((await list(owner)).items.length, 0);
    await admin.query(
      "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
      [tenant, agent.userId],
    );
    assert.equal(
      (
        await admin.query(
          "SELECT 1 FROM notification_preferences WHERE user_id=$1",
          [agent.userId],
        )
      ).rowCount,
      0,
    );
    return "verified";
  } finally {
    await Promise.allSettled([
      database.onModuleDestroy(),
      store.close(),
      worker.end(),
    ]);
    // Audit history is append-only, so the synthetic tenants stay in the disposable database.
    await admin.end();
  }
}
