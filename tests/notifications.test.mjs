import assert from "node:assert/strict";
import test from "node:test";
import {
  notificationKinds,
  notificationText,
} from "../packages/core/dist/notifications.js";
import { can, tenantRoles } from "../packages/core/dist/tenant-permissions.js";
import { NotificationsController } from "../services/control-api/dist/notifications.controller.js";
import { NotificationDispatchService } from "../services/control-api/dist/notifications.js";
import {
  NotificationMailerProcessor,
  notificationEmail,
} from "../services/invitation-mailer/dist/notification-processor.js";
import {
  HttpsTransactionalEmailProvider,
  InvitationDeliveryError,
  SmtpTransactionalEmailProvider,
  smtpNotificationMessage,
} from "../services/invitation-mailer/dist/provider.js";

const job = {
  id: "33333333-3333-4333-8333-333333333333",
  tenant_id: "11111111-1111-4111-8111-111111111111",
  attempts: 1,
  fencing_token: "1",
  recipient_email: ["staff", "example.home.arpa"].join("@"),
  workspace_name: "Synthetic <Workspace>",
  kind: "connection.attention",
  params: { name: "<b>Line</b>\r\nBcc: other" },
  occurrences: 1,
};
const config = {
  workerId: "22222222-2222-4222-8222-222222222222",
  batchSize: 10,
  maxAttempts: 2,
  portalOrigin: "https://portal.example.com",
  sender: ["alerts", "example.home.arpa"].join("@"),
};

test("a closing alert writes its day in each language", () => {
  const title = (locale) =>
    notificationText("workspace.closing", locale, { date: "2027-01-08" }, 1)
      .title;
  assert.equal(title("en"), "This workspace closes on January 8, 2027");
  assert.equal(title("ar"), "تُغلق مساحة العمل هذه في ٨ يناير ٢٠٢٧");
});

test("a workspace whose failure cannot even be recorded does not stop the others", async () => {
  const reached = [];
  const service = new NotificationDispatchService({
    pendingNotificationTenants: async () => ["unreachable", "healthy"],
    withTenant: async (tenantId) => {
      reached.push(tenantId);
      if (tenantId === "unreachable") throw new Error("synthetic");
    },
  });
  await service.drain();
  assert.deepEqual(reached, ["unreachable", "unreachable", "healthy"]);
});

test("every alert has text in both languages that uses only declared values", () => {
  for (const [kind, definition] of Object.entries(notificationKinds)) {
    for (const locale of ["en", "ar"]) {
      assert.ok(definition.label[locale]);
      const { title, body } = notificationText(
        kind,
        locale,
        {
          name: "Line",
          host: "hooks.example.com",
          date: "2027-01-08",
          ticket: "10042",
        },
        3,
      );
      assert.ok(title && body);
      assert.doesNotMatch(title + body, /[{}]|\u2068\u2069/u);
    }
    if (definition.emailPermission)
      for (const role of tenantRoles)
        if (can(role, definition.emailPermission))
          assert.ok(can(role, definition.permission), `${kind} ${role}`);
  }
  assert.ok(tenantRoles.every((role) => can(role, "notification:own")));
  assert.equal(
    notificationText("message.not_sent", "ar", {}, 12).title,
    "رسائل لم تُرسل: ١٢",
  );
});

test("an alert email carries both languages and escapes names", () => {
  const email = notificationEmail(job, config.portalOrigin);
  assert.doesNotMatch(email.subject, /\p{Cc}|[\u2068\u2069]/u);
  assert.match(email.html, /dir="ltr"[\s\S]*<hr>[\s\S]*dir="rtl"/u);
  assert.doesNotMatch(email.html, /<b>|<Workspace>/u);
  assert.equal(
    email.actionUrl,
    "https://portal.example.com/app?view=connections",
  );
  assert.equal(
    notificationEmail(
      {
        ...job,
        kind: "webhook.failing",
        params: { host: "hooks.example.com" },
      },
      config.portalOrigin,
    ).actionUrl,
    "https://portal.example.com/app?view=settings&tab=developer",
  );
  const target = notificationEmail(
    { ...job, kind: "reply_target.missed", params: { ticket: "10042" } },
    config.portalOrigin,
  );
  assert.equal(
    target.actionUrl,
    "https://portal.example.com/app?view=inbox&ticket=10042",
  );
  assert.match(target.subject, /^Reply target missed: conversation #10042 · /u);
  assert.throws(
    () =>
      notificationEmail(
        { ...job, kind: "synthetic.unknown" },
        config.portalOrigin,
      ),
    /unknown/u,
  );
});

test("SMTP and HTTPS providers deliver alerts with a stable identity", async (context) => {
  const secrets = {
    ready: async () => true,
    resolve: async () => ({ apiKey: "synthetic-provider-key" }),
  };
  const input = {
    ...notificationEmail(job, config.portalOrigin),
    recipient: job.recipient_email,
    sender: config.sender,
    templateId: "alert-v1",
    idempotencyKey: `notification-${job.id}`,
    deliveryId: job.id,
  };
  const sent = [];
  const smtp = new SmtpTransactionalEmailProvider(
    new URL("smtp://example.home.arpa:587"),
    "secret://email",
    secrets,
    config.sender,
    {
      mailerFactory: () => ({
        verify: async () => {},
        sendMail: async (message) => (
          sent.push(message),
          { accepted: [message.to], messageId: message.messageId }
        ),
        close: () => {},
      }),
    },
  );
  const { messageId } = await smtp.sendNotification(input);
  assert.equal(messageId, smtpNotificationMessage(input).messageId);
  assert.match(messageId, /^<wasalx-alert-[a-f0-9]{64}@example\.home\.arpa>$/u);
  assert.equal(sent[0].subject, input.subject);

  const fetched = context.mock.method(globalThis, "fetch", async () =>
    Response.json({ id: "receipt" }, { status: 202 }),
  );
  const https = new HttpsTransactionalEmailProvider(
    new URL("https://email.example.com/send"),
    "secret://email",
    secrets,
  );
  assert.deepEqual(await https.sendNotification(input), {
    messageId: "receipt",
  });
  const body = JSON.parse(fetched.mock.calls[0].arguments[1].body);
  assert.equal(body.template_id, "alert-v1");
  assert.deepEqual(Object.keys(body.personalization), [
    "subject",
    "text",
    "html",
    "action_url",
  ]);
});

test("failed alert emails retry within limits and test installs only reach allowed people", async () => {
  const run = async (overrides, attempts, error) => {
    const failures = [];
    let sends = 0;
    const processor = new NotificationMailerProcessor(
      { ...config, ...overrides },
      {
        claimNotifications: async () => [{ ...job, attempts }],
        completeNotification: async () => true,
        failNotification: async (_job, _worker, failure) => (
          failures.push(failure),
          true
        ),
      },
      {
        sendNotification: async () => {
          sends += 1;
          if (error) throw error;
          return { messageId: "receipt" };
        },
      },
    );
    return { result: await processor.drainOnce(), failures, sends };
  };
  const unavailable = new InvitationDeliveryError(
    "EMAIL_PROVIDER_UNAVAILABLE",
    true,
    "Unavailable",
  );
  assert.equal((await run({}, 1)).result.sent, 1);
  assert.equal((await run({}, 1, unavailable)).result.retrying, 1);
  assert.equal((await run({}, 2, unavailable)).result.terminal, 1);
  const blocked = await run({ testRecipients: new Set() }, 1);
  assert.equal(blocked.sends, 0);
  assert.equal(blocked.failures[0].code, "EMAIL_TEST_RECIPIENT_NOT_ALLOWED");
});

test("marking alerts read needs exactly one valid selection", async () => {
  const queries = [];
  const controller = new NotificationsController({
    withTenant: async (_tenantId, operation) =>
      operation({
        query: async (...args) => (
          queries.push(args),
          { rows: [], rowCount: 0 }
        ),
      }),
  });
  const request = {
    id: "notification-read-request",
    principal: { tenantId: job.tenant_id, userId: job.id, role: "agent" },
  };
  for (const body of [
    undefined,
    {},
    { ids: [] },
    { ids: ["x"] },
    { throughId: "x" },
    { ids: [job.id], throughId: job.id },
  ])
    await assert.rejects(
      controller.read(request, body),
      /either ids or throughId/u,
    );
  await controller.read(request, { ids: [job.id] });
  await controller.read(request, { throughId: job.id });
  assert.equal(queries.length, 4);
  assert.equal(
    queries.filter(([sql]) => sql.includes("INSERT INTO audit_events")).length,
    2,
  );
});

test("listing alerts reads the page and unread badge in one database query", async () => {
  const queries = [];
  const controller = new NotificationsController({
    withTenant: async (_tenantId, operation) =>
      operation({
        query: async (...args) => (
          queries.push(args),
          {
            rows: [
              {
                id: null,
                kind: "connection.attention",
                dedupe_key: "synthetic",
                params: {},
                occurrences: 0,
                raised_at: null,
                read_at: null,
                resolved_at: null,
                unread_count: 3,
              },
            ],
          }
        ),
      }),
  });
  const result = await controller.list(
    {
      principal: { tenantId: job.tenant_id, userId: job.id, role: "agent" },
    },
    { limit: "50" },
  );
  assert.equal(queries.length, 1);
  assert.equal(result.items.length, 0);
  assert.equal(result.unread, 3);
  assert.match(
    queries[0][0],
    /WITH page AS MATERIALIZED[\s\S]*unread AS MATERIALIZED/u,
  );
});
