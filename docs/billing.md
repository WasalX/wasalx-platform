# Billing

Plans, prices, limits, tax, invoice numbering and payment instructions are data. An operator changes them in the console under Billing; nothing about them is written in code.

## How it works

- **Plans** are versions. Saving a plan adds a version for new choices. An organization keeps the version it is on until an operator or its owner sets the plan again.
- **Limits** come from `billing_limit_definitions`. A plan without a value for a limit has no limit. A counted limit (numbers, people, active groups) can stop adding more; the triggers in `0223_billing.sql` enforce it, and the API answers 409 `PLAN_LIMIT_REACHED`. A limit for the billing period (messages, files) only shows that it was reached. Usage comes from the existing metering.
- **Subscriptions** renew through `app.advance_billing_periods`, which the metering reconciler runs on its clock. An owner's change or cancellation takes effect at renewal. An operator can also start a plan now, which begins a full new period with no refund for the old one.
- **Invoices** copy the seller, buyer, price and tax when they are issued and are not edited later. An unpaid invoice past its due date marks the subscription as overdue. Nothing suspends a workspace automatically.
- **Who can do what:** `billing:read` shows the page, `billing:export` exports invoices, and `billing:write`, which only owners have, changes the plan and billing details after a recent sign-in.

An organization with no plan has no limits and gets no invoices, so existing workspaces keep working until a plan is set.

## Connecting a payment service

`billing_settings.payment_provider` names the service; `MANUAL` means an operator records each payment. To add one:

1. Add its key to `BILLING_PAYMENT_PROVIDERS` in `packages/core/src/billing.ts` and name it in the console messages (`operatorBilling.settings.provider.<KEY>`). The console then offers it.
2. Write an adapter that starts the payment and verifies the service's signed notification. Keep its credentials in the secret store.
3. For each confirmed payment call `app.settle_billing_payment` with the service's own payment ID. A repeated notification for the same ID is not counted twice.

Plans, invoices and pages stay as they are.
