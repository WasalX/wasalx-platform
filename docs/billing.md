# Billing

Plans, prices, limits, tax, invoice numbering and payment instructions are data. An operator changes them in the console under Billing; nothing about them is written in code.

## How it works

- **Plans** are versions. Saving a plan adds a version for new choices. An organization keeps the version it is on until an operator or its owner sets the plan again.
- **Limits** use English and Arabic labels from `billing_limit_definitions`. Missing limits are unlimited. Operators can choose a mode for numbers, people, active groups, sent messages, received messages and media bytes.
  - `OBSERVE` records usage only.
  - `WARN` (including legacy `NOTIFY`) sends a warning at 80% and a reached alert at 100%. Each open threshold is deduplicated per workspace, dimension and period. Alerts resolve when usage falls below the threshold, the limit increases sufficiently or the period changes.
  - `BLOCK` is available only for numbers, people and active groups. It refuses new capacity above the limit with `WX402`. Accepting a valid pending invitation uses the seat it already reserved, even after a downgrade. Restoring a suspended member or renewing an expired invitation needs an available seat.
  - Message and media limits allow only `OBSERVE` and `WARN`. Crossing these limits leaves delivery, retry and media processing unchanged.
- **Accounting** locks each workspace and dimension during admission. Active resources and unexpired pending invitations count towards capacity. New outbox rows, received messages (excluding API and self messages), media reservations and independent meter events increment period usage in the same transaction. The hourly reconciler still records those source rows in the ledger and daily totals without charging quota again.
- **Features** can be part of a plan: included, not included, or left to the platform settings. `app.feature_enabled` applies them ([feature flags](feature-flags.md)).
- **Subscriptions** renew through `app.advance_billing_periods`, which the metering reconciler runs on its clock. An owner's change or cancellation takes effect at renewal. An immediate change between active plans with the same interval and currency records the prorated price difference for the next period.
- **Invoices** copy the seller, buyer, price and tax when they are issued and are not edited later. Voiding one issues a credit note for the full amount, numbered in the same sequence; the invoice stays.
- **Dunning** checks up to 50 subscriptions per tick by default, separately from renewals. Each checked subscription moves to the back of the queue. Locked subscriptions keep their place. An overdue invoice starts the grace period. If it remains overdue, the workspace becomes read-only and then suspended, or goes straight to suspension when the read-only period is zero. Clearing all overdue invoices restores access. Tenant settings override plan and system defaults. Trial and renewal reminders go out once per period.
- **Closed workspaces** (tenant state `DELETING`) keep their invoices, credit notes and payments, because they are tax records. The same job deletes the subscription, the billing details and the invoices' copy of the billing email. It deletes the records themselves when `record_retention_years` whole years have passed since the year of the last entry, unless the workspace has an active legal hold. An operator sets the time in Billing settings: 10 years by default, at least 6. The [VAT guideline](https://zatca.gov.sa/en/HelpCenter/guidelines/Documents/Guideline-for-Tax-Invoicing-and-Records-under-VAT-Provisions.pdf) asks for six, the [Law of Commercial Books](https://misa.gov.sa/app/uploads/2025/07/Law-of-Commercial-Books.pdf) for ten. An operator can still record a payment or void an invoice after closing. An open workspace's invoices are never deleted.
- **Who can do what:** `billing:read` shows the page, `billing:export` exports invoices, and `billing:write`, which only owners have, changes the plan and billing details after a recent sign-in.

An organization with no plan has no limits and gets no invoices, so existing workspaces keep working until a plan is set.

## Renewal pricing

At the start of each paid period (including the end of a trial), billing takes the plan price and the following pre-tax amounts. A free plan can have payable extras.

- **Add-ons.** A catalog row or a quote alone never authorizes billing. On `POST /platform/v1/billing/tenants/:tenantId/addons/:addonId`, send `billable: true` with the expected override revision to agree to one unit at the submitted price and term, falling back to the active catalog for omitted values. Quota is a limit, never a quantity. Send `billable: false` to stop billing. Omission only edits the quote, leaving any agreed terms in place. The tenant add-ons endpoint returns the agreed snapshot as `billingTerms` separately from the current quote.
- **Timing.** Use the latest agreement effective by the period start. An active catalog item must still match the agreed currency and the plan currency. Monthly and yearly terms apply only to plans of the same interval. There is no implicit conversion or partial-period charge. A one-time item applies once per workspace and item, including when credit covers it. A later edit or reactivation cannot charge it again.
- **Adjustments.** New unlinked debits and credits, including immediate plan proration, apply at the first period start on or after recording in the same workspace and currency. Entries linked to invoices or Meta statements are accounting records only, even if the link later expires. Pre-upgrade entries remain excluded because their settlement status is unknown. Reconcile them before recording any outstanding balance as a new adjustment.
- **Settlement.** Apply credits oldest first, carrying unused credit forward in the same currency. A zero balance consumes the covered charges without allocating a tax document number. Otherwise calculate tax once on the net subtotal, rounding half up to whole minor units. Both the invoice total and its SAR equivalent must stay below 2⁴⁵ major units for exact cent display. The invoice remains a single subscription line with the same tax treatment. The tenant audit records the applied totals without adjustment reasons. Voiding keeps the original amounts and does not reopen consumed items.
- **Blocked renewals.** A missing buyer on an owner-selected plan or a total outside the document range rolls back only that renewal. The tenant audit records `billing.renewal_blocked` with `BUYER_REQUIRED` or `DOCUMENT_RANGE`. The scheduler retries behind other due accounts without advancing the period or spending adjustments. Save the billing profile for a missing buyer. For a range failure, reconcile the excess and post a matching unlinked credit. Only these retries accept credits recorded after the period start. Later debits still wait.

## Invoices as documents

Every invoice and credit note downloads as one PDF in Arabic with English beside it (`services/control-api/src/billing-pdf.ts`). When the seller has a VAT number, it is a Saudi tax invoice: it has that title, a QR code with ZATCA's tags 1 to 5, and amounts in riyals when the invoice is in another currency. The rate is `sar_per_usd` in the billing settings; it must match the Saudi Central Bank's rate.

Charging tax needs the seller's name, VAT number, registration number and full national address. An owner needs complete billing details before choosing a paid plan or a free plan with payable extras, including deferred starts. Older free selections, including scheduled changes and trials, require a profile once payable even if self-service is now disabled. A new selection by either party replaces the previous choice, including when they select the same version. Operators can still set a plan without a profile. The console warns when it cannot produce an e-invoice file.

The console also downloads the ZATCA e-invoice file (UBL 2.1 XML, `billing-einvoice.ts`). Until ZATCA has cleared a document, that file is unsigned and only for checking the format.

### Connecting ZATCA (integration phase)

Off until an operator connects it in the console: Billing, Billing settings, ZATCA e-invoicing. **It has only been tested against a stand-in for ZATCA's service** (`tests/support/zatca-service.mjs`), which checks the signature, the hashes and the order, but not ZATCA's own rules. Connect the test service first, and issue an invoice and a credit note there, before connecting the real one.

1. Save the seller's name, VAT number, registration number and full address.
2. Get a one-time code from the [Fatoora portal](https://fatoora.zatca.gov.sa/), from its simulation part for the test service.
3. Enter the code, the branch and the industry. For a VAT group, the branch is the member's 10-digit tax number. The platform makes a key, sends three samples and receives its certificate. The key and the certificate's password stay in the secret store.

From then on (`zatca.service.ts`, migration `0251_billing_zatca.sql` and `0303_zatca_conformance_gate.sql`):

- The three synthetic samples are checked locally by the provider-neutral Phase 2 suite (`zatca-conformance.ts`) for UBL structure, all eight QR TLVs, PIH/ICV ordering, and the XAdES signature. The immutable fixture version and checks are recorded in the platform audit database. Production activation fails closed until that evidence exists.
- Certificate status is surfaced as valid, expiring, or expired. An expiring certificate raises one daily platform alert. Production submissions stop seven days before expiry, or immediately when the expiry is missing, so an operator must renew before live traffic resumes. Renewal itself remains available and starts a new chain after its conformance samples pass.

- Every invoice and credit note issued after connecting is signed and sent for clearance within about a minute, in one chain. Several API processes share the chain through a lease. The signed file is stored before it is sent, so a crash never signs it twice.
- With the real service, a document can't be downloaded until ZATCA clears it. The PDF then has ZATCA's QR code and is made as PDF/A-3 with the cleared file inside. The test service changes no download.
- If ZATCA can't be reached, the same file is sent again after one minute, then less often, up to every hour. Later documents wait, because the chain has one order. The console shows the last answer.
- If ZATCA refuses a document, the console lists it with ZATCA's reasons. An issued invoice never changes, so wrong details mean voiding it and issuing a new one. Its credit note is not sent, because the invoice never counted.
- While ZATCA has clearance switched off, the signed file is reported instead.
- Connecting again, for example before the certificate expires, makes a new key and starts a new chain. Turning it off deletes the key; cleared documents stay.

The control API must reach `gw-fatoora.zatca.gov.sa` on port 443. In Kubernetes, add its address to `apiAllowedEgressCidrs`. `ZATCA_API_URL` replaces the address in tests.

### Customers abroad

One rate applies at home. For a customer whose billing country differs from the seller's, `abroad_tax_treatment` in the billing settings decides, when the invoice is issued:

| Setting                 | Invoice                                     | E-invoice category                      |
| ----------------------- | ------------------------------------------- | --------------------------------------- |
| Same tax rate (default) | The normal rate                             | `S`                                     |
| Zero rate               | 0%, "Export of services"                    | `Z`, `VATEX-SA-33`, marked as an export |
| No tax                  | 0%, with the reason written in the settings | `O`, `VATEX-SA-OOS`                     |

A customer with no known country, or with a Saudi VAT number, pays the normal rate. Which one is right is a question for an accountant: [ZATCA's guideline](https://zatca.gov.sa/en/HelpCenter/guidelines/Documents/Guideline-On-Supplies-of-Services-to-Non-GCC-Residents-under-VAT-Provisions.pdf) treats electronic services and customers in other Gulf states differently. The setting covers all customers abroad alike.

## Connecting a payment service

`MANUAL` remains the only built-in billing setting. [PaymentGateway](../packages/core/src/billing-gateway.ts) defines the adapter contract. The synthetic adapter uses `payments.invalid` for tests. No external payment service is enabled by [migration 0306](../services/control-api/migrations/0306_billing_gateway.sql).

The [control API](../services/control-api/src/billing-gateway.controller.ts) has no gateway bindings by default. Enabling a provider requires a trusted `BILLING_GATEWAYS` binding for the tenant, a matching platform payment provider setting and an explicit tenant/provider grant for the dedicated database login in `wasalx_billing_gateway_client`. Keep credentials in the secret store. An adapter must use the supplied idempotency key and cancellation signal. Only the synthetic PostgreSQL fixture supplies bindings today.

- `POST /v1/billing/invoices/:invoiceId/checkout` requires `billing:write` and recent MFA. Send an empty body. The server quotes the current open balance, rechecks it after provider I/O and reuses the pending checkout for the invoice revision.
- `POST /webhooks/billing/:provider/:tenantId` requires `X-Billing-Signature` over the original JSON bytes. The adapter must return the signed tenant, provider and session identifiers independently of the URL. Only settled payments matching the pending checkout, invoice, balance and currency are admitted. A 202 acknowledges durable receipt. Repeating an identical delivery has no further effect.
- The [consumer](../services/control-api/src/billing-gateway.service.ts) runs after admission, on startup and every 30 seconds. It rechecks grants and balances and commits payment, subscription standing, checkout and inbox together. Transient failures retry after one and two minutes. Investigate terminal `FAILED` receipts by ID before reconciling with the provider. Revoked access pauses recovery. Legacy receipts without verified checkout bindings stay unscheduled.
- Payment methods and refunds remain separate database operations. Use `app.save_billing_payment_method`, `app.transition_billing_payment_method` and `app.refund_billing_payment` under the same login and transaction-local `app.tenant_id`. Pending and completed refunds together cannot exceed the payment.

For direct migration 0306 calls, pass a request UUID as the final argument to each write. Reuse it with identical inputs on retry. Checkout keys and provider event, payment and refund IDs also deduplicate retries with a new request UUID. Conflicting reuse fails. Each new write records matching tenant and platform audit entries in the same transaction. The entries identify the login, action, target and request without copying payment details, signatures or payloads.
