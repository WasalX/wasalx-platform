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
