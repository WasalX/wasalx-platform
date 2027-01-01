import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { Module } from "../services/control-api/node_modules/@nestjs/common/index.js";
import {
  NestFactory,
  Reflector,
} from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import {
  ContractTestPaymentGateway,
  webhookSignature,
} from "../packages/core/dist/billing-gateway.js";
import { AuthGuard } from "../services/control-api/dist/auth.guard.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
import { BillingGatewayController } from "../services/control-api/dist/billing-gateway.controller.js";
import {
  BILLING_GATEWAYS,
  BillingGatewayService,
} from "../services/control-api/dist/billing-gateway.service.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { registerJsonBodyGuard } from "../services/control-api/dist/json-body-guard.js";

export async function withGatewayLogin(admin, adminUrl, run) {
  const url = new URL(adminUrl);
  url.username = "gateway_" + randomUUID().replaceAll("-", "");
  url.password = randomUUID();
  await admin.query(
    `CREATE ROLE ${url.username} LOGIN PASSWORD '${url.password}' IN ROLE wasalx_billing_gateway_client`,
  );
  try {
    await run(url);
  } finally {
    await admin.query(`DROP ROLE ${url.username}`);
  }
}

// Only the identity issuer and external payment provider are synthetic.
// Every request goes through Nest, Fastify, the guards and the real DB roles.
export async function verifyGatewayRuntime({
  admin,
  app,
  url,
  tenant,
  foreign,
  userId,
  invoiceId,
  overview,
}) {
  const secret = randomUUID();
  const gateway = new ContractTestPaymentGateway(secret);
  const { provider } = gateway;
  const pool = new Pool({
    connectionString: url.href,
    max: 3,
    options: "-c role=wasalx_billing_gateway_client",
  });
  const routes = [tenant, foreign].map((tenantId) => ({
    tenantId,
    gateway,
    provider,
    pool,
    method: "CARD",
  }));
  const database = {
    async withTenant(tenantId, operation) {
      await app.query("BEGIN");
      try {
        await app.query("SELECT set_config('app.tenant_id',$1,true)", [
          tenantId,
        ]);
        const result = await operation(app);
        await app.query("COMMIT");
        return result;
      } catch (error) {
        await app.query("ROLLBACK");
        throw error;
      }
    },
  };
  const auth = {
    authenticate: (token, tenantId) => ({
      userId,
      tenantId,
      role: token === "reader" ? "tenant_admin" : "tenant_owner",
      authenticatedAt: Math.floor(Date.now() / 1000),
      authenticationMethods: token === "no-mfa" ? [] : ["mfa"],
    }),
  };
  let api;
  async function restart(configured = true) {
    await api?.close();
    class Runtime {}
    Module({
      controllers: [BillingGatewayController],
      providers: [
        BillingGatewayService,
        { provide: DatabaseService, useValue: database },
        ...(configured
          ? [{ provide: BILLING_GATEWAYS, useValue: routes }]
          : []),
      ],
    })(Runtime);
    const fastify = new FastifyAdapter();
    registerJsonBodyGuard(fastify);
    api = await NestFactory.create(Runtime, fastify, {
      logger: false,
      rawBody: true,
      abortOnError: false,
    });
    const reflector = new Reflector();
    api.useGlobalGuards(
      new AuthGuard(auth, reflector),
      new PermissionGuard(reflector),
    );
    await api.init();
  }
  const checkout = (token = "owner", tenantId = tenant, payload = {}) =>
    api.inject({
      method: "POST",
      url: `/v1/billing/invoices/${invoiceId}/checkout`,
      payload,
      headers: {
        "x-wasalx-tenant-id": tenantId,
        ...(token && { authorization: `Bearer ${token}` }),
      },
    });
  const send = async (
    event,
    tenantId = tenant,
    key = provider,
    tamper = false,
  ) => {
    // Whitespace is intentional. Reserializing parsed JSON invalidates this signature.
    const payload = JSON.stringify(event, null, 2);
    const signature = webhookSignature(secret, Buffer.from(payload));
    return (
      await api.inject({
        method: "POST",
        url: `/webhooks/billing/${key}/${tenantId}`,
        payload: tamper ? payload + " " : payload,
        headers: {
          "content-type": "application/json",
          "x-billing-signature": signature,
          "x-wasalx-tenant-id": foreign,
        },
      })
    ).statusCode;
  };
  const grant = () =>
    admin.query(
      "INSERT INTO billing_gateway_grants(tenant_id,login_role,provider) VALUES($1,$2::regrole,$3)",
      [tenant, url.username, provider],
    );
  const revoke = () =>
    admin.query(
      "DELETE FROM billing_gateway_grants WHERE login_role=$1::regrole AND tenant_id=$2",
      [url.username, tenant],
    );
  const get = async (sql, args) => (await admin.query(sql, args)).rows[0];
  const receipt = (event) =>
    get(
      `SELECT state,attempts,failure_code,next_attempt_at IS NOT NULL AS scheduled
    FROM billing_payment_webhooks WHERE provider=$1 AND event_id=$2`,
      [provider, event.eventId],
    );
  const due = (event) =>
    admin.query(
      "UPDATE billing_payment_webhooks SET next_attempt_at=now() WHERE provider=$1 AND event_id=$2 AND state='RECEIVED'",
      [provider, event.eventId],
    );
  const ledger = () =>
    get(
      `SELECT i.state,i.paid_minor=i.total_minor AS paid,s.state AS checkout,
    (SELECT count(*)::int FROM billing_payments p WHERE p.invoice_id=i.id AND p.recorded_by=$2) AS payments
    FROM billing_invoices i JOIN billing_checkout_sessions s ON s.invoice_id=i.id
    WHERE i.id=$1 AND s.idempotency_key=$3`,
      [invoiceId, url.username, gateway.sessions[0].idempotencyKey],
    );
  const failure = "fail_" + randomUUID().replaceAll("-", "");
  const removeFailure = () =>
    admin.query(
      `DROP TRIGGER IF EXISTS ${failure} ON billing_checkout_sessions; DROP FUNCTION IF EXISTS public.${failure}()`,
    );
  try {
    assert.equal(
      (await get("SELECT payment_provider FROM billing_settings"))
        .payment_provider,
      "MANUAL",
    );
    await restart(false);
    assert.equal((await checkout()).statusCode, 404);
    assert.equal(await send({}), 404);
    await restart();
    assert.equal((await checkout("")).statusCode, 401);
    assert.equal((await checkout("reader")).statusCode, 403);
    assert.equal((await checkout("no-mfa")).statusCode, 403);
    assert.equal(
      (await checkout("owner", tenant, { amountMinor: 1 })).statusCode,
      400,
    );
    await grant();
    assert.equal((await checkout()).statusCode, 404, "manual setting");
    await revoke();
    await admin.query("UPDATE billing_settings SET payment_provider=$1", [
      provider,
    ]);
    assert.equal((await checkout()).statusCode, 404, "ungranted");
    await grant();
    await admin.query(
      "INSERT INTO billing_gateway_grants(tenant_id,login_role,provider) VALUES($1,$2::regrole,$3)",
      [foreign, url.username, provider],
    );
    assert.equal(
      (await checkout("owner", foreign)).statusCode,
      404,
      "foreign invoice even with a grant",
    );
    assert.equal(gateway.sessions.length, 0);
    assert.deepEqual(
      await get(
        `SELECT target_id FROM audit_events WHERE tenant_id=$1 AND actor_type='USER'
         AND actor_id=$2 AND action='billing.checkout_requested'`,
        [foreign, userId],
      ),
      { target_id: foreign },
    );
    await assert.rejects(
      app.query("SELECT app.consume_billing_payment($1)", [provider]),
      { code: "42501" },
    );
    await assert.rejects(pool.query("SELECT * FROM billing_payment_webhooks"), {
      code: "42501",
    });
    const response = await checkout();
    assert.equal(response.statusCode, 201);
    assert.deepEqual((await checkout()).json(), response.json());
    assert.equal(gateway.sessions.length, 1);
    const input = gateway.sessions[0];
    const balance = await get(
      "SELECT (total_minor-paid_minor)::int AS amount,currency,clock_timestamp() AS occurred FROM billing_invoices WHERE id=$1",
      [invoiceId],
    );
    assert.deepEqual(
      [input.tenantId, input.invoiceId, input.amountMinor, input.currency],
      [tenant, invoiceId, balance.amount, balance.currency],
    );
    assert.equal(
      response.json().checkoutUrl,
      `https://payments.invalid/checkout/${encodeURIComponent(input.idempotencyKey)}`,
    );
    const event = {
      tenantId: tenant,
      provider,
      invoiceId,
      providerSessionId: "test-session:" + input.idempotencyKey,
      kind: "PAYMENT_SETTLED",
      eventId: randomUUID(),
      providerPaymentId: randomUUID(),
      amountMinor: input.amountMinor,
      currency: input.currency,
      occurredAt: balance.occurred.toISOString(),
      privateField: "synthetic-private-detail",
    };
    assert.equal(await send(event, tenant, provider, true), 401);
    assert.equal(await send(event, tenant, "OTHER"), 404);
    assert.equal(await send(event, foreign), 400);
    assert.equal(await send({ ...event, tenantId: foreign }, foreign), 409);
    for (const patch of [
      { tenantId: foreign },
      { provider: "OTHER" },
      { kind: "PAYMENT_FAILED" },
      { amountMinor: 0.5 },
      { providerPaymentId: "" },
      { occurredAt: "invalid" },
    ])
      assert.equal(await send({ ...event, ...patch }), 400);
    for (const patch of [
      { amountMinor: input.amountMinor - 1 },
      { currency: input.currency === "USD" ? "SAR" : "USD" },
      { invoiceId: randomUUID() },
      { providerSessionId: "wrong" },
      { occurredAt: "2000-01-01T00:00:00Z" },
    ])
      assert.equal(await send({ ...event, ...patch }), 409);
    assert.equal(await receipt(event), undefined);

    // Interrupt completion after the payment and standing updates. Recovery
    // must roll both back, and restarting cannot bypass the retry budget.
    await admin.query(`CREATE FUNCTION public.${failure}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic interruption'; END $$;
      CREATE TRIGGER ${failure} BEFORE UPDATE ON billing_checkout_sessions FOR EACH ROW
      WHEN (NEW.invoice_id='${invoiceId}' AND NEW.state='COMPLETED') EXECUTE FUNCTION public.${failure}()`);
    const failed = {
      ...event,
      eventId: randomUUID(),
      providerPaymentId: randomUUID(),
    };
    assert.equal(await send(failed), 202);
    const pending = {
      state: "RECEIVED",
      attempts: 1,
      scheduled: true,
      failure_code: "RETRY",
    };
    assert.deepEqual(await receipt(failed), pending);
    await restart();
    assert.deepEqual(await receipt(failed), pending);
    await due(failed);
    await restart();
    assert.deepEqual(await receipt(failed), { ...pending, attempts: 2 });
    await due(failed);
    await restart();
    const exhausted = {
      state: "FAILED",
      attempts: 3,
      failure_code: "SETTLEMENT_FAILED",
      scheduled: false,
    };
    assert.deepEqual(await receipt(failed), exhausted);
    assert.equal(await send(failed), 202);
    assert.deepEqual(await receipt(failed), exhausted);

    assert.deepEqual(await Promise.all([send(event), send(event)]), [202, 202]);
    assert.deepEqual(await receipt(event), pending);
    assert.deepEqual(await ledger(), {
      state: "OPEN",
      paid: false,
      checkout: "PENDING",
      payments: 0,
    });
    assert.equal((await overview()).subscription.state, "PAST_DUE");
    await removeFailure();
    await revoke();
    await due(event);
    await restart();
    assert.deepEqual(
      await receipt(event),
      pending,
      "revocation fences recovery",
    );
    assert.equal(await send(event), 404);
    await grant();
    await restart();
    assert.deepEqual(await receipt(event), {
      state: "PROCESSED",
      attempts: 2,
      failure_code: null,
      scheduled: false,
    });
    assert.equal(await send(event), 202);
    assert.equal(await send({ ...event, amountMinor: 1 }), 409);
    assert.equal(await send({ ...event, eventId: randomUUID() }), 409);
    assert.equal((await checkout()).statusCode, 404);
    assert.deepEqual(await ledger(), {
      state: "PAID",
      paid: true,
      checkout: "COMPLETED",
      payments: 1,
    });
    const { subscription } = await overview();
    assert.deepEqual(
      [subscription.state, subscription.lifecycleState],
      ["ACTIVE", "RECOVERED"],
    );
    const { payload, signature } = await get(
      "SELECT payload,signature FROM billing_payment_webhooks WHERE provider=$1 AND event_id=$2",
      [provider, event.eventId],
    );
    assert.equal("privateField" in payload, false);
    assert.match(signature, /^[a-f0-9]{64}$/u);
    const audit = (
      await admin.query(
        `SELECT a.action,a.tenant_id,a.new_value,p.safe_metadata
      FROM audit_events a JOIN platform_operations_audit_events p USING(request_id,action,target_id)
      WHERE a.actor_id=$1 ORDER BY a.action`,
        [url.username],
      )
    ).rows;
    assert.deepEqual(
      audit,
      [
        "billing.checkout_created",
        "billing.checkout_transitioned",
        "billing.gateway_payment_settled",
        "billing.settlement_failed",
        "billing.webhook_received",
        "billing.webhook_received",
      ].map((action) => ({
        action,
        tenant_id: tenant,
        new_value: {},
        safe_metadata: { tenant_id: tenant },
      })),
    );
  } finally {
    await api?.close();
    await pool.end();
    await removeFailure();
    await admin.query(
      "DELETE FROM billing_gateway_grants WHERE login_role=$1::regrole",
      [url.username],
    );
    await admin.query("UPDATE billing_settings SET payment_provider='MANUAL'");
  }
}
