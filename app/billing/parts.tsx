"use client";
import { useMemo, useState } from "react";
import {
  BILLING_COUNTRIES,
  billingAddressLines,
  billingCountryName,
  normalizeBillingEnforcement,
  type BillingAccount,
  type BillingDocument,
  type BillingInvoice,
  type BillingLimit,
  type BillingParty,
} from "../../packages/core/src/billing.ts";
import { formatNumber, isolate } from "../../lib/i18n/format.ts";
import { Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import {
  calendarDay,
  day,
  enforcementHue,
  invoiceTone,
  limitLabel,
  limitValue,
  money,
  planName,
  planPrice,
  taxRate,
  usageProgress,
} from "./presentation";
import styles from "./Billing.module.css";

export function InvoiceState({ state }: { state: BillingInvoice["state"] }) {
  const { t } = useI18n();
  return (
    <Tag {...invoiceTone(state)}>{t(`billing.invoiceState.${state}`)}</Tag>
  );
}

/** The plan an organization is on, what it costs and what happens next. */
export function PlanSummary({
  subscription,
}: {
  subscription: NonNullable<BillingAccount["subscription"]>;
}) {
  const { locale, t } = useI18n();
  const end = day(subscription.periodEnd, locale);
  const { state } = subscription;
  const next =
    state === "CANCELLED"
      ? t("billing.plan.ended", { date: end })
      : subscription.cancelAtPeriodEnd
        ? t("billing.plan.ends", { date: end })
        : subscription.nextPlan
          ? t("billing.plan.changes", {
              plan: planName(subscription.nextPlan, locale),
              date: end,
            })
          : state === "TRIALING"
            ? t("billing.plan.trialEnds", { date: end })
            : t("billing.plan.renews", { date: end });
  return (
    <div className={styles.plan}>
      <p className={styles.planName}>
        <bdi>{planName(subscription.plan, locale)}</bdi>
        <Tag
          filled
          hue={
            state === "PAST_DUE"
              ? "coral"
              : state === "CANCELLED"
                ? "gray"
                : state === "TRIALING"
                  ? "violet"
                  : "teal"
          }
        >
          {t(`billing.state.${state}`)}
        </Tag>
      </p>
      <p className={styles.price}>{planPrice(subscription.plan, locale, t)}</p>
      <p className={styles.muted}>{next}</p>
    </div>
  );
}

const THRESHOLD_KEY = {
  WARNING: "billing.usage.warning",
  REACHED: "billing.usage.reached",
  BLOCKED: "billing.usage.blocked",
} as const;

export function UsageMeters({ usage }: { usage: BillingAccount["usage"] }) {
  const { locale, t } = useI18n();
  return (
    <ul className={styles.meters}>
      {usage.map((item) => {
        const { key, limit, used, enforcement } = item;
        const label = limitLabel(item, t, locale);
        const effective =
          limit !== null && enforcement
            ? normalizeBillingEnforcement(enforcement)
            : null;
        const { state, percent } = usageProgress(item);
        const mode = effective && t(`billing.usage.${effective}`);
        const status = state === "OK" ? null : t(THRESHOLD_KEY[state]);
        const value = isolate(limitValue(key, used, locale));
        const amount =
          limit === null
            ? `${value} · ${t("billing.plan.unlimited")}`
            : t("billing.usage.of", {
                used: value,
                limit: isolate(limitValue(key, limit, locale)),
              });
        const formattedPercent =
          percent === null
            ? null
            : formatNumber(percent / 100, locale, {
                style: "percent",
                maximumFractionDigits: 0,
              });
        const usageSummary = formattedPercent
          ? `${amount} (${isolate(formattedPercent)})`
          : amount;
        return (
          <li data-threshold={state} key={key}>
            <span className={styles.meterLabel}>
              <span className={styles.meterHead}>
                <bdi>{label}</bdi>
                {effective ? (
                  <span title={t(`billing.usage.tip.${effective}`)}>
                    <Tag hue={enforcementHue(effective)}>{mode}</Tag>
                  </span>
                ) : null}
                {status ? (
                  <Tag filled hue={state === "WARNING" ? "amber" : "coral"}>
                    {status}
                  </Tag>
                ) : null}
              </span>
              <b>{usageSummary}</b>
            </span>
            {limit === null || limit === 0 ? null : (
              <span
                aria-label={label}
                aria-valuemax={limit}
                aria-valuemin={0}
                aria-valuenow={Math.min(used, limit)}
                aria-valuetext={[usageSummary, mode, status]
                  .filter(Boolean)
                  .join(" · ")}
                className={styles.bar}
                role="meter"
              >
                <i
                  style={{
                    inlineSize: `${Math.min(100, (used / limit) * 100)}%`,
                  }}
                />
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Party({
  label,
  party,
}: {
  label: string;
  party: BillingInvoice["seller"];
}) {
  const { locale, t } = useI18n();
  return (
    <section>
      <h3>{label}</h3>
      <address>
        <b>
          <bdi>{party.name || t("billing.invoice.notSet")}</bdi>
        </b>
        {billingAddressLines(party.address, locale).map((line) => (
          <span key={line}>
            <bdi>{line}</bdi>
          </span>
        ))}
        {party.taxNumber ? (
          <span>
            {t("billing.details.taxNumber")} <bdi>{party.taxNumber}</bdi>
          </span>
        ) : null}
        {party.registrationNumber ? (
          <span>
            {t("billing.details.registrationNumber")}{" "}
            <bdi>{party.registrationNumber}</bdi>
          </span>
        ) : null}
        {party.email ? (
          <span>
            <bdi>{party.email}</bdi>
          </span>
        ) : null}
      </address>
    </section>
  );
}

type PartyDetails = Pick<
  BillingParty,
  "taxNumber" | "registrationNumber" | "address"
>;
export const partyDetails = (form: FormData): PartyDetails => {
  const value = (name: string) => String(form.get(name) ?? "").trim();
  return {
    taxNumber: value("taxNumber"),
    registrationNumber: value("registrationNumber"),
    address: {
      street: value("street"),
      buildingNumber: value("buildingNumber"),
      district: value("district"),
      city: value("city"),
      postalCode: value("postalCode"),
      country: value("country"),
    },
  };
};

/**
 * Tax number, registration and address of whoever an invoice is from or to. In Saudi Arabia a tax
 * invoice needs the full national address, so its parts become required there.
 */
export function PartyFields({
  details,
  party,
}: {
  details: PartyDetails | null;
  party: "seller" | "buyer";
}) {
  const { locale, t } = useI18n();
  const [country, setCountry] = useState(details?.address.country || "SA");
  const [taxNumber, setTaxNumber] = useState(details?.taxNumber ?? "");
  const countries = useMemo(
    () =>
      BILLING_COUNTRIES.map((code) => ({
        code,
        name: billingCountryName(code, locale),
      })).sort((a, b) => a.name.localeCompare(b.name, locale)),
    [locale],
  );
  const needed = party === "buyer" || taxNumber !== "";
  const saudi = needed && country === "SA";
  const field = (
    name: keyof BillingParty["address"],
    maxLength: number,
    required: boolean,
    format?: { pattern: string; title: string },
  ) => (
    <label key={name}>
      {t(`billing.details.${name}`)}
      <input
        defaultValue={details?.address[name]}
        dir={format ? "ltr" : "auto"}
        maxLength={maxLength}
        name={name}
        required={required}
        {...(saudi ? format : undefined)}
      />
    </label>
  );
  return (
    <>
      <label>
        {t("billing.details.taxNumber")}
        <input
          defaultValue={details?.taxNumber}
          dir="ltr"
          maxLength={50}
          name="taxNumber"
          onChange={(event) => setTaxNumber(event.target.value.trim())}
          {...(country === "SA"
            ? { pattern: "3[0-9]{13}3", title: t("billing.details.taxFormat") }
            : undefined)}
        />
      </label>
      <label>
        {t("billing.details.registrationNumber")}
        <input
          defaultValue={details?.registrationNumber}
          dir="ltr"
          maxLength={30}
          name="registrationNumber"
          pattern="[A-Za-z0-9]+"
          required={party === "seller" ? needed : saudi && taxNumber === ""}
        />
      </label>
      <label>
        {t("billing.details.country")}
        <select
          name="country"
          onChange={(event) => setCountry(event.target.value)}
          value={country}
        >
          {countries.map(({ code, name }) => (
            <option key={code} value={code}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {field("street", 200, needed)}
      {field("buildingNumber", 20, saudi, {
        pattern: "[0-9]{4}",
        title: t("billing.details.fourDigits"),
      })}
      {field("district", 100, saudi)}
      {field("city", 100, needed)}
      {field("postalCode", 20, saudi, {
        pattern: "[0-9]{5}",
        title: t("billing.details.fiveDigits"),
      })}
    </>
  );
}

/** Links to an issued invoice and, once it is voided, to the credit note that cancelled it. */
export function DocumentLinks({
  className,
  href,
  invoice,
}: {
  className: string;
  href: (document: BillingDocument) => string;
  invoice: BillingInvoice;
}) {
  const { t } = useI18n();
  // ZATCA has to clear a tax invoice before anyone gets it.
  const ready = (document: BillingDocument) =>
    (invoice.zatca[document]?.state ?? "CLEARED") === "CLEARED";
  return (
    <>
      {ready("invoice") ? (
        <a
          className={className}
          download={`${invoice.number}.pdf`}
          href={href("invoice")}
        >
          {t("billing.invoice.pdf")}
        </a>
      ) : (
        <p className={styles.muted}>{t("billing.invoice.registering")}</p>
      )}
      {!invoice.creditNote ? null : ready("credit-note") ? (
        <a
          className={className}
          download={`${invoice.creditNote.number}.pdf`}
          href={href("credit-note")}
        >
          {t("billing.creditNote.pdf")}
        </a>
      ) : (
        <p className={styles.muted}>{t("billing.creditNote.registering")}</p>
      )}
    </>
  );
}

/** One invoice as it was issued: later changes to names or prices do not touch it. */
export function InvoiceBody({ invoice }: { invoice: BillingInvoice }) {
  const { locale, t } = useI18n();
  const amount = (minor: number) => money(minor, invoice.currency, locale);
  return (
    <div className={styles.invoice}>
      <div className={styles.invoiceState}>
        <InvoiceState state={invoice.state} />
        <span className={styles.muted}>
          {t("billing.invoice.dates", {
            issued: day(invoice.issuedAt, locale),
            due: day(invoice.dueAt, locale),
          })}
        </span>
      </div>
      {invoice.creditNote ? (
        <p className={styles.muted}>
          {t("billing.creditNote.cancelled", {
            number: `\u2068${invoice.creditNote.number}\u2069`,
            date: day(invoice.creditNote.issuedAt, locale),
            reason: `\u2068${invoice.creditNote.reason}\u2069`,
          })}
        </p>
      ) : null}
      <div className={styles.parties}>
        <Party label={t("billing.invoice.from")} party={invoice.seller} />
        <Party label={t("billing.invoice.to")} party={invoice.buyer} />
      </div>
      <dl className={styles.lines}>
        <div>
          <dt>
            <bdi>
              {planName(
                { nameEn: invoice.planNameEn, nameAr: invoice.planNameAr },
                locale,
              )}
            </bdi>
            <small>
              {t("billing.invoice.period", {
                from: day(invoice.periodStart, locale),
                to: day(invoice.periodEnd, locale),
              })}
            </small>
          </dt>
          <dd>{amount(invoice.subtotalMinor)}</dd>
        </div>
        <div>
          <dt>
            {t("billing.invoice.tax", {
              rate: taxRate(invoice.taxBasisPoints, locale),
            })}
            {invoice.taxReason ? (
              <small>{invoice.taxReason[locale]}</small>
            ) : null}
          </dt>
          <dd>{amount(invoice.taxMinor)}</dd>
        </div>
        <div className={styles.total}>
          <dt>{t("billing.invoice.total")}</dt>
          <dd>{amount(invoice.totalMinor)}</dd>
        </div>
        {invoice.payments.map((payment) => (
          <div key={payment.id}>
            <dt>
              {t("billing.invoice.paidBy", {
                method: t(`billing.method.${payment.method}`),
                date: calendarDay(payment.receivedOn, locale),
              })}
              {payment.reference ? (
                <small>
                  <bdi>{payment.reference}</bdi>
                </small>
              ) : null}
            </dt>
            <dd>{amount(payment.amountMinor)}</dd>
          </div>
        ))}
        {invoice.state === "OPEN" || invoice.state === "OVERDUE" ? (
          <div className={styles.total}>
            <dt>{t("billing.invoice.due")}</dt>
            <dd>{amount(invoice.totalMinor - invoice.paidMinor)}</dd>
          </div>
        ) : null}
      </dl>
    </div>
  );
}

export function PlanLimits({
  features,
  limits,
}: {
  features: { key: string; included: boolean }[];
  limits: Omit<BillingLimit, "enforcement">[];
}) {
  const { locale, t } = useI18n();
  return limits.length || features.length ? (
    <ul className={styles.limits}>
      {limits.map((limit) => (
        <li key={limit.key}>
          {t("billing.plan.limit", {
            name: isolate(limitLabel(limit, t, locale)),
            value: isolate(limitValue(limit.key, limit.value, locale)),
          })}
        </li>
      ))}
      {features.map(({ included, key }) => (
        <li key={key}>
          {t(
            included
              ? "billing.plan.featureIncluded"
              : "billing.plan.featureExcluded",
            { name: t(`billing.feature.${key}`) },
          )}
        </li>
      ))}
    </ul>
  ) : (
    <p className={styles.muted}>{t("billing.plan.unlimited")}</p>
  );
}

export function TrialNote({ days }: { days: number }) {
  const { locale, t } = useI18n();
  return days > 0 ? (
    <p className={styles.muted}>
      {t("billing.plan.trial", {
        days: formatNumber(days, locale, {
          style: "unit",
          unit: "day",
          unitDisplay: "long",
        }),
      })}
    </p>
  ) : null;
}
