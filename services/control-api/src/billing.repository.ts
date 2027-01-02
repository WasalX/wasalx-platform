import { Injectable } from "@nestjs/common";
import type {
  BillingAccount,
  BillingCatalog,
  BillingInvoice,
  BillingInvoicePage,
} from "@wasalx/core/billing";
import { PlatformOperationsRepository } from "./platform-operations.repository.js";
import { operationHash } from "./platform-operations.service.js";

export type BillingCommand = {
  action:
    | "SAVE_PLAN"
    | "SAVE_SETTINGS"
    | "SET_SUBSCRIPTION"
    | "CANCEL_SUBSCRIPTION"
    | "RECORD_PAYMENT"
    | "VOID_INVOICE";
  tenantId: string | null;
  input: Record<string, unknown>;
  idempotencyKey: string;
};
const ZATCA_CALLS = {
  status: "operator_billing_zatca()",
  xml: "operator_billing_zatca_xml($1)",
  connect: "operator_connect_zatca($1::jsonb,$2,$3)",
  resend: "operator_resend_zatca($1,$2,$3)",
  claim: "claim_billing_zatca()",
  save: "save_billing_zatca($1,$2::jsonb)",
  finish: "finish_billing_zatca($1,$2,$3::jsonb)",
} as const;
type ZatcaCall = keyof typeof ZATCA_CALLS;
type Actor = { subject: string; requestId: string };

/** Operator billing through the execute-only platform role; the functions keep the audit. */
@Injectable()
export class BillingRepository {
  constructor(private readonly operations: PlatformOperationsRepository) {}

  isConfigured() {
    return this.operations.isConfigured();
  }
  async catalog() {
    return (await this.operations.jsonFunction(
      "SELECT app.operator_billing_catalog() AS result",
      [],
    )) as unknown as BillingCatalog;
  }
  async tenant(tenantId: string, actor: Actor) {
    return (await this.operations.jsonFunction(
      "SELECT app.operator_billing_tenant($1,$2,$3) AS result",
      [tenantId, actor.subject, actor.requestId],
    )) as unknown as BillingAccount & { tenantId: string; tenantName: string };
  }
  async invoices(
    filter: {
      tenantId: string | null;
      state: string | null;
      cursor: string | null;
      limit: number;
    },
    actor: Actor,
  ) {
    return (await this.operations.jsonFunction(
      "SELECT app.operator_billing_invoices($1,$2,$3,$4,$5,$6) AS result",
      [
        filter.tenantId,
        filter.state,
        filter.cursor,
        filter.limit,
        actor.subject,
        actor.requestId,
      ],
    )) as unknown as BillingInvoicePage;
  }
  async invoice(tenantId: string, invoiceId: string, actor: Actor) {
    return (await this.operations.jsonFunction(
      "SELECT app.operator_billing_invoice($1,$2,$3,$4) AS result",
      [tenantId, invoiceId, actor.subject, actor.requestId],
    )) as unknown as BillingInvoice;
  }
  planNow(
    tenantId: string,
    planVersionId: string,
    expectedRevision: number,
    trialDays: number,
    idempotencyKey: string,
    actor: Actor,
  ) {
    return this.operations.jsonFunction(
      "SELECT app.operator_billing_plan_now($1,$2,$3,$4,$5,$6,$7,$8) AS result",
      [
        tenantId,
        planVersionId,
        expectedRevision,
        trialDays,
        idempotencyKey,
        operationHash({ tenantId, planVersionId, expectedRevision, trialDays }),
        actor.subject,
        actor.requestId,
      ],
    );
  }
  async addons(tenantId: string) {
    return this.operations.jsonFunction(
      "SELECT app.operator_billing_addons($1) AS result",
      [tenantId],
    );
  }
  addonOverride(
    input: {
      tenantId: string;
      addonId: string;
      priceMinor: number | null;
      quota: number | null;
      term: string | null;
      billable: boolean | null;
      expectedRevision: number;
    },
    actor: Actor,
  ) {
    return this.operations.jsonFunction(
      "SELECT app.operator_billing_addon_override($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
      [
        input.tenantId,
        input.addonId,
        input.priceMinor,
        input.quota,
        input.term,
        input.expectedRevision,
        actor.subject,
        actor.requestId,
        input.billable,
      ],
    );
  }
  async revenue(cursor: string | null, limit: number, actor: Actor) {
    return (await this.operations.jsonFunction(
      "SELECT app.operator_billing_revenue($1,$2,$3,$4) AS result",
      [cursor, limit, actor.subject, actor.requestId],
    )) as unknown as {
      mrrMinor: number;
      arrMinor: number;
      arAging: { current: number; pastDue: number };
      delinquency: unknown[];
      nextCursor: string | null;
    };
  }
  adjustment(
    input: {
      tenantId: string;
      invoiceId?: string | null;
      metaCostStatementId?: string | null;
      kind: string;
      amountMinor: number;
      currency: string;
      reason: string;
      idempotencyKey: string;
    },
    actor: Actor,
  ) {
    return this.operations.jsonFunction(
      "SELECT app.operator_billing_adjustment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result",
      [
        input.tenantId,
        input.invoiceId ?? null,
        input.metaCostStatementId ?? null,
        input.kind,
        input.amountMinor,
        input.currency,
        input.reason,
        actor.subject,
        input.idempotencyKey,
        operationHash(input),
        actor.requestId,
      ],
    );
  }
  /** Every ZATCA function answers with one JSON value. */
  async zatca<T>(call: ZatcaCall, values: unknown[] = []) {
    return (await this.operations.jsonFunction(
      `SELECT app.${ZATCA_CALLS[call]} AS result`,
      values.map((value) =>
        value && typeof value === "object" ? JSON.stringify(value) : value,
      ),
    )) as unknown as T;
  }
  command(command: BillingCommand, actor: Actor) {
    return this.operations.jsonFunction(
      "SELECT app.operator_billing_command($1,$2,$3::jsonb,$4,$5,$6,$7) AS result",
      [
        command.action,
        command.tenantId,
        JSON.stringify(command.input),
        command.idempotencyKey,
        operationHash({
          action: command.action,
          tenantId: command.tenantId,
          input: command.input,
        }),
        actor.subject,
        actor.requestId,
      ],
    );
  }
}
