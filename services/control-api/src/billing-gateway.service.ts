import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import {
  BILLING_CURRENCIES,
  BILLING_PAYMENT_METHODS,
  billingId,
  type BillingPaymentMethod,
} from "@wasalx/core/billing";
import type {
  CheckoutSession,
  PaymentGateway,
  PaymentGatewayInput,
  PaymentWebhook,
} from "@wasalx/core/billing-gateway";
import { recordStructuredLog } from "@wasalx/observability";
import type { Pool, PoolClient } from "pg";
import { sha256Hex } from "./webhook-security.js";

// No default adapter or fallback to application database credentials. The
// composition root owns the dedicated pools and tenant-specific verifiers.
export const BILLING_GATEWAYS = Symbol("billing gateways");
type Binding = {
  tenantId: string;
  provider: string;
  method: BillingPaymentMethod;
  gateway: PaymentGateway;
  pool: Pool;
};
type Quote = { input: PaymentGatewayInput; session: CheckoutSession | null };

@Injectable()
export class BillingGatewayService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly routes = new Map<string, Binding>();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    @Optional() @Inject(BILLING_GATEWAYS) bindings: readonly Binding[] = [],
  ) {
    for (const route of bindings) {
      if (
        billingId(route.tenantId) !== route.tenantId ||
        this.routes.has(route.tenantId) ||
        route.provider === "MANUAL" ||
        !/^[A-Z][A-Z0-9_]{1,39}$/u.test(route.provider) ||
        route.gateway.provider !== route.provider ||
        !BILLING_PAYMENT_METHODS.includes(route.method)
      )
        throw new Error("Invalid billing gateway binding");
      this.routes.set(route.tenantId, route);
    }
  }

  private route(tenantId: string, provider?: string) {
    const route = this.routes.get(tenantId);
    if (!route || (provider !== undefined && route.provider !== provider))
      throw new NotFoundException("Billing gateway unavailable");
    return route;
  }

  async checkout(tenantId: string, invoiceId: string) {
    const route = this.route(tenantId);
    const quote = async (client: PoolClient) =>
      (
        await client.query<{ result: Quote }>(
          "SELECT app.billing_checkout_quote($1,$2) AS result",
          [route.provider, invoiceId],
        )
      ).rows[0].result;
    const { input, session } = await transaction(route, quote);
    if (session) return checkoutResponse(session, route.provider);
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0)
      throw new ConflictException("Invalid invoice balance");

    // No database locks during provider I/O. A concurrent request uses the
    // same key. Recheck the grant and quote under lock before returning a URL.
    let created: CheckoutSession;
    try {
      created = await route.gateway.createCheckoutSession(
        { ...input },
        AbortSignal.timeout(10_000),
      );
    } catch {
      throw new ServiceUnavailableException("Checkout unavailable");
    }
    const { checkoutUrl, expiresAt } = checkoutResponse(
      created,
      route.provider,
    );
    return transaction(route, async (client) => {
      const current = await quote(client);
      if (current.session)
        return checkoutResponse(current.session, route.provider);
      if (current.input.idempotencyKey !== input.idempotencyKey)
        throw new ConflictException("Invoice changed");
      const result = await client.query<{ result: CheckoutSession }>(
        "SELECT app.create_billing_checkout_session($1,$2) AS result",
        [
          {
            ...input,
            provider: route.provider,
            providerSessionId: created.providerSessionId,
            state: "PENDING",
            checkoutUrl,
            expiresAt,
          },
          randomUUID(),
        ],
      );
      return checkoutResponse(result.rows[0].result, route.provider);
    });
  }

  async accept(
    tenantId: string,
    provider: string,
    raw: Uint8Array | undefined,
    signature: unknown,
  ) {
    const route = this.route(tenantId, provider);
    let event: PaymentWebhook;
    if (
      !raw?.length ||
      raw.length > 100_000 ||
      typeof signature !== "string" ||
      !signature ||
      signature.length > 1024
    )
      throw new BadRequestException("Invalid billing webhook");
    try {
      event = route.gateway.verifyWebhook(raw, signature);
    } catch {
      throw new UnauthorizedException("Invalid billing webhook");
    }
    const payload = settlement(route, event);
    const args = [
      provider,
      await sha256Hex(signature),
      await sha256Hex(raw),
      payload,
    ];
    const accepted = await transaction(
      route,
      async (client) =>
        (
          await client.query<{ accepted: boolean }>(
            "SELECT app.enqueue_billing_payment($1,$2,$3,$4) AS accepted",
            args,
          )
        ).rows[0].accepted,
    );
    // The receipt has committed. Losing this wake-up is safe.
    if (accepted) await this.consume(route, 1);
    return { accepted: true };
  }

  async onApplicationBootstrap() {
    if (this.routes.size) await this.recover();
  }

  onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async recover() {
    for (const route of this.routes.values()) await this.consume(route, 25);
    if (!this.stopped)
      this.timer = setTimeout(() => void this.recover(), 30_000).unref();
  }

  private async consume(route: Binding, limit: number) {
    try {
      for (let i = 0; i < limit && !this.stopped; i++) {
        const outcome = await transaction(
          route,
          async (client) =>
            (
              await client.query<{ outcome: string | null }>(
                "SELECT app.consume_billing_payment($1) AS outcome",
                [route.provider],
              )
            ).rows[0].outcome,
        );
        if (!outcome) break;
        if (outcome !== "PROCESSED")
          recordStructuredLog("warn", "billing.settlement_attempt", {
            tenantId: route.tenantId,
            outcome,
          });
      }
    } catch {
      recordStructuredLog("error", "billing.recovery_unavailable", {
        tenantId: route.tenantId,
      });
    }
  }
}

async function transaction<T>(
  route: Binding,
  run: (client: PoolClient) => Promise<T>,
) {
  let client: PoolClient | undefined;
  let broken = false;
  try {
    client = await route.pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      route.tenantId,
    ]);
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client?.query("ROLLBACK").catch(() => {
      broken = true;
    });
    if (error instanceof ConflictException) throw error;
    const code =
      error && typeof error === "object" && "code" in error ? error.code : "";
    if (code === "P0002" || code === "42501")
      throw new NotFoundException("Checkout unavailable");
    if (code === "23505" || code === "22023" || code === "40001")
      throw new ConflictException("Checkout mismatch");
    throw new ServiceUnavailableException("Billing gateway unavailable");
  } finally {
    client?.release(broken);
  }
}

function identifier(value: unknown) {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    value.trim() !== "" &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
  );
}

function checkoutResponse(session: CheckoutSession, provider: string) {
  const url =
    typeof session?.checkoutUrl === "string"
      ? URL.parse(session.checkoutUrl)
      : null;
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.href.length > 2000 ||
    session.provider !== provider ||
    !identifier(session.providerSessionId) ||
    session.state !== "PENDING" ||
    !(
      session.expiresAt === null ||
      (typeof session.expiresAt === "string" &&
        Date.parse(session.expiresAt) > Date.now())
    )
  )
    throw new ServiceUnavailableException("Invalid checkout");
  return { checkoutUrl: url.href, expiresAt: session.expiresAt };
}

// Persist only normalized settlement fields. Extra provider data never
// reaches the database, logs or audit metadata.
function settlement(route: Binding, event: PaymentWebhook) {
  try {
    if (
      event.kind === "PAYMENT_SETTLED" &&
      event.tenantId === route.tenantId &&
      event.provider === route.provider &&
      identifier(event.eventId) &&
      identifier(event.providerPaymentId) &&
      identifier(event.providerSessionId) &&
      BILLING_CURRENCIES.includes(event.currency) &&
      Number.isSafeInteger(event.amountMinor) &&
      event.amountMinor > 0 &&
      typeof event.occurredAt === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/u.test(
        event.occurredAt,
      ) &&
      new Date(event.occurredAt).toISOString().slice(0, 19) ===
        event.occurredAt.slice(0, 19)
    ) {
      return {
        kind: event.kind,
        invoiceId: billingId(event.invoiceId),
        providerSessionId: event.providerSessionId,
        eventId: event.eventId,
        providerPaymentId: event.providerPaymentId,
        amountMinor: event.amountMinor,
        currency: event.currency,
        occurredAt: event.occurredAt,
        method: route.method,
      };
    }
  } catch {
    throw new BadRequestException("Invalid settlement");
  }
  throw new BadRequestException("Invalid settlement");
}
