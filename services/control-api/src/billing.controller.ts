import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpException,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import type { PoolClient } from "pg";
import {
  BILLING_DOCUMENTS,
  BILLING_INVOICE_STATES,
  billingEInvoiceProblems,
  billingId,
  parseBillingCancellation,
  parseBillingOperatorCancellation,
  parseBillingPayment,
  parseBillingPlan,
  parseBillingPlanChoice,
  parseBillingProfile,
  parseBillingSettings,
  parseBillingSubscription,
  parseBillingVoid,
  parseZatcaConnection,
  parseZatcaDisconnection,
  type BillingAccount,
  type BillingInvoice,
  type BillingInvoicePage,
  type BillingOverview,
  type ZatcaConnection,
} from "@wasalx/core/billing";
import { isProductFeature } from "@wasalx/core/product-features";
import { csvCell } from "./audit.controller.js";
import { appendAudit } from "./audit.js";
import {
  BillingRepository,
  type BillingCommand,
} from "./billing.repository.js";
import { decimal, issuedDocument } from "./billing-document.js";
import { eInvoiceXml } from "./billing-einvoice.js";
import { billingPdf } from "./billing-pdf.js";
import { DatabaseService } from "./database.service.js";
import { listLimit } from "./list-pagination.js";
import { Requires } from "./permission.guard.js";
import {
  PlatformOperatorGuard,
  RequiresPlatform,
  PlatformOperatorOnly,
  SkipTenantAuthentication,
} from "./platform-operator-auth.js";
import { ZatcaService } from "./zatca.service.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import type { PlatformOperatorRequest } from "./tenant-provisioning.types.js";
import type { AuthenticatedRequest } from "./types.js";

const EXPORT_LIMIT = 1000;

@Controller("v1/billing")
export class BillingController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  @Requires("billing:read")
  overview(@Req() request: AuthenticatedRequest) {
    return this.run(request, (client) =>
      one<BillingOverview>(client, "SELECT app.billing_overview() AS result"),
    );
  }

  @Get("invoices")
  @Requires("billing:read")
  invoices(
    @Req() request: AuthenticatedRequest,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
  ) {
    const page = [
      cursor === undefined ? null : parsed(() => billingId(cursor)),
      listLimit(limit),
    ];
    return this.run(request, (client) =>
      one<BillingInvoicePage>(
        client,
        "SELECT app.tenant_billing_invoices($1,$2) AS result",
        page,
      ),
    );
  }

  @Get("invoices/export")
  @Requires("billing:export")
  async export(
    @Req() request: AuthenticatedRequest,
    @Res() reply: FastifyReply,
  ) {
    const csv = await this.run(request, async (client) => {
      const page = await one<BillingInvoicePage>(
        client,
        "SELECT app.tenant_billing_invoices(NULL,$1) AS result",
        [EXPORT_LIMIT],
      );
      await appendAudit(client, request.principal, {
        action: "billing.invoices_exported",
        targetType: "billing_invoice",
        targetId: "all",
        requestId: String(request.id),
        newValue: { count: page.invoices.length },
      });
      return billingInvoiceCsv(page.invoices);
    });
    reply
      .header("cache-control", "private, no-store")
      .header("content-type", "text/csv; charset=utf-8")
      .header("x-content-type-options", "nosniff")
      .header(
        "content-disposition",
        'attachment; filename="wasalx-invoices.csv"',
      )
      .send(csv);
  }

  @Get("invoices/:invoiceId/pdf")
  @Requires("billing:export")
  async pdf(
    @Req() request: AuthenticatedRequest,
    @Res() reply: FastifyReply,
    @Param("invoiceId") invoiceId: string,
    @Query("document") kind?: string,
  ) {
    const id = parsed(() => billingId(invoiceId));
    const invoice = await this.run(request, async (client) => {
      const result = (
        await client.query<{ result: BillingInvoice | null }>(
          "SELECT app.tenant_billing_invoice($1) AS result",
          [id],
        )
      ).rows[0]?.result;
      if (!result)
        throw new NotFoundException("The billing record was not found");
      await appendAudit(client, request.principal, {
        action: "billing.invoice_downloaded",
        targetType: "billing_invoice",
        targetId: id,
        requestId: String(request.id),
        newValue: { document: documentKind(kind) },
      });
      return result;
    });
    await sendPdf(reply, invoice, kind, (documentId) =>
      this.run(request, (client) =>
        one<ClearedFile>(
          client,
          "SELECT app.tenant_billing_zatca_xml($1) AS result",
          [documentId],
        ),
      ),
    );
  }

  @Post("plan")
  @Requires("billing:write")
  choosePlan(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = parsed(() => parseBillingPlanChoice(body));
    return this.change(
      request,
      "changing the plan",
      "billing.plan_changed",
      { plan_version_id: input.planVersionId },
      (client) =>
        one<BillingAccount>(
          client,
          "SELECT app.choose_billing_plan($1,$2) AS result",
          [input.planVersionId, input.expectedRevision],
        ),
    );
  }

  @Post("cancellation")
  @Requires("billing:write")
  cancel(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = parsed(() => parseBillingCancellation(body));
    return this.change(
      request,
      "cancelling the plan",
      "billing.subscription_cancelled",
      { when: "RENEWAL" },
      (client) =>
        one<BillingAccount>(
          client,
          "SELECT app.cancel_billing_plan($1) AS result",
          [input.expectedRevision],
        ),
    );
  }

  @Put("profile")
  @Requires("billing:write")
  saveProfile(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const input = parsed(() => parseBillingProfile(body));
    // The details are personal data, so the audit says only that they changed.
    return this.change(
      request,
      "changing billing details",
      "billing.details_updated",
      {},
      (client) =>
        one<BillingAccount>(
          client,
          "SELECT app.save_billing_profile($1::jsonb) AS result",
          [JSON.stringify(input)],
        ),
    );
  }

  private change(
    request: AuthenticatedRequest,
    label: string,
    action: string,
    newValue: Record<string, unknown>,
    write: (client: PoolClient) => Promise<BillingAccount>,
  ) {
    return this.run(request, async (client) => {
      await requirePrivilegedAuthentication(client, request.principal, label);
      const result = await write(client);
      await appendAudit(client, request.principal, {
        action,
        targetType: "tenant_subscription",
        targetId: request.principal.tenantId,
        requestId: String(request.id),
        newValue,
      });
      return result;
    });
  }

  private async run<T>(
    request: AuthenticatedRequest,
    operation: (client: PoolClient) => Promise<T>,
  ) {
    try {
      return await this.database.withTenant(
        request.principal.tenantId,
        operation,
      );
    } catch (error) {
      throw billingError(error);
    }
  }
}

@Controller("platform/v1/billing")
@SkipTenantAuthentication()
@PlatformOperatorOnly()
@UseGuards(PlatformOperatorGuard)
export class PlatformBillingController {
  constructor(
    private readonly billing: BillingRepository,
    private readonly zatca: ZatcaService,
  ) {}

  @Get("catalog")
  catalog() {
    return this.run(() => this.billing.catalog());
  }

  @Get("tenants/:tenantId/addons")
  addons(@Param("tenantId") tenantId: string) {
    return this.run(() =>
      this.billing.addons(parsed(() => billingId(tenantId))),
    );
  }

  @Post("tenants/:tenantId/addons/:addonId")
  @RequiresPlatform("costs:manage")
  addonOverride(
    @Req() request: PlatformOperatorRequest,
    @Param("tenantId") tenantId: string,
    @Param("addonId") addonId: string,
    @Body() body: unknown,
  ) {
    const value = parsed(() => body as Record<string, unknown>);
    const priceMinor =
      value.priceMinor == null ? null : Number(value.priceMinor);
    const quota = value.quota == null ? null : Number(value.quota);
    if (
      (priceMinor !== null &&
        (!Number.isSafeInteger(priceMinor) || priceMinor < 0)) ||
      (quota !== null && (!Number.isSafeInteger(quota) || quota < 0)) ||
      (value.term !== null &&
        value.term !== undefined &&
        !["MONTH", "YEAR", "ONE_TIME"].includes(String(value.term)))
    )
      throw new BadRequestException("The add-on override is invalid");
    return this.run(() =>
      this.billing.addonOverride(
        {
          tenantId: parsed(() => billingId(tenantId)),
          addonId: parsed(() => billingId(addonId)),
          priceMinor,
          quota,
          term: value.term == null ? null : String(value.term),
          expectedRevision: Number(value.expectedRevision ?? 0),
        },
        actor(request),
      ),
    );
  }

  @Get("revenue")
  revenue(
    @Req() request: PlatformOperatorRequest,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
  ) {
    return this.run(() =>
      this.billing.revenue(
        cursor === undefined ? null : parsed(() => billingId(cursor)),
        listLimit(limit),
        actor(request),
      ),
    );
  }

  @Post("adjustments")
  @RequiresPlatform("costs:manage")
  adjustment(
    @Req() request: PlatformOperatorRequest,
    @Headers("idempotency-key") key: string | undefined,
    @Body() body: unknown,
  ) {
    if (!key || key.trim() !== key || key.length > 255)
      throw new BadRequestException("A valid idempotency key is required");
    const input = parsed(() => {
      const value = body as Record<string, unknown>;
      const tenantId = billingId(value.tenantId);
      const amountMinor = Number(value.amountMinor);
      if (
        !Number.isSafeInteger(amountMinor) ||
        amountMinor <= 0 ||
        !["CREDIT", "DEBIT"].includes(String(value.kind)) ||
        !["SAR", "USD"].includes(String(value.currency)) ||
        typeof value.reason !== "string" ||
        value.reason.length < 1 ||
        value.reason.length > 240
      )
        throw new Error("invalid");
      return {
        tenantId,
        invoiceId: value.invoiceId ? billingId(value.invoiceId) : null,
        metaCostStatementId: value.metaCostStatementId
          ? billingId(value.metaCostStatementId)
          : null,
        kind: String(value.kind),
        amountMinor,
        currency: String(value.currency),
        reason: value.reason,
        idempotencyKey: key,
      };
    });
    return this.run(() => this.billing.adjustment(input, actor(request)));
  }

  @Get("invoices")
  invoices(
    @Req() request: PlatformOperatorRequest,
    @Query("tenantId") tenant?: string,
    @Query("state") state?: string,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
  ) {
    if (
      state !== undefined &&
      !BILLING_INVOICE_STATES.some((known) => known === state)
    )
      throw new BadRequestException("The invoice state is invalid");
    const id = (value?: string) =>
      value === undefined ? null : parsed(() => billingId(value));
    const filter = {
      tenantId: id(tenant),
      state: state ?? null,
      cursor: id(cursor),
      limit: listLimit(limit),
    };
    return this.run(() => this.billing.invoices(filter, actor(request)));
  }

  @Get("tenants/:tenantId")
  tenant(
    @Req() request: PlatformOperatorRequest,
    @Param("tenantId") tenantId: string,
  ) {
    const id = parsed(() => billingId(tenantId));
    return this.run(() => this.billing.tenant(id, actor(request)));
  }

  @Get("tenants/:tenantId/invoices/:invoiceId/pdf")
  async pdf(
    @Req() request: PlatformOperatorRequest,
    @Res() reply: FastifyReply,
    @Param("tenantId") tenantId: string,
    @Param("invoiceId") invoiceId: string,
    @Query("document") kind?: string,
  ) {
    await sendPdf(
      reply,
      await this.invoice(request, tenantId, invoiceId),
      kind,
      (documentId) => this.cleared(documentId),
    );
  }

  /** The file that ZATCA cleared. Before that, an unsigned one to check with ZATCA's validator. */
  @Get("tenants/:tenantId/invoices/:invoiceId/xml")
  async xml(
    @Req() request: PlatformOperatorRequest,
    @Res() reply: FastifyReply,
    @Param("tenantId") tenantId: string,
    @Param("invoiceId") invoiceId: string,
    @Query("document") kind?: string,
  ) {
    const invoice = await this.invoice(request, tenantId, invoiceId);
    if (billingEInvoiceProblems(invoice).length)
      throw new ConflictException(
        "The invoice lacks details that an e-invoice needs",
      );
    const document = issued(invoice, kind);
    const cleared =
      invoice.zatca[document.kind]?.state === "CLEARED"
        ? (await this.cleared(document.uuid)).xml
        : null;
    sendFile(
      reply,
      `${document.number}.xml`,
      "application/xml; charset=utf-8",
      cleared ?? eInvoiceXml(document),
    );
  }

  @Get("zatca")
  zatcaStatus() {
    return this.run(() => this.billing.zatca<ZatcaConnection>("status"));
  }

  @Post("zatca")
  @RequiresPlatform("costs:manage")
  connectZatca(@Req() request: PlatformOperatorRequest, @Body() body: unknown) {
    const input = parsed(() => parseZatcaConnection(body));
    return this.run(() => this.zatca.connect(input, actor(request)));
  }

  @Post("zatca/off")
  @RequiresPlatform("costs:manage")
  disconnectZatca(
    @Req() request: PlatformOperatorRequest,
    @Body() body: unknown,
  ) {
    const { expectedVersion } = parsed(() => parseZatcaDisconnection(body));
    return this.run(() =>
      this.zatca.disconnect(expectedVersion, actor(request)),
    );
  }

  @Post("zatca/documents/:attemptId/resend")
  @RequiresPlatform("costs:manage")
  resendZatca(
    @Req() request: PlatformOperatorRequest,
    @Param("attemptId") attemptId: string,
  ) {
    const id = parsed(() => billingId(attemptId));
    const { requestId, subject } = actor(request);
    return this.run(() =>
      this.billing.zatca<ZatcaConnection>("resend", [id, subject, requestId]),
    );
  }

  @Post("plans")
  @RequiresPlatform("costs:manage")
  savePlan(
    @Req() request: PlatformOperatorRequest,
    @Headers("idempotency-key") key: string | undefined,
    @Body() body: unknown,
  ) {
    return this.command(request, key, "SAVE_PLAN", null, () =>
      parseBillingPlan(body, isProductFeature),
    );
  }

  @Post("settings")
  @RequiresPlatform("costs:manage")
  saveSettings(
    @Req() request: PlatformOperatorRequest,
    @Headers("idempotency-key") key: string | undefined,
    @Body() body: unknown,
  ) {
    return this.command(request, key, "SAVE_SETTINGS", null, () =>
      parseBillingSettings(body),
    );
  }

  @Post("tenants/:tenantId/subscription")
  @RequiresPlatform("costs:manage")
  setSubscription(
    @Req() request: PlatformOperatorRequest,
    @Headers("idempotency-key") key: string | undefined,
    @Param("tenantId") tenantId: string,
    @Body() body: unknown,
  ) {
    const input = parsed(() => parseBillingSubscription(body));
    if (input.when === "NOW") {
      if (!key || key.trim() !== key || key.length > 255)
        throw new BadRequestException("A valid idempotency key is required");
      return this.run(() =>
        this.billing.planNow(
          parsed(() => billingId(tenantId)),
          input.planVersionId,
          input.expectedRevision,
          input.trialDays,
          key as string,
          actor(request),
        ),
      );
    }
    return this.command(
      request,
      key,
      "SET_SUBSCRIPTION",
      tenantId,
      () => input,
    );
  }

  @Post("tenants/:tenantId/cancellation")
  @RequiresPlatform("costs:manage")
  cancel(
    @Req() request: PlatformOperatorRequest,
    @Headers("idempotency-key") key: string | undefined,
    @Param("tenantId") tenantId: string,
    @Body() body: unknown,
  ) {
    return this.command(request, key, "CANCEL_SUBSCRIPTION", tenantId, () =>
      parseBillingOperatorCancellation(body),
    );
  }

  @Post("tenants/:tenantId/invoices/:invoiceId/payments")
  @RequiresPlatform("costs:manage")
  recordPayment(
    @Req() request: PlatformOperatorRequest,
    @Headers("idempotency-key") key: string | undefined,
    @Param("tenantId") tenantId: string,
    @Param("invoiceId") invoiceId: string,
    @Body() body: unknown,
  ) {
    return this.command(request, key, "RECORD_PAYMENT", tenantId, () => ({
      invoiceId: billingId(invoiceId),
      ...parseBillingPayment(body),
    }));
  }

  @Post("tenants/:tenantId/invoices/:invoiceId/void")
  @RequiresPlatform("costs:manage")
  voidInvoice(
    @Req() request: PlatformOperatorRequest,
    @Headers("idempotency-key") key: string | undefined,
    @Param("tenantId") tenantId: string,
    @Param("invoiceId") invoiceId: string,
    @Body() body: unknown,
  ) {
    return this.command(request, key, "VOID_INVOICE", tenantId, () => ({
      invoiceId: billingId(invoiceId),
      ...parseBillingVoid(body),
    }));
  }

  private cleared(documentId: string) {
    return this.run(() => this.billing.zatca<ClearedFile>("xml", [documentId]));
  }

  private invoice(
    request: PlatformOperatorRequest,
    tenantId: string,
    invoiceId: string,
  ) {
    const [tenant, invoice] = parsed(() => [
      billingId(tenantId),
      billingId(invoiceId),
    ]) as [string, string];
    return this.run(() =>
      this.billing.invoice(tenant, invoice, actor(request)),
    );
  }

  private command(
    request: PlatformOperatorRequest,
    key: string | undefined,
    action: BillingCommand["action"],
    tenantId: string | null,
    parse: () => Record<string, unknown>,
  ) {
    if (
      !key ||
      key.length > 255 ||
      key.trim() !== key ||
      /[\p{Cc}\p{Cf}]/u.test(key)
    )
      throw new BadRequestException("A valid idempotency key is required");
    const command = parsed(() => ({
      action,
      tenantId: tenantId === null ? null : billingId(tenantId),
      input: parse(),
      idempotencyKey: key,
    }));
    return this.run(() => this.billing.command(command, actor(request)));
  }

  private async run<T>(operation: () => Promise<T>) {
    if (!this.billing.isConfigured())
      throw new ServiceUnavailableException(
        "Platform operations are unavailable",
      );
    try {
      return await operation();
    } catch (error) {
      throw billingError(error);
    }
  }
}

export function billingInvoiceCsv(invoices: BillingInvoice[]) {
  const rows = [
    [
      "number",
      "state",
      "plan",
      "currency",
      "subtotal",
      "tax",
      "total",
      "paid",
      "period_start",
      "period_end",
      "issued_at",
      "due_at",
    ],
    ...invoices.map((invoice) => [
      invoice.number,
      invoice.state,
      invoice.planNameEn,
      invoice.currency,
      decimal(invoice.subtotalMinor),
      decimal(invoice.taxMinor),
      decimal(invoice.totalMinor),
      decimal(invoice.paidMinor),
      invoice.periodStart,
      invoice.periodEnd,
      invoice.issuedAt,
      invoice.dueAt,
    ]),
  ];
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

function documentKind(value = "invoice") {
  const kind = BILLING_DOCUMENTS.find((known) => known === value);
  if (!kind) throw new BadRequestException("The billing document is invalid");
  return kind;
}
function issued(invoice: BillingInvoice, kind: string | undefined) {
  const document = issuedDocument(invoice, documentKind(kind));
  if (!document)
    throw new NotFoundException("The billing record was not found");
  return document;
}
function sendFile(
  reply: FastifyReply,
  filename: string,
  type: string,
  content: string | Buffer,
) {
  // Invoice numbers hold only letters, digits and hyphens, so the name is safe in the header.
  reply
    .header("cache-control", "private, no-store")
    .header("content-type", type)
    .header("x-content-type-options", "nosniff")
    .header("content-disposition", `attachment; filename="${filename}"`)
    .send(content);
}
type ClearedFile = { xml: string | null };

async function sendPdf(
  reply: FastifyReply,
  invoice: BillingInvoice,
  kind: string | undefined,
  clearedFile: (documentId: string) => Promise<ClearedFile>,
) {
  const document = issued(invoice, kind);
  const zatca = invoice.zatca[document.kind];
  let cleared: { xml: string; qr: string } | null = null;
  // A tax invoice may only be handed over once ZATCA has cleared it.
  if (zatca) {
    const xml =
      zatca.state === "CLEARED" ? (await clearedFile(document.uuid)).xml : null;
    if (!xml || !zatca.qr)
      throw new ConflictException({
        code: "ZATCA_NOT_CLEARED",
        message: "ZATCA has not cleared this document yet",
      });
    cleared = { xml, qr: zatca.qr };
  }
  sendFile(
    reply,
    `${document.number}.pdf`,
    "application/pdf",
    await billingPdf(document, cleared),
  );
}

const actor = (request: PlatformOperatorRequest) => ({
  subject: request.platformOperator.subject,
  requestId: String(request.id),
});

async function one<T>(client: PoolClient, sql: string, values: unknown[] = []) {
  const value = (await client.query<{ result: T }>(sql, values)).rows[0]
    ?.result;
  if (!value)
    throw new ServiceUnavailableException("Billing is temporarily unavailable");
  return value;
}

function parsed<T>(parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new BadRequestException("The billing request is invalid");
  }
}

function billingError(error: unknown) {
  if (error instanceof HttpException) return error;
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  if (["40001", "23505"].includes(code))
    return new ConflictException("Billing changed; reload before continuing");
  if (
    [
      "22023",
      "22P02",
      "22003",
      "22007",
      "22008",
      "23502",
      "23503",
      "23514",
    ].includes(code)
  )
    return new BadRequestException("The billing request is invalid");
  if (code === "WX428")
    return new ConflictException(
      "Add the billing details before choosing a paid plan",
    );
  if (code === "P0002")
    return new NotFoundException("The billing record was not found");
  return new ServiceUnavailableException("Billing is temporarily unavailable");
}
