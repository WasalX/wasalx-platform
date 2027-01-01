import type {
  BillingAccount,
  BillingEffectiveEnforcement,
  BillingInterval,
  BillingInvoice,
  BillingLimit,
  BillingPlan,
  BillingThresholdState,
} from "../../packages/core/src/billing.ts";
import {
  formatBytes,
  formatCurrency,
  formatDateTime,
  formatNumber,
} from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales.ts";
import type { Hue } from "../design-system/kit";
import type { TenantTranslator } from "../tenant-ui";

export const money = (minor: number, currency: string, locale: Locale) =>
  formatCurrency(minor / 100, currency, locale);

export const day = (value: string, locale: Locale) =>
  formatDateTime(value, locale, { dateStyle: "medium" });

/** Payment dates are plain calendar days, so no time zone may move them. */
export const calendarDay = (value: string, locale: Locale) =>
  formatDateTime(`${value}T00:00:00.000Z`, locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  });

export const planName = (
  plan: { nameEn: string; nameAr: string },
  locale: Locale,
) => (locale === "ar" ? plan.nameAr : plan.nameEn);

export const planDescription = (plan: BillingPlan, locale: Locale) =>
  locale === "ar" ? plan.descriptionAr : plan.descriptionEn;

export function planPrice(
  plan: { priceMinor: number; currency: string; interval: BillingInterval },
  locale: Locale,
  t: TenantTranslator,
) {
  return plan.priceMinor === 0
    ? t("billing.price.free")
    : t(
        plan.interval === "YEAR" ? "billing.price.year" : "billing.price.month",
        { price: money(plan.priceMinor, plan.currency, locale) },
      );
}

const LIMIT_LABELS: Record<string, string> = {
  NUMBERS: "billing.limit.numbers",
  TEAM_MEMBERS: "billing.limit.people",
  ACTIVE_GROUPS: "billing.limit.groups",
  OUTBOUND_MESSAGES: "billing.limit.sent",
  INBOUND_MESSAGES: "billing.limit.received",
  MEDIA_BYTES: "billing.limit.media",
};
export function limitLabel(
  limit: string | Omit<BillingLimit, "value" | "enforcement">,
  t: TenantTranslator,
  locale?: Locale,
) {
  const { key, labelEn, labelAr } =
    typeof limit === "string" ? { key: limit } : limit;
  const label = locale === "ar" ? labelAr : labelEn;
  return label?.trim() || (LIMIT_LABELS[key] ? t(LIMIT_LABELS[key]) : key);
}

/** Older overviews lack the server's threshold and whole percentage. */
export function usageProgress(item: BillingAccount["usage"][number]): {
  state: BillingThresholdState;
  percent: number | null;
} {
  const { used, limit, enforcement } = item;
  if (limit === null) return { state: "OK", percent: null };
  const percent =
    limit === 0 ? null : item.percentUsed ?? Math.floor((used * 100) / limit);
  const state =
    item.thresholdState ??
    (used >= limit
      ? enforcement === "BLOCK"
        ? "BLOCKED"
        : "REACHED"
      : used * 100 >= limit * 80
        ? "WARNING"
        : "OK");
  return { state, percent };
}

export const enforcementHue = (mode: BillingEffectiveEnforcement): Hue =>
  mode === "BLOCK" ? "coral" : mode === "WARN" ? "amber" : "gray";

export const limitValue = (key: string, value: number, locale: Locale) =>
  key.endsWith("_BYTES")
    ? formatBytes(value, locale)
    : formatNumber(value, locale);

export const taxRate = (basisPoints: number, locale: Locale) =>
  formatNumber(basisPoints / 10_000, locale, {
    style: "percent",
    maximumFractionDigits: 2,
  });

export const invoiceTone = (
  state: BillingInvoice["state"],
): { filled: boolean; hue: Hue } =>
  state === "PAID"
    ? { filled: true, hue: "teal" }
    : state === "OVERDUE"
      ? { filled: true, hue: "coral" }
      : state === "OPEN"
        ? { filled: true, hue: "amber" }
        : { filled: false, hue: "gray" };
