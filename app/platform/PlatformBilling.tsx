"use client";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  BILLING_CURRENCIES,
  BILLING_INTERVALS,
  BILLING_INVOICE_STATES,
  BILLING_PAYMENT_METHODS,
  BILLING_PAYMENT_PROVIDERS,
  BILLING_RECORD_YEARS,
  BILLING_TAX_TREATMENTS,
  billingEInvoiceProblems,
  billingEnforcements,
  normalizeBillingEnforcement,
  type BillingAccount,
  type BillingCatalog,
  type BillingCatalogPlan,
  type BillingInvoice,
  type BillingInvoicePage,
  type BillingRevenuePage,
  type BillingSettings,
} from "../../packages/core/src/billing.ts";
import { PRODUCT_FEATURES } from "../../packages/core/src/product-features.ts";
import { isAbortError } from "../../lib/bot-conversations";
import { formatNumber } from "../../lib/i18n/format.ts";
import { platformRequest } from "../../lib/platform-client";
import {
  DocumentLinks,
  InvoiceBody,
  InvoiceState,
  partyDetails,
  PartyFields,
  PlanLimits,
  PlanSummary,
  TrialNote,
  UsageMeters,
} from "../billing/parts";
import {
  limitLabel,
  money,
  planDescription,
  planName,
  planPrice,
} from "../billing/presentation";
import billingStyles from "../billing/Billing.module.css";
import { EmptyNote, Segmented, Tag } from "../design-system/kit";
import { busyButton, guardBusyButton } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import { NativeDateField } from "../tenant-ui";
import {
  failureStatus,
  FormDialog,
  Panel,
  useSave,
  type Save,
} from "./PlatformBillingParts";
import styles from "./PlatformConsole.module.css";

const PlatformZatca = lazy(async () => ({
  default: (await import("./PlatformZatca")).PlatformZatca,
}));

type Operator = { csrfToken: string };
type Account = BillingAccount & { tenantId: string; tenantName: string };
type Dialog =
  | { kind: "plan"; plan: BillingCatalogPlan | null }
  | { kind: "assign"; account: Account }
  | { kind: "end"; account: Account }
  | { kind: "invoice"; invoice: BillingInvoice }
  | null;
const SECTIONS = ["organization", "plans", "settings", "revenue"] as const;
const FEATURES = PRODUCT_FEATURES.keys();
const GIGABYTE = 1_024 ** 3;
const isBytes = (key: string) => key.endsWith("_BYTES");
const text = (form: FormData, name: string) => String(form.get(name) ?? "");
const whole = (form: FormData, name: string) =>
  Math.round(Number(form.get(name)));
/** Prices and rates are typed with up to two decimals and stored as whole hundredths. */
const hundredths = (form: FormData, name: string) =>
  Math.round(Number(form.get(name)) * 100);

export function PlatformBilling({
  canManage,
  operator,
  picker,
  tenantId,
}: {
  canManage: boolean;
  operator: Operator;
  picker: ReactNode;
  tenantId?: string;
}) {
  const { locale, t } = useI18n();
  const [section, setSection] =
    useState<(typeof SECTIONS)[number]>("organization");
  const [catalog, setCatalog] = useState<BillingCatalog | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [outcome, setOutcome] = useState<"saved" | "conflict" | null>(null);
  const keys = useRef(new Map<string, string>());
  const reload = useCallback(() => setVersion((current) => current + 1), []);
  const shown = account?.tenantId === tenantId ? account : null;

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      platformRequest<BillingCatalog>(operator, "billing/catalog", {
        signal: controller.signal,
      }),
      tenantId
        ? platformRequest<Account>(operator, `billing/tenants/${tenantId}`, {
            signal: controller.signal,
          })
        : null,
    ])
      .then(([nextCatalog, nextAccount]) => {
        if (controller.signal.aborted) return;
        setCatalog(nextCatalog);
        setAccount(nextAccount);
        setFailed(false);
      })
      .catch((problem) => {
        if (!controller.signal.aborted && !isAbortError(problem))
          setFailed(true);
      });
    return () => controller.abort();
  }, [operator, tenantId, version]);

  const save: Save = async (path, body) => {
    // The same request sent again after a lost answer keeps its key, so it is never applied twice.
    const operation = `${path}:${JSON.stringify(body)}`;
    const idempotencyKey = keys.current.get(operation) ?? crypto.randomUUID();
    keys.current.set(operation, idempotencyKey);
    setOutcome(null);
    let conflict = false;
    try {
      await platformRequest(operator, `billing/${path}`, {
        method: "POST",
        body,
        idempotencyKey,
      });
    } catch (problem) {
      // Someone else changed the record, so the open form is out of date.
      conflict = failureStatus(problem) === 409;
      if (!conflict) throw problem;
    }
    keys.current.delete(operation);
    setDialog(null);
    setOutcome(conflict ? "conflict" : "saved");
    reload();
  };

  const subscription = shown?.subscription ?? null;
  const live = subscription !== null && subscription.state !== "CANCELLED";
  return (
    <div className={styles.stack}>
      <Segmented
        label={t("operatorBilling.sections")}
        onChange={(next) => {
          setSection(next);
          setOutcome(null);
        }}
        options={SECTIONS.map((value) => ({
          value,
          label: t(`operatorBilling.section.${value}`),
        }))}
        value={section}
      />
      {outcome ? (
        <div className={styles.feedback} role="status">
          {t(
            outcome === "saved"
              ? "billing.saved"
              : "operatorBilling.errors.conflict",
          )}
        </div>
      ) : null}
      {failed ? (
        <div className={styles.alert} role="alert">
          <span>{t("operatorBilling.errors.load")}</span>
          <button
            className={styles.secondaryButton}
            onClick={reload}
            type="button"
          >
            {t("billing.retry")}
          </button>
        </div>
      ) : null}
      {section === "revenue" ? (
        <RevenuePanel
          key={version}
          canManage={canManage}
          operator={operator}
          save={save}
        />
      ) : null}
      {section === "organization" ? (
        <>
          <div className={styles.toolbar}>{picker}</div>
          {shown ? (
            <div className={billingStyles.columns}>
              <Panel title={t("billing.plan.title")}>
                {subscription ? (
                  <PlanSummary subscription={subscription} />
                ) : (
                  <p className={billingStyles.muted}>
                    {t("billing.plan.none")}
                  </p>
                )}
                {shown.balances.map(({ currency, dueMinor }) => (
                  <p key={currency}>
                    {t("billing.due.title", {
                      amount: money(dueMinor, currency, locale),
                    })}
                  </p>
                ))}
                <div className={billingStyles.actions}>
                  {canManage &&
                  catalog?.plans.some((plan) => plan.state === "ACTIVE") ? (
                    <button
                      className={styles.primaryButton}
                      onClick={() =>
                        setDialog({ kind: "assign", account: shown })
                      }
                      type="button"
                    >
                      {t("operatorBilling.assign")}
                    </button>
                  ) : null}
                  {canManage && live ? (
                    <button
                      className={`${styles.secondaryButton} ${styles.dangerAction}`}
                      onClick={() => setDialog({ kind: "end", account: shown })}
                      type="button"
                    >
                      {t("operatorBilling.cancel")}
                    </button>
                  ) : null}
                </div>
              </Panel>
              <Panel title={t("billing.usage.title")}>
                <UsageMeters usage={shown.usage} />
              </Panel>
            </div>
          ) : tenantId ? null : (
            <p className={billingStyles.muted}>
              {t("operatorBilling.pickOrganization")}
            </p>
          )}
          <InvoiceList
            key={tenantId ?? "all"}
            open={(invoice) => setDialog({ kind: "invoice", invoice })}
            operator={operator}
            tenantId={tenantId}
            version={version}
          />
        </>
      ) : null}
      {section === "plans" && catalog ? (
        <Panel
          action={
            canManage ? (
              <button
                className={styles.primaryButton}
                onClick={() => setDialog({ kind: "plan", plan: null })}
                type="button"
              >
                {t("operatorBilling.plan.new")}
              </button>
            ) : null
          }
          title={t("operatorBilling.section.plans")}
        >
          {catalog.plans.length ? (
            <ul className={billingStyles.catalog}>
              {catalog.plans.map((plan) => (
                <li key={plan.id}>
                  <div className={billingStyles.plan}>
                    <p className={billingStyles.planName}>
                      <bdi>{planName(plan.current, locale)}</bdi>
                      {plan.state === "RETIRED" ? (
                        <Tag>{t("operatorBilling.plan.retired")}</Tag>
                      ) : plan.selfService ? null : (
                        <Tag hue="sky">{t("operatorBilling.plan.private")}</Tag>
                      )}
                    </p>
                    <p className={billingStyles.price}>
                      {planPrice(plan.current, locale, t)}
                    </p>
                    {planDescription(plan.current, locale) ? (
                      <p className={billingStyles.muted}>
                        {planDescription(plan.current, locale)}
                      </p>
                    ) : null}
                    <p className={billingStyles.muted}>
                      {t("operatorBilling.plan.organizations", {
                        count: formatNumber(plan.organizations, locale),
                      })}
                    </p>
                    <TrialNote days={plan.current.trialDays} />
                  </div>
                  <PlanLimits
                    features={plan.current.features}
                    limits={plan.current.limits}
                  />
                  {canManage ? (
                    <button
                      aria-label={t("operatorBilling.plan.edit", {
                        plan: planName(plan.current, locale),
                      })}
                      className={styles.secondaryButton}
                      onClick={() => setDialog({ kind: "plan", plan })}
                      type="button"
                    >
                      {t("billing.details.edit")}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <EmptyNote icon="money" title={t("operatorBilling.plan.none")} />
          )}
        </Panel>
      ) : null}
      {section === "settings" && catalog ? (
        <SettingsForm
          canManage={canManage}
          key={catalog.settings.version}
          save={save}
          settings={catalog.settings}
        />
      ) : null}
      {section === "settings" ? (
        <Suspense
          fallback={
            <p className={styles.count} role="status">
              {t("platform.loading")}
            </p>
          }
        >
          <PlatformZatca
            canManage={canManage}
            operator={operator}
            save={save}
            version={version}
          />
        </Suspense>
      ) : null}

      {dialog?.kind === "plan" && catalog ? (
        <PlanDialog
          catalog={catalog}
          close={() => setDialog(null)}
          plan={catalog.plans.find(({ id }) => id === dialog.plan?.id) ?? null}
          save={save}
        />
      ) : null}
      {dialog?.kind === "assign" && catalog ? (
        <AssignDialog
          account={shown ?? dialog.account}
          catalog={catalog}
          close={() => setDialog(null)}
          save={save}
        />
      ) : null}
      {dialog?.kind === "end" ? (
        <EndDialog
          account={shown ?? dialog.account}
          close={() => setDialog(null)}
          save={save}
        />
      ) : null}
      {dialog?.kind === "invoice" ? (
        <InvoiceDialog
          canManage={canManage}
          close={() => setDialog(null)}
          invoice={dialog.invoice}
          save={save}
        />
      ) : null}
    </div>
  );
}

function RevenuePanel({
  canManage,
  operator,
  save,
}: {
  canManage: boolean;
  operator: Operator;
  save: Save;
}) {
  const { locale, t } = useI18n();
  const { error, saving, submit } = useSave(save);
  // Keep the last successful page visible while navigating or retrying.
  const [requested, requestPage] = useState<string[]>([]);
  const [page, setPage] = useState<{
    revenue: BillingRevenuePage;
    cursors: string[];
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const loading = !failed && requested !== page?.cursors;
  const navigate = (cursors: string[]) => {
    setFailed(false);
    requestPage(cursors);
  };
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ limit: "50" });
    const cursor = requested.at(-1);
    if (cursor) query.set("cursor", cursor);
    void platformRequest<BillingRevenuePage>(
      operator,
      `billing/revenue?${query}`,
      {
        signal: controller.signal,
      },
    )
      .then((revenue) => {
        if (!controller.signal.aborted) {
          setPage({ revenue, cursors: requested });
          setFailed(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [operator, requested]);

  const failure = failed ? (
    <div className={styles.alert} role="alert">
      <span>{t("operatorBilling.errors.load")}</span>
      <button
        className={styles.secondaryButton}
        onClick={() => navigate([...requested])}
        type="button"
      >
        {t("billing.retry")}
      </button>
    </div>
  ) : null;
  if (!page) return failure ?? <p role="status">{t("platform.loading")}</p>;
  const { revenue, cursors } = page;
  const next = revenue.nextCursor;
  return (
    <div className={`${billingStyles.columns} ${billingStyles.revenue}`}>
      <Panel title={t("operatorBilling.revenue.title")}>
        <dl className={billingStyles.facts}>
          {(
            [
              ["mrr", revenue.mrrMinor],
              ["arr", revenue.arrMinor],
              ["current", revenue.arAging.current],
              ["pastDue", revenue.arAging.pastDue],
            ] as const
          ).map(([label, amounts]) => (
            <div key={label}>
              <dt>{t(`operatorBilling.revenue.${label}`)}</dt>
              {BILLING_CURRENCIES.map((currency) => (
                <dd key={currency}>
                  <bdi>{money(amounts[currency], currency, locale)}</bdi>
                </dd>
              ))}
            </div>
          ))}
        </dl>
      </Panel>
      <Panel title={t("operatorBilling.revenue.delinquency")}>
        {cursors.length || next ? (
          <div className={billingStyles.actions}>
            <button
              className={styles.secondaryButton}
              aria-disabled={!cursors.length || loading}
              onClickCapture={guardBusyButton}
              {...busyButton(loading && requested.length < cursors.length)}
              onClick={() => navigate(cursors.slice(0, -1))}
              type="button"
            >
              {t("operatorBilling.revenue.previous")}
            </button>
            <span role="status">
              {t("operatorBilling.revenue.page", {
                page: formatNumber(cursors.length + 1, locale),
              })}
            </span>
            <button
              className={styles.secondaryButton}
              aria-disabled={!next || loading}
              onClickCapture={guardBusyButton}
              {...busyButton(loading && requested.length > cursors.length)}
              onClick={() => next && navigate([...cursors, next])}
              type="button"
            >
              {t("operatorBilling.revenue.next")}
            </button>
          </div>
        ) : null}
        {failure}
        {revenue.delinquency.length ? (
          <ul className={billingStyles.refusals}>
            {revenue.delinquency.map((item) => (
              <li key={item.invoiceId}>
                <div>
                  <p>
                    <bdi>{item.tenantName}</bdi>
                  </p>
                  <p className={billingStyles.muted}>
                    <bdi>{money(item.dueMinor, item.currency, locale)}</bdi> ·{" "}
                    {t(
                      item.nextAction === "Contact payer"
                        ? "operatorBilling.revenue.contact"
                        : "operatorBilling.revenue.monitor",
                    )}
                  </p>
                </div>
                <Tag
                  hue={item.suspensionState === "SUSPENDED" ? "coral" : "gray"}
                >
                  {t(
                    `operatorBilling.revenue.state.${item.suspensionState ?? "NONE"}`,
                  )}
                </Tag>
              </li>
            ))}
          </ul>
        ) : (
          <p className={billingStyles.muted}>
            {t("operatorBilling.revenue.clear")}
          </p>
        )}
      </Panel>
      {canManage ? (
        <Panel title={t("operatorBilling.revenue.adjustment")}>
          <form
            className={`${styles.formGrid} ${billingStyles.nested}`}
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              void submit("adjustments", {
                tenantId: String(form.get("tenantId")),
                amountMinor: Number(form.get("amountMinor")),
                kind: String(form.get("kind")),
                currency: String(form.get("currency")),
                reason: String(form.get("reason")),
              });
            }}
          >
            <label>
              {t("operatorBilling.revenue.tenantId")}
              <input
                dir="ltr"
                name="tenantId"
                required
                pattern="[0-9a-fA-F-]{36}"
              />
            </label>
            <label>
              {t("operatorBilling.revenue.amount")}
              <input name="amountMinor" required min="1" type="number" />
            </label>
            <label>
              {t("operatorBilling.revenue.kind")}
              <select name="kind" defaultValue="CREDIT">
                <option value="CREDIT">
                  {t("operatorBilling.revenue.credit")}
                </option>
                <option value="DEBIT">
                  {t("operatorBilling.revenue.debit")}
                </option>
              </select>
            </label>
            <label>
              {t("operatorBilling.revenue.currency")}
              <select name="currency" defaultValue="SAR">
                {BILLING_CURRENCIES.map((currency) => (
                  <option key={currency}>{currency}</option>
                ))}
              </select>
            </label>
            <label>
              {t("operatorBilling.revenue.reason")}
              <input name="reason" required maxLength={240} />
            </label>
            {error ? <p role="alert">{error}</p> : null}
            <button
              className={styles.primaryButton}
              {...busyButton(saving)}
              type="submit"
            >
              {t("operatorBilling.revenue.saveAdjustment")}
            </button>
          </form>
        </Panel>
      ) : null}
    </div>
  );
}

function InvoiceList({
  open,
  operator,
  tenantId,
  version,
}: {
  open: (invoice: BillingInvoice) => void;
  operator: Operator;
  tenantId?: string;
  version: number;
}) {
  const { locale, t } = useI18n();
  const [state, setState] = useState("");
  const [page, setPage] = useState<BillingInvoicePage | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const generation = useRef(0);
  const read = useCallback(
    (cursor?: string, signal?: AbortSignal) => {
      const query = new URLSearchParams({
        ...(tenantId ? { tenantId } : {}),
        ...(state ? { state } : {}),
        ...(cursor ? { cursor } : {}),
      });
      return platformRequest<BillingInvoicePage>(
        operator,
        `billing/invoices${query.size ? `?${query}` : ""}`,
        { signal },
      );
    },
    [operator, state, tenantId],
  );
  useEffect(() => {
    const controller = new AbortController();
    generation.current += 1;
    void read(undefined, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setPage(next);
        setFailed(false);
      })
      .catch((problem) => {
        if (!controller.signal.aborted && !isAbortError(problem))
          setFailed(true);
      });
    return () => controller.abort();
  }, [read, version]);
  async function more() {
    if (!page?.nextCursor || loadingMore) return;
    const request = generation.current;
    setLoadingMore(true);
    try {
      const next = await read(page.nextCursor);
      if (request === generation.current)
        setPage({
          invoices: [...page.invoices, ...next.invoices],
          nextCursor: next.nextCursor,
        });
    } catch {
      setFailed(true);
    } finally {
      setLoadingMore(false);
    }
  }
  return (
    <Panel
      action={
        <span className={styles.toolbar}>
          <select
            aria-label={t("operatorBilling.filter")}
            onChange={(event) => setState(event.target.value)}
            value={state}
          >
            <option value="">{t("operatorBilling.filter.all")}</option>
            {BILLING_INVOICE_STATES.map((value) => (
              <option key={value} value={value}>
                {t(`billing.invoiceState.${value}`)}
              </option>
            ))}
          </select>
        </span>
      }
      title={t(
        tenantId ? "billing.invoices.title" : "operatorBilling.allInvoices",
      )}
    >
      {failed ? <p role="alert">{t("operatorBilling.errors.load")}</p> : null}
      {page?.invoices.length ? (
        <ul className={billingStyles.invoices}>
          {page.invoices.map((invoice) => (
            <li key={invoice.id}>
              <button onClick={() => open(invoice)} type="button">
                <bdi>{invoice.number}</bdi>
              </button>
              <span className={billingStyles.muted}>
                <bdi>{invoice.tenantName}</bdi>
              </span>
              <b>{money(invoice.totalMinor, invoice.currency, locale)}</b>
              <InvoiceState state={invoice.state} />
            </li>
          ))}
        </ul>
      ) : page ? (
        <EmptyNote icon="money" title={t("billing.invoices.none")} />
      ) : null}
      {page?.nextCursor ? (
        <div className={styles.pagination}>
          <button
            className={styles.secondaryButton}
            disabled={loadingMore}
            onClick={() => void more()}
            type="button"
          >
            {t("operatorBilling.more")}
          </button>
        </div>
      ) : null}
    </Panel>
  );
}

function PlanDialog({
  catalog,
  close,
  plan,
  save,
}: {
  catalog: BillingCatalog;
  close: () => void;
  plan: BillingCatalogPlan | null;
  save: Save;
}) {
  const { locale, t } = useI18n();
  const { error, saving, submit } = useSave(save);
  const current = plan?.current;
  return (
    <FormDialog
      action={t("billing.save")}
      busy={saving}
      close={close}
      error={error}
      submit={(form) =>
        void submit("plans", {
          planId: plan?.id ?? null,
          expectedRevision: plan?.revision ?? 0,
          key: plan?.key ?? text(form, "key"),
          position: whole(form, "position"),
          state: form.has("active") ? "ACTIVE" : "RETIRED",
          selfService: form.has("selfService"),
          nameEn: text(form, "nameEn"),
          nameAr: text(form, "nameAr"),
          descriptionEn: text(form, "descriptionEn"),
          descriptionAr: text(form, "descriptionAr"),
          currency: text(form, "currency"),
          priceMinor: hundredths(form, "price"),
          interval: text(form, "interval"),
          trialDays: whole(form, "trialDays"),
          limits: catalog.limitDefinitions.flatMap(({ key }) => {
            const value = text(form, `limit:${key}`).trim();
            return value === ""
              ? []
              : [
                  {
                    key,
                    value: Math.round(
                      Number(value) * (isBytes(key) ? GIGABYTE : 1),
                    ),
                    enforcement: text(form, `enforcement:${key}`),
                  },
                ];
          }),
          features: FEATURES.flatMap((key) => {
            const choice = text(form, `feature:${key}`);
            return choice ? [{ key, included: choice === "INCLUDED" }] : [];
          }),
        })
      }
      title={
        plan
          ? t("operatorBilling.plan.edit", {
              plan: planName(plan.current, locale),
            })
          : t("operatorBilling.plan.new")
      }
    >
      <div className={styles.formGrid}>
        <label>
          {t("operatorBilling.plan.nameEn")}
          <input
            data-modal-initial-focus
            defaultValue={current?.nameEn}
            dir="ltr"
            maxLength={80}
            name="nameEn"
            required
          />
        </label>
        <label>
          {t("operatorBilling.plan.nameAr")}
          <input
            defaultValue={current?.nameAr}
            dir="rtl"
            maxLength={80}
            name="nameAr"
            required
          />
        </label>
        <label className={styles.wide}>
          {t("operatorBilling.plan.descriptionEn")}
          <input
            defaultValue={current?.descriptionEn}
            dir="ltr"
            maxLength={300}
            name="descriptionEn"
          />
        </label>
        <label className={styles.wide}>
          {t("operatorBilling.plan.descriptionAr")}
          <input
            defaultValue={current?.descriptionAr}
            dir="rtl"
            maxLength={300}
            name="descriptionAr"
          />
        </label>
        {plan ? null : (
          <label className={styles.wide}>
            {t("operatorBilling.plan.key")}
            <input
              aria-describedby="plan-key-help"
              dir="ltr"
              maxLength={40}
              minLength={2}
              name="key"
              pattern="[a-z][a-z0-9\-]+"
              required
            />
            <small id="plan-key-help">
              {t("operatorBilling.plan.keyHelp")}
            </small>
          </label>
        )}
        <label>
          {t("operatorBilling.plan.price")}
          <input
            defaultValue={current ? current.priceMinor / 100 : ""}
            dir="ltr"
            max={1_000_000_000}
            min={0}
            name="price"
            required
            step="0.01"
            type="number"
          />
        </label>
        <label>
          {t("operatorBilling.plan.currency")}
          <select defaultValue={current?.currency} name="currency">
            {BILLING_CURRENCIES.map((currency) => (
              <option key={currency}>{currency}</option>
            ))}
          </select>
        </label>
        <label>
          {t("operatorBilling.plan.interval")}
          <select defaultValue={current?.interval} name="interval">
            {BILLING_INTERVALS.map((interval) => (
              <option key={interval} value={interval}>
                {t(`operatorBilling.plan.${interval}`)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("operatorBilling.assign.trial")}
          <input
            defaultValue={current?.trialDays ?? 0}
            dir="ltr"
            max={365}
            min={0}
            name="trialDays"
            required
            step={1}
            type="number"
          />
        </label>
        <label>
          {t("operatorBilling.plan.position")}
          <input
            defaultValue={plan?.position ?? catalog.plans.length}
            dir="ltr"
            max={10_000}
            min={0}
            name="position"
            required
            step={1}
            type="number"
          />
        </label>
        <div className={`${styles.wide} ${billingStyles.checks}`}>
          <label>
            <input
              defaultChecked={plan ? plan.selfService : true}
              name="selfService"
              type="checkbox"
            />
            {t("operatorBilling.plan.selfService")}
          </label>
          <label>
            <input
              defaultChecked={plan ? plan.state === "ACTIVE" : true}
              name="active"
              type="checkbox"
            />
            {t("operatorBilling.plan.active")}
          </label>
        </div>
      </div>
      <fieldset className={styles.formGrid}>
        <legend className={billingStyles.legend}>
          {t("operatorBilling.plan.limits")}
        </legend>
        <p className={`${styles.wide} ${billingStyles.muted}`}>
          {t("operatorBilling.plan.limitsHelp")}
        </p>
        {catalog.limitDefinitions.map((definition) => {
          const { key, kind } = definition;
          const limit = current?.limits.find((item) => item.key === key);
          const label = limitLabel(definition, t, locale);
          const defaultEnforcement = limit
            ? normalizeBillingEnforcement(limit.enforcement)
            : kind === "COUNT"
              ? "BLOCK"
              : "WARN";
          return (
            <div
              className={`${styles.wide} ${billingStyles.limitRow}`}
              key={key}
            >
              <label>
                {isBytes(key)
                  ? t("operatorBilling.plan.gigabytes", { name: label })
                  : label}
                <input
                  defaultValue={
                    limit ? limit.value / (isBytes(key) ? GIGABYTE : 1) : ""
                  }
                  dir="ltr"
                  max={isBytes(key) ? 900_000 : 1_000_000_000_000_000}
                  min={0}
                  name={`limit:${key}`}
                  step={isBytes(key) ? "any" : 1}
                  type="number"
                />
              </label>
              <label>
                {t("operatorBilling.plan.enforcement", { name: label })}
                <select
                  defaultValue={defaultEnforcement}
                  name={`enforcement:${key}`}
                >
                  {billingEnforcements(kind).map((value) => (
                    <option key={value} value={value}>
                      {t(`billing.usage.tip.${value}`)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          );
        })}
      </fieldset>
      <fieldset className={styles.formGrid}>
        <legend className={billingStyles.legend}>
          {t("operatorBilling.plan.features")}
        </legend>
        <p className={`${styles.wide} ${billingStyles.muted}`}>
          {t("operatorBilling.plan.featuresHelp")}
        </p>
        {FEATURES.map((key) => {
          const chosen = current?.features.find((item) => item.key === key);
          return (
            <label key={key}>
              {t(`billing.feature.${key}`)}
              <select
                defaultValue={
                  chosen ? (chosen.included ? "INCLUDED" : "EXCLUDED") : ""
                }
                name={`feature:${key}`}
              >
                {(["", "INCLUDED", "EXCLUDED"] as const).map((value) => (
                  <option key={value} value={value}>
                    {t(`operatorBilling.plan.feature.${value || "DEFAULT"}`)}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
      </fieldset>
      {plan ? (
        <p className={billingStyles.dialogNote}>
          {t("operatorBilling.plan.note")}
        </p>
      ) : null}
    </FormDialog>
  );
}

function AssignDialog({
  account,
  catalog,
  close,
  save,
}: {
  account: Account;
  catalog: BillingCatalog;
  close: () => void;
  save: Save;
}) {
  const { locale, t } = useI18n();
  const { error, saving, submit } = useSave(save);
  const { subscription } = account;
  const live = subscription !== null && subscription.state !== "CANCELLED";
  const [when, setWhen] = useState<"NOW" | "RENEWAL">(live ? "RENEWAL" : "NOW");
  return (
    <FormDialog
      action={t("operatorBilling.assign")}
      busy={saving}
      close={close}
      error={error}
      submit={(form) =>
        void submit(`tenants/${account.tenantId}/subscription`, {
          planVersionId: text(form, "plan"),
          when,
          trialDays: when === "NOW" ? whole(form, "trialDays") : 0,
          expectedRevision: subscription?.revision ?? 0,
        })
      }
      title={`${t("operatorBilling.assign")}: \u2068${account.tenantName}\u2069`}
    >
      <div className={styles.formGrid}>
        <label className={styles.wide}>
          {t("operatorBilling.assign.plan")}
          <select
            data-modal-initial-focus
            defaultValue={subscription?.plan.id}
            name="plan"
          >
            {catalog.plans
              .filter((plan) => plan.state === "ACTIVE")
              .map((plan) => (
                <option
                  key={plan.id}
                  value={plan.current.id}
                >{`${planName(plan.current, locale)} · ${planPrice(plan.current, locale, t)}`}</option>
              ))}
          </select>
        </label>
        {live ? (
          <label>
            {t("operatorBilling.assign.when")}
            <select
              onChange={(event) =>
                setWhen(event.target.value === "NOW" ? "NOW" : "RENEWAL")
              }
              value={when}
            >
              <option value="RENEWAL">
                {t("operatorBilling.assign.renewal")}
              </option>
              <option value="NOW">{t("operatorBilling.assign.now")}</option>
            </select>
          </label>
        ) : null}
        {when === "NOW" ? (
          <label>
            {t("operatorBilling.assign.trial")}
            <input
              defaultValue={0}
              dir="ltr"
              max={365}
              min={0}
              name="trialDays"
              required
              step={1}
              type="number"
            />
          </label>
        ) : null}
      </div>
      {live && when === "NOW" ? (
        <p className={billingStyles.dialogNote}>
          {t("operatorBilling.assign.note")}
        </p>
      ) : null}
    </FormDialog>
  );
}

function EndDialog({
  account,
  close,
  save,
}: {
  account: Account;
  close: () => void;
  save: Save;
}) {
  const { t } = useI18n();
  const { error, saving, submit } = useSave(save);
  return (
    <FormDialog
      action={t("operatorBilling.cancel")}
      busy={saving}
      close={close}
      danger
      error={error}
      submit={(form) =>
        void submit(`tenants/${account.tenantId}/cancellation`, {
          when: text(form, "when"),
          expectedRevision: account.subscription?.revision ?? 0,
        })
      }
      title={`${t("operatorBilling.cancel")}: \u2068${account.tenantName}\u2069`}
    >
      <div className={styles.formGrid}>
        <label className={styles.wide}>
          {t("operatorBilling.assign.when")}
          <select data-modal-initial-focus defaultValue="RENEWAL" name="when">
            <option value="RENEWAL">
              {t("operatorBilling.assign.renewal")}
            </option>
            <option value="NOW">{t("operatorBilling.assign.now")}</option>
          </select>
        </label>
      </div>
      <p className={billingStyles.dialogNote}>
        {t("operatorBilling.cancel.note")}
      </p>
    </FormDialog>
  );
}

function InvoiceDialog({
  canManage,
  close,
  invoice,
  save,
}: {
  canManage: boolean;
  close: () => void;
  invoice: BillingInvoice;
  save: Save;
}) {
  const { t } = useI18n();
  const { error, saving, submit } = useSave(save);
  const [mode, setMode] = useState<"view" | "pay" | "void">("view");
  const [today] = useState(() => new Date().toISOString().slice(0, 10));
  const root = `tenants/${invoice.tenantId}/invoices/${invoice.id}`;
  const open = invoice.state === "OPEN" || invoice.state === "OVERDUE";
  const eInvoice = billingEInvoiceProblems(invoice).length === 0;
  const latest = invoice.creditNote ?? invoice;
  if (mode === "pay")
    return (
      <FormDialog
        action={t("operatorBilling.pay")}
        busy={saving}
        close={() => setMode("view")}
        error={error}
        submit={(form) =>
          void submit(`${root}/payments`, {
            amountMinor: hundredths(form, "amount"),
            method: text(form, "method"),
            reference: text(form, "reference"),
            receivedOn: text(form, "receivedOn"),
            expectedRevision: invoice.revision,
          })
        }
        title={`${t("operatorBilling.pay")}: \u2068${invoice.number}\u2069`}
      >
        <div className={styles.formGrid}>
          <label>
            {t("operatorBilling.pay.amount", { currency: invoice.currency })}
            <input
              data-modal-initial-focus
              defaultValue={(invoice.totalMinor - invoice.paidMinor) / 100}
              dir="ltr"
              max={(invoice.totalMinor - invoice.paidMinor) / 100}
              min={0.01}
              name="amount"
              required
              step="0.01"
              type="number"
            />
          </label>
          <label>
            {t("operatorBilling.pay.method")}
            <select name="method">
              {BILLING_PAYMENT_METHODS.map((method) => (
                <option key={method} value={method}>
                  {t(`billing.method.${method}`)}
                </option>
              ))}
            </select>
          </label>
          <NativeDateField
            defaultValue={today}
            label={t("operatorBilling.pay.date")}
            max={today}
            name="receivedOn"
            required
            type="date"
          />
          <label>
            {t("operatorBilling.pay.reference")}
            <input dir="auto" maxLength={120} name="reference" />
          </label>
        </div>
      </FormDialog>
    );
  if (mode === "void")
    return (
      <FormDialog
        action={t("operatorBilling.void")}
        busy={saving}
        close={() => setMode("view")}
        danger
        error={error}
        submit={(form) =>
          void submit(`${root}/void`, {
            reason: text(form, "reason"),
            expectedRevision: invoice.revision,
          })
        }
        title={t("operatorBilling.void")}
      >
        <p className={billingStyles.dialogNote}>
          {t("operatorBilling.void.confirm", { number: invoice.number })}
        </p>
        <div className={styles.formGrid}>
          <label className={styles.wide}>
            {t("operatorBilling.void.reason")}
            <input
              data-modal-initial-focus
              dir="auto"
              maxLength={200}
              name="reason"
              required
            />
          </label>
        </div>
      </FormDialog>
    );
  return (
    <ModalDialog
      aria-labelledby="platform-billing-invoice"
      className={styles.backdrop}
      close={close}
    >
      <section className={styles.dialog}>
        <header>
          <h2 id="platform-billing-invoice">
            {t("billing.invoice.title", { number: invoice.number })}
          </h2>
          <button
            aria-label={t("platform.actions.closeDialog")}
            onClick={close}
            type="button"
          >
            <span aria-hidden="true">×</span>
          </button>
        </header>
        <InvoiceBody invoice={invoice} />
        {invoice.seller.taxNumber && !eInvoice ? (
          <p className={billingStyles.dialogNote}>
            {t("operatorBilling.eInvoice.incomplete")}
          </p>
        ) : null}
        <footer className={`${styles.dialogActions} ${billingStyles.wrapping}`}>
          <DocumentLinks
            className={styles.secondaryButton}
            href={(document) =>
              `/api/platform-console/billing/${root}/pdf?document=${document}`
            }
            invoice={invoice}
          />
          {eInvoice ? (
            <a
              className={styles.secondaryButton}
              download={`${latest.number}.xml`}
              href={`/api/platform-console/billing/${root}/xml?document=${invoice.creditNote ? "credit-note" : "invoice"}`}
            >
              {t("operatorBilling.eInvoice")}
            </a>
          ) : null}
          {canManage && open ? (
            <>
              {invoice.paidMinor === 0 ? (
                <button
                  className={`${styles.secondaryButton} ${styles.dangerAction}`}
                  onClick={() => setMode("void")}
                  type="button"
                >
                  {t("operatorBilling.void")}
                </button>
              ) : null}
              <button
                className={styles.primaryButton}
                onClick={() => setMode("pay")}
                type="button"
              >
                {t("operatorBilling.pay")}
              </button>
            </>
          ) : null}
        </footer>
      </section>
    </ModalDialog>
  );
}

function SettingsForm({
  canManage,
  save,
  settings,
}: {
  canManage: boolean;
  save: Save;
  settings: BillingSettings;
}) {
  const { t } = useI18n();
  const [abroad, setAbroad] = useState<string>(settings.abroadTaxTreatment);
  const { error, saving, submit } = useSave(save);
  return (
    <form
      aria-label={t("operatorBilling.section.settings")}
      className={styles.panel}
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const seller = partyDetails(form);
        void submit("settings", {
          sellerName: text(form, "sellerName"),
          sellerTaxNumber: seller.taxNumber,
          sellerRegistrationNumber: seller.registrationNumber,
          sellerAddress: seller.address,
          paymentInstructionsEn: text(form, "paymentInstructionsEn"),
          paymentInstructionsAr: text(form, "paymentInstructionsAr"),
          taxBasisPoints: hundredths(form, "tax"),
          abroadTaxTreatment: text(form, "abroadTaxTreatment"),
          outOfScopeReasonEn: text(form, "outOfScopeReasonEn"),
          outOfScopeReasonAr: text(form, "outOfScopeReasonAr"),
          sarPerUsd: Number(form.get("sarPerUsd")),
          paymentDueDays: whole(form, "dueDays"),
          recordRetentionYears: whole(form, "recordYears"),
          invoicePrefix: text(form, "invoicePrefix").toUpperCase(),
          paymentProvider: text(form, "paymentProvider"),
          expectedVersion: settings.version,
        });
      }}
    >
      <fieldset className={billingStyles.fields} disabled={!canManage}>
        <div className={styles.panelHeader}>
          <h2>{t("operatorBilling.section.settings")}</h2>
        </div>
        {error ? (
          <div className={styles.dialogFeedback} role="alert">
            {error}
          </div>
        ) : null}
        <div className={styles.formGrid}>
          <label>
            {t("operatorBilling.settings.seller")}
            <input
              defaultValue={settings.sellerName}
              dir="auto"
              maxLength={200}
              name="sellerName"
            />
          </label>
          <PartyFields
            details={{
              taxNumber: settings.sellerTaxNumber,
              registrationNumber: settings.sellerRegistrationNumber,
              address: settings.sellerAddress,
            }}
            party="seller"
          />
          <label>
            {t("operatorBilling.settings.tax")}
            <input
              defaultValue={settings.taxBasisPoints / 100}
              dir="ltr"
              max={100}
              min={0}
              name="tax"
              required
              step="0.01"
              type="number"
            />
          </label>
          <label>
            {t("operatorBilling.settings.abroad")}
            <select
              aria-describedby="billing-abroad"
              name="abroadTaxTreatment"
              onChange={(event) => setAbroad(event.target.value)}
              value={abroad}
            >
              {BILLING_TAX_TREATMENTS.map((treatment) => (
                <option key={treatment} value={treatment}>
                  {t(`operatorBilling.settings.abroad.${treatment}`)}
                </option>
              ))}
            </select>
          </label>
          <p
            className={`${styles.wide} ${billingStyles.muted}`}
            id="billing-abroad"
          >
            {t("operatorBilling.settings.abroadHelp")}
          </p>
          <div
            className={`${styles.formGrid} ${styles.wide} ${billingStyles.nested}`}
            hidden={abroad !== "OUT_OF_SCOPE"}
          >
            <label>
              {t("operatorBilling.settings.reasonEn")}
              <input
                defaultValue={settings.outOfScopeReasonEn}
                dir="ltr"
                maxLength={200}
                name="outOfScopeReasonEn"
                required
              />
            </label>
            <label>
              {t("operatorBilling.settings.reasonAr")}
              <input
                defaultValue={settings.outOfScopeReasonAr}
                dir="rtl"
                maxLength={200}
                name="outOfScopeReasonAr"
                required
              />
            </label>
          </div>
          <label>
            {t("operatorBilling.settings.sarPerUsd")}
            <input
              defaultValue={settings.sarPerUsd}
              dir="ltr"
              max={99}
              min={0.0001}
              name="sarPerUsd"
              required
              step="0.0001"
              type="number"
            />
          </label>
          <label>
            {t("operatorBilling.settings.dueDays")}
            <input
              defaultValue={settings.paymentDueDays}
              dir="ltr"
              max={180}
              min={0}
              name="dueDays"
              required
              step={1}
              type="number"
            />
          </label>
          <label>
            {t("operatorBilling.settings.recordYears")}
            <input
              aria-describedby="billing-record-years"
              defaultValue={settings.recordRetentionYears}
              dir="ltr"
              max={BILLING_RECORD_YEARS.maximum}
              min={BILLING_RECORD_YEARS.minimum}
              name="recordYears"
              required
              step={1}
              type="number"
            />
          </label>
          <label>
            {t("operatorBilling.settings.prefix")}
            <input
              defaultValue={settings.invoicePrefix}
              dir="ltr"
              maxLength={12}
              name="invoicePrefix"
              pattern="[A-Za-z0-9\-]+"
              required
            />
          </label>
          <label>
            {t("operatorBilling.settings.provider")}
            <select
              defaultValue={settings.paymentProvider}
              name="paymentProvider"
            >
              {BILLING_PAYMENT_PROVIDERS.map((provider) => (
                <option key={provider} value={provider}>
                  {t(`operatorBilling.settings.provider.${provider}`)}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.wide}>
            {t("operatorBilling.settings.instructionsEn")}
            <textarea
              defaultValue={settings.paymentInstructionsEn}
              dir="ltr"
              maxLength={2_000}
              name="paymentInstructionsEn"
              rows={3}
            />
          </label>
          <label className={styles.wide}>
            {t("operatorBilling.settings.instructionsAr")}
            <textarea
              defaultValue={settings.paymentInstructionsAr}
              dir="rtl"
              maxLength={2_000}
              name="paymentInstructionsAr"
              rows={3}
            />
          </label>
          <p
            className={`${styles.wide} ${billingStyles.muted}`}
            id="billing-record-years"
          >
            {t("operatorBilling.settings.recordYearsHelp", {
              minimum: BILLING_RECORD_YEARS.minimum,
            })}
          </p>
          <p className={`${styles.wide} ${billingStyles.muted}`}>
            {t("operatorBilling.settings.note")}
          </p>
        </div>
        <footer className={styles.dialogActions}>
          {canManage ? (
            <button className={styles.primaryButton} disabled={saving}>
              {t("billing.save")}
            </button>
          ) : null}
        </footer>
      </fieldset>
    </form>
  );
}
