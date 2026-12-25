import type { MessageDictionary } from "../../translate.ts";

/** Billing in the operators' console. */
export const englishOperatorBillingMessages = {
  "operatorBilling.title": "Billing",
  "operatorBilling.sections": "Billing sections",
  "operatorBilling.section.organization": "Organizations",
  "operatorBilling.section.plans": "Plans",
  "operatorBilling.section.settings": "Billing settings",
  "operatorBilling.errors.load": "Billing could not be loaded.",
  "operatorBilling.errors.save":
    "The change was not saved. Check the values and try again.",
  "operatorBilling.errors.conflict":
    "This was changed meanwhile. The latest values are loaded; try again.",
  "operatorBilling.pickOrganization":
    "Choose a workspace to see its plan and invoices.",
  "operatorBilling.allInvoices": "All invoices",
  "operatorBilling.filter": "Invoice status",
  "operatorBilling.filter.all": "All",
  "operatorBilling.more": "Show more",
  "operatorBilling.assign": "Set plan",
  "operatorBilling.assign.plan": "Plan",
  "operatorBilling.assign.when": "Starts",
  "operatorBilling.assign.now": "Now",
  "operatorBilling.assign.renewal": "At renewal",
  "operatorBilling.assign.trial": "Trial days",
  "operatorBilling.assign.note":
    "Starting now begins a new full period. Unused time on the old plan is not refunded.",
  "operatorBilling.cancel": "End plan",
  "operatorBilling.cancel.note":
    "Issued invoices stay open. Void them separately if they should not be paid.",
  "operatorBilling.pay": "Record payment",
  "operatorBilling.pay.amount": "Amount ({currency})",
  "operatorBilling.pay.method": "Method",
  "operatorBilling.pay.date": "Received on",
  "operatorBilling.pay.reference": "Reference",
  "operatorBilling.void": "Void invoice",
  "operatorBilling.void.confirm":
    "This cancels {number} with a credit note for the full amount. It cannot be undone.",
  "operatorBilling.void.reason": "Reason, shown on the credit note",
  "operatorBilling.eInvoice": "Download e-invoice file (XML)",
  "operatorBilling.eInvoice.incomplete":
    "No e-invoice file can be made: this invoice was issued without the full tax details of the seller or the organization.",
  "operatorBilling.plan.new": "New plan",
  "operatorBilling.plan.edit": "Edit {plan}",
  "operatorBilling.plan.none": "No plans yet. Add the first one.",
  "operatorBilling.plan.organizations": "{count} on this plan",
  "operatorBilling.plan.private": "Set by operators only",
  "operatorBilling.plan.retired": "Retired",
  "operatorBilling.plan.key": "Key",
  "operatorBilling.plan.keyHelp":
    "Lowercase letters, numbers and hyphens. It cannot be changed later.",
  "operatorBilling.plan.position": "Order",
  "operatorBilling.plan.nameEn": "English name",
  "operatorBilling.plan.nameAr": "Arabic name",
  "operatorBilling.plan.descriptionEn": "English description",
  "operatorBilling.plan.descriptionAr": "Arabic description",
  "operatorBilling.plan.price": "Price before tax",
  "operatorBilling.plan.currency": "Currency",
  "operatorBilling.plan.interval": "Billed",
  "operatorBilling.plan.MONTH": "Monthly",
  "operatorBilling.plan.YEAR": "Yearly",
  "operatorBilling.plan.selfService": "Owners can choose this plan",
  "operatorBilling.plan.active": "Offered",
  "operatorBilling.plan.limits": "Limits",
  "operatorBilling.plan.limitsHelp": "Leave a limit empty for no limit.",
  "operatorBilling.plan.gigabytes": "{name} (GB)",
  "operatorBilling.plan.enforcement": "When {name} is reached",
  "operatorBilling.plan.NOTIFY": "Show it only",
  "operatorBilling.plan.BLOCK": "Stop adding more",
  "operatorBilling.plan.features": "Features",
  "operatorBilling.plan.featuresHelp":
    "A plan can turn a feature on or off for its organizations. A workspace's own setting under Settings still wins.",
  "operatorBilling.plan.feature.DEFAULT": "Same as platform settings",
  "operatorBilling.plan.feature.INCLUDED": "Included",
  "operatorBilling.plan.feature.EXCLUDED": "Not included",
  "operatorBilling.plan.note":
    "Organizations already on this plan keep their price and limits until you set the plan for them again.",
  "operatorBilling.settings.seller": "Seller name",
  "operatorBilling.settings.instructionsEn": "How to pay, English",
  "operatorBilling.settings.instructionsAr": "How to pay, Arabic",
  "operatorBilling.settings.tax": "Tax rate (%)",
  "operatorBilling.settings.abroad": "Customers abroad",
  "operatorBilling.settings.abroad.STANDARD": "Same tax rate",
  "operatorBilling.settings.abroad.ZERO_RATED":
    "Zero rate (export of services)",
  "operatorBilling.settings.abroad.OUT_OF_SCOPE": "No tax (outside its scope)",
  "operatorBilling.settings.abroadHelp":
    "Applies to customers whose billing address is outside your country. Charging the same rate is the safe choice until your accountant confirms another.",
  "operatorBilling.settings.reasonEn": "Why no tax applies, English",
  "operatorBilling.settings.reasonAr": "Why no tax applies, Arabic",
  "operatorBilling.settings.sarPerUsd": "Riyals per US dollar",
  "operatorBilling.settings.dueDays": "Days to pay",
  "operatorBilling.settings.recordYears":
    "Years to keep a closed workspace's invoices",
  "operatorBilling.settings.recordYearsHelp":
    "A closed workspace's invoices, credit notes and payments stay for this many years after the year they were made. After that they are deleted for good. Saudi rules ask for at least {minimum} years for VAT records and 10 for commercial records.",
  "operatorBilling.settings.prefix": "Invoice number prefix",
  "operatorBilling.settings.provider": "Payments",
  "operatorBilling.settings.provider.MANUAL": "Recorded by hand",
  "operatorBilling.settings.note":
    "New invoices use these settings. To charge tax, enter the seller's tax number, registration and full address.",
} as const satisfies MessageDictionary;
