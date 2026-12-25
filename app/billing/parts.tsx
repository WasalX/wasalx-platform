"use client";
import type {
  BillingAccount,
  BillingInvoice,
} from "../../packages/core/src/billing.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import {
  calendarDay,
  day,
  invoiceTone,
  limitLabel,
  limitValue,
  money,
  planName,
  planPrice,
  taxRate,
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

export function UsageMeters({ usage }: { usage: BillingAccount["usage"] }) {
  const { locale, t } = useI18n();
  return (
    <ul className={styles.meters}>
      {usage.map(({ key, limit, used }) => {
        const label = limitLabel(key, t);
        const reached = limit !== null && used >= limit;
        const amount =
          limit === null
            ? limitValue(key, used, locale)
            : t("billing.usage.of", {
                used: limitValue(key, used, locale),
                limit: limitValue(key, limit, locale),
              });
        return (
          <li data-reached={reached || undefined} key={key}>
            <span className={styles.meterLabel}>
              <span>{label}</span>
              <b>{amount}</b>
            </span>
            {limit === null ? null : (
              <span
                aria-label={label}
                aria-valuemax={limit}
                aria-valuemin={0}
                aria-valuenow={Math.min(used, limit)}
                aria-valuetext={amount}
                className={styles.bar}
                role="meter"
              >
                <i
                  style={{
                    inlineSize: `${limit === 0 ? 100 : Math.min(100, (used / limit) * 100)}%`,
                  }}
                />
              </span>
            )}
            {reached ? <small>{t("billing.usage.reached")}</small> : null}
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
  const { t } = useI18n();
  return (
    <section>
      <h3>{label}</h3>
      <address>
        <b>
          <bdi>{party.name || t("billing.invoice.notSet")}</bdi>
        </b>
        {party.address ? (
          <span>
            <bdi>{party.address}</bdi>
          </span>
        ) : null}
        {party.taxNumber ? (
          <span>
            {t("billing.details.taxNumber")} <bdi>{party.taxNumber}</bdi>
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
  limits,
}: {
  limits: { key: string; value: number }[];
}) {
  const { locale, t } = useI18n();
  return limits.length ? (
    <ul className={styles.limits}>
      {limits.map((limit) => (
        <li key={limit.key}>
          {t("billing.plan.limit", {
            name: limitLabel(limit.key, t),
            value: limitValue(limit.key, limit.value, locale),
          })}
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
