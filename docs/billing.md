# Billing

Plans, prices, limits, tax, invoice numbering and payment instructions are data. An operator changes them in the console under Billing; nothing about them is written in code.

## How it works

- **Plans** are versions. Saving a plan adds a version for new choices. An organization keeps the version it is on until an operator or its owner sets the plan again.
- **Limits** come from `billing_limit_definitions`. A plan without a value for a limit has no limit. A counted limit (numbers, people, active groups) can stop adding more; the triggers in `0226_billing.sql` enforce it, and the API answers 409 `PLAN_LIMIT_REACHED`. A limit for the billing period (messages, files) only shows that it was reached. Usage comes from the existing metering.
- **Features** can be part of a plan: included, not included, or left to the platform settings. `app.feature_enabled` applies them ([feature flags](feature-flags.md)).
- **Subscriptions** renew through `app.advance_billing_periods`, which the metering reconciler runs on its clock. An owner's change or cancellation takes effect at renewal. An operator can also start a plan now, which begins a full new period with no refund for the old one.
- **Invoices** copy the seller, buyer, price and tax when they are issued and are not edited later. Voiding one issues a credit note for the full amount, numbered in the same sequence; the invoice stays. An unpaid invoice past its due date marks the subscription as overdue. Nothing suspends a workspace automatically.
- **Closed workspaces** (tenant state `DELETING`) keep their invoices, credit notes and payments, because they are tax records. The same job deletes the subscription, the billing details and the invoices' copy of the billing email. It deletes the records themselves when `record_retention_years` whole years have passed since the year of the last entry, unless the workspace has an active legal hold. An operator sets the time in Billing settings: 10 years by default, at least 6. The [VAT guideline](https://zatca.gov.sa/en/HelpCenter/guidelines/Documents/Guideline-for-Tax-Invoicing-and-Records-under-VAT-Provisions.pdf) asks for six, the [Law of Commercial Books](https://misa.gov.sa/app/uploads/2025/07/Law-of-Commercial-Books.pdf) for ten. An operator can still record a payment or void an invoice after closing. An open workspace's invoices are never deleted.
- **Who can do what:** `billing:read` shows the page, `billing:export` exports invoices, and `billing:write`, which only owners have, changes the plan and billing details after a recent sign-in.

An organization with no plan has no limits and gets no invoices, so existing workspaces keep working until a plan is set.

## Invoices as documents

Every invoice and credit note downloads as one PDF in Arabic with English beside it (`services/control-api/src/billing-pdf.ts`). When the seller has a VAT number, it is a Saudi tax invoice: it has that title, a QR code with ZATCA's tags 1 to 5, and amounts in riyals when the invoice is in another currency. The rate is `sar_per_usd` in the billing settings; it must match the Saudi Central Bank's rate.

Charging tax needs the seller's name, VAT number, registration number and full national address. An owner needs complete billing details before choosing a paid plan. An operator can still set a plan without them; the console then says that no e-invoice file can be made for that invoice.

The console also downloads the ZATCA e-invoice file (UBL 2.1 XML, `billing-einvoice.ts`). It is unsigned and each file is built as the first in ZATCA's chain. It is for checking the format, not for reporting. It has not been run through ZATCA's own validator.

### Connecting ZATCA (integration phase)

Not built, because it needs a registration. After a one-time code from the Fatoora portal:

1. Create the signing key and certificate request, exchange the code for ZATCA's certificates, and keep them in the secret store.
2. Give each document its counter and the hash of the one before it, in issue order, and store them with the file that was sent.
3. Send each file for clearance before the invoice is shared, store ZATCA's answer, and show the QR code it returns in place of tags 1 to 5. The final document is PDF/A-3 with the cleared XML inside, or the XML itself.

### Customers abroad

One rate applies at home. For a customer whose billing country differs from the seller's, `abroad_tax_treatment` in the billing settings decides, when the invoice is issued:

| Setting                 | Invoice                                     | E-invoice category                      |
| ----------------------- | ------------------------------------------- | --------------------------------------- |
| Same tax rate (default) | The normal rate                             | `S`                                     |
| Zero rate               | 0%, "Export of services"                    | `Z`, `VATEX-SA-33`, marked as an export |
| No tax                  | 0%, with the reason written in the settings | `O`, `VATEX-SA-OOS`                     |

A customer with no known country, or with a Saudi VAT number, pays the normal rate. Which one is right is a question for an accountant: [ZATCA's guideline](https://zatca.gov.sa/en/HelpCenter/guidelines/Documents/Guideline-On-Supplies-of-Services-to-Non-GCC-Residents-under-VAT-Provisions.pdf) treats electronic services and customers in other Gulf states differently. The setting covers all customers abroad alike.

## Connecting a payment service

`billing_settings.payment_provider` names the service; `MANUAL` means an operator records each payment. To add one:

1. Add its key to `BILLING_PAYMENT_PROVIDERS` in `packages/core/src/billing.ts` and name it in the console messages (`operatorBilling.settings.provider.<KEY>`). The console then offers it.
2. Write an adapter that starts the payment and verifies the service's signed notification. Keep its credentials in the secret store.
3. For each confirmed payment call `app.settle_billing_payment` with the service's own payment ID. A repeated notification for the same ID is not counted twice.

Plans, invoices and pages stay as they are.
