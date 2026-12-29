"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  billingAddressLines,
  type BillingAccount,
  type BillingInvoice,
  type BillingOverview,
  type BillingPlan,
} from "../packages/core/src/billing.ts";
import { isAbortError } from "../lib/bot-conversations";
import { listAccessDenied } from "../lib/list-page.ts";
import {
  createLatestRequestFence,
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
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
} from "./billing/parts";
import {
  day,
  money,
  planDescription,
  planName,
  planPrice,
} from "./billing/presentation";
import styles from "./billing/Billing.module.css";
import { Card, EmptyNote, SectionHead } from "./design-system/kit";
import { busyButton, Button } from "./design-system/primitives";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "./dialog-close-guard";
import { useI18n } from "./I18nProvider";
import { ListPagingControl, useListPaging } from "./list-paging";
import { MarketingIcon } from "./MarketingIcon";
import { ModalDialog } from "./ModalDialog";
import { Fact } from "./settings/parts";
import settingsStyles from "./settings/Settings.module.css";
import {
  apiError,
  privilegedStepUpHref,
  requiresPrivilegedReauthentication,
  SectionLoading,
} from "./tenant-ui";
import { useVisibleRefresh } from "./use-visible-refresh";

type Change = (
  action: "plan" | "cancellation" | "profile",
  body: Record<string, unknown>,
) => Promise<void>;
type Dialog =
  | { kind: "plans" }
  | { kind: "cancel" }
  | { kind: "details" }
  | { kind: "invoice"; invoice: BillingInvoice }
  | null;

export function Billing({
  canExport,
  canManage,
  mutationHeaders,
}: {
  canExport: boolean;
  canManage: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { locale, t } = useI18n();
  const failure = t("billing.errors.load");
  const pages = useListPaging<BillingInvoice>("/api/billing/invoices", failure);
  const { clear, pending, read, replace } = pages;
  const [overview, setOverview] = useState<BillingOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [exporting, setExporting] = useState(false);
  const fence = useRef(createLatestRequestFence());
  const denied = useCallback(
    (problem: unknown) => {
      fence.current.invalidate();
      clear();
      setOverview(null);
      setDialog(null);
      setError(operatorFailureMessage(problem, failure));
    },
    [clear, failure],
  );
  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (pending()) return;
      const request = fence.current.begin();
      const current = () =>
        !signal?.aborted && fence.current.isCurrent(request);
      try {
        const [account, invoices] = await Promise.all([
          fetch("/api/billing/overview", { cache: "no-store", signal }).then(
            async (response) => {
              if (!response.ok)
                throw Object.assign(
                  operatorLocalFailure(await apiError(response)),
                  { status: response.status },
                );
              return (await response.json()) as BillingOverview;
            },
          ),
          read(signal),
        ]);
        if (!current()) return;
        setOverview(account);
        replace(invoices);
        setError(null);
      } catch (problem) {
        if (!current() || isAbortError(problem)) return;
        if (listAccessDenied(problem)) denied(problem);
        else setError(operatorFailureMessage(problem, failure));
      }
    },
    [denied, failure, pending, read, replace],
  );
  useEffect(() => {
    const requests = fence.current;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void load(controller.signal);
    });
    return () => {
      controller.abort();
      requests.invalidate();
    };
  }, [load]);
  useVisibleRefresh(load, dialog === null);

  const change: Change = async (action, body) => {
    const response = await fetch(`/api/billing/${action}`, {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify(body),
    });
    if (!response.ok) throw operatorLocalFailure(await apiError(response));
    const account = (await response.json()) as BillingAccount;
    setOverview((current) => current && { ...current, ...account });
    setDialog(null);
    setNotice(t("billing.saved"));
    // A first plan also creates its first invoice.
    await load();
  };
  async function exportCsv() {
    if (exporting) return;
    setExporting(true);
    setNotice(null);
    try {
      const response = await fetch("/api/billing/export", {
        cache: "no-store",
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "wasalx-invoices.csv";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (problem) {
      setError(operatorFailureMessage(problem, t("billing.errors.export")));
    } finally {
      setExporting(false);
    }
  }

  if (!overview)
    return error ? (
      <Card>
        <div className={styles.problem} role="alert">
          <p>{error}</p>
          <Button onClick={() => void load()}>{t("billing.retry")}</Button>
        </div>
      </Card>
    ) : (
      <SectionLoading />
    );

  const { profile, subscription } = overview;
  const live = subscription && subscription.state !== "CANCELLED";
  const scheduled =
    live && (subscription.cancelAtPeriodEnd || subscription.nextPlan !== null);
  const instructions =
    locale === "ar"
      ? overview.paymentInstructionsAr
      : overview.paymentInstructionsEn;
  const overdue = overview.overdue.length > 0;
  const displayedBalances = overdue ? overview.overdue : overview.balances;
  return (
    <div className={styles.page}>
      {notice ? (
        <div
          className={`settings-feedback success ${styles.feedback}`}
          role="status"
        >
          <span aria-hidden="true">✓</span>
          <p>{notice}</p>
        </div>
      ) : null}
      {error ? (
        <div
          className={`settings-feedback error ${styles.feedback}`}
          role="alert"
        >
          <span aria-hidden="true">!</span>
          <p>{error}</p>
        </div>
      ) : null}
      {displayedBalances.length ? (
        <section
          aria-labelledby="billing-due-title"
          className={styles.due}
          data-overdue={overdue || undefined}
        >
          <MarketingIcon name="alert" />
          <div>
            <h2 id="billing-due-title">
              {t(overdue ? "billing.due.overdue" : "billing.due.title", {
                amount: displayedBalances
                  .map(({ currency, dueMinor }) =>
                    money(dueMinor, currency, locale),
                  )
                  .join(" + "),
              })}
            </h2>
            <p className={styles.instructions} dir="auto">
              {instructions || t("billing.due.ask")}
            </p>
          </div>
        </section>
      ) : null}
      <div className={styles.columns}>
        <Card aria-labelledby="billing-plan-title" className={styles.card}>
          <SectionHead
            id="billing-plan-title"
            title={t("billing.plan.title")}
          />
          {subscription ? (
            <PlanSummary subscription={subscription} />
          ) : (
            <p className={styles.muted}>{t("billing.plan.none")}</p>
          )}
          {canManage ? (
            <div className={styles.actions}>
              {scheduled ? (
                <KeepPlan
                  change={change}
                  plan={subscription.plan}
                  revision={subscription.revision}
                />
              ) : null}
              {overview.plans.length ? (
                <Button
                  onClick={() => setDialog({ kind: "plans" })}
                  variant={live ? "secondary" : "primary"}
                >
                  {t(live ? "billing.plan.change" : "billing.plan.choose")}
                </Button>
              ) : null}
              {live && !subscription.cancelAtPeriodEnd ? (
                <Button onClick={() => setDialog({ kind: "cancel" })}>
                  {t("billing.plan.cancel")}
                </Button>
              ) : null}
            </div>
          ) : (
            <p className={styles.muted}>{t("billing.ownerOnly")}</p>
          )}
        </Card>
        <Card aria-labelledby="billing-usage-title" className={styles.card}>
          <SectionHead
            id="billing-usage-title"
            title={t("billing.usage.title")}
          />
          <UsageMeters usage={overview.usage} />
        </Card>
      </div>
      <Card aria-labelledby="billing-details-title" className={styles.card}>
        <SectionHead
          action={
            canManage ? (
              <Button onClick={() => setDialog({ kind: "details" })}>
                {t(profile ? "billing.details.edit" : "billing.details.add")}
              </Button>
            ) : null
          }
          id="billing-details-title"
          title={t("billing.details.title")}
        />
        {profile ? (
          <dl className={settingsStyles.facts}>
            <Fact label={t("billing.details.legalName")}>
              <bdi>{profile.legalName}</bdi>
            </Fact>
            <Fact label={t("billing.details.email")}>
              <bdi>{profile.billingEmail}</bdi>
            </Fact>
            <Fact label={t("billing.details.taxNumber")}>
              <bdi>{profile.taxNumber || t("billing.invoice.notSet")}</bdi>
            </Fact>
            <Fact label={t("billing.details.registrationNumber")}>
              <bdi>
                {profile.registrationNumber || t("billing.invoice.notSet")}
              </bdi>
            </Fact>
            <Fact label={t("billing.details.address")}>
              <span className={styles.multiline} dir="auto">
                {billingAddressLines(profile.address, locale).join("\n")}
              </span>
            </Fact>
          </dl>
        ) : (
          <p className={styles.muted}>{t("billing.details.none")}</p>
        )}
      </Card>
      <Card aria-labelledby="billing-invoices-title" className={styles.card}>
        <SectionHead
          action={
            canExport && pages.items.length ? (
              <Button loading={exporting} onClick={() => void exportCsv()}>
                {t("billing.invoices.export")}
              </Button>
            ) : null
          }
          id="billing-invoices-title"
          title={t("billing.invoices.title")}
        />
        {pages.items.length ? (
          <ul className={styles.invoices}>
            {pages.items.map((invoice) => (
              <li key={invoice.id}>
                <button
                  onClick={() => setDialog({ kind: "invoice", invoice })}
                  type="button"
                >
                  <bdi>{invoice.number}</bdi>
                </button>
                <span className={styles.muted}>
                  {day(invoice.issuedAt, locale)}
                </span>
                <b>{money(invoice.totalMinor, invoice.currency, locale)}</b>
                <InvoiceState state={invoice.state} />
              </li>
            ))}
          </ul>
        ) : (
          <EmptyNote icon="money" title={t("billing.invoices.none")} />
        )}
        <ListPagingControl
          cursor={pages.cursor}
          loadingMore={pages.loadingMore}
          moreError={pages.moreError}
          onLoad={() =>
            void pages.loadMore(() => fence.current.invalidate(), denied)
          }
        />
      </Card>
      {dialog?.kind === "plans" ? (
        <PlansDialog
          change={change}
          close={() => setDialog(null)}
          overview={overview}
        />
      ) : null}
      {dialog?.kind === "cancel" && subscription ? (
        <CancelDialog
          change={change}
          close={() => setDialog(null)}
          subscription={subscription}
        />
      ) : null}
      {dialog?.kind === "details" ? (
        <DetailsDialog
          change={change}
          close={() => setDialog(null)}
          profile={profile}
        />
      ) : null}
      {dialog?.kind === "invoice" ? (
        <ModalDialog
          aria-labelledby="billing-invoice-title"
          className="modal-backdrop"
          close={() => setDialog(null)}
        >
          <section className="modal">
            <DialogHead
              close={() => setDialog(null)}
              id="billing-invoice-title"
              title={t("billing.invoice.title", {
                number: dialog.invoice.number,
              })}
            />
            <InvoiceBody invoice={dialog.invoice} />
            {canExport ? (
              <div className="modal-actions">
                <DocumentLinks
                  className={`button secondary ${styles.download}`}
                  href={(document) =>
                    `/api/billing/pdf?${new URLSearchParams({ invoice: dialog.invoice.id, document })}`
                  }
                  invoice={dialog.invoice}
                />
              </div>
            ) : null}
          </section>
        </ModalDialog>
      ) : null}
    </div>
  );
}

function useChange(change: Change) {
  const { t } = useI18n();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit: Change = async (action, body) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await change(action, body);
    } catch (problem) {
      setError(operatorFailureMessage(problem, t("billing.errors.save")));
    } finally {
      setSaving(false);
    }
  };
  return { error, saving, submit };
}

function ChangeError({ error }: { error: string | null }) {
  const { t } = useI18n();
  return error ? (
    <div className="settings-feedback error" role="alert">
      <span aria-hidden="true">!</span>
      <p>{error}</p>
      {requiresPrivilegedReauthentication(error) ? (
        <a
          className="button small secondary"
          href={privilegedStepUpHref("/app?view=billing")}
        >
          {t("tenant.support.actions.reauthenticate")}
        </a>
      ) : null}
    </div>
  ) : null;
}

function DialogHead({
  close,
  id,
  title,
}: {
  close: () => void;
  id: string;
  title: string;
}) {
  const { t } = useI18n();
  return (
    <div className="modal-head">
      <h2 id={id}>{title}</h2>
      <button aria-label={t("billing.close")} onClick={close} type="button">
        ×
      </button>
    </div>
  );
}

function KeepPlan({
  change,
  plan,
  revision,
}: {
  change: Change;
  plan: BillingPlan;
  revision: number;
}) {
  const { locale, t } = useI18n();
  const { error, saving, submit } = useChange(change);
  return (
    <>
      <Button
        loading={saving}
        onClick={() =>
          void submit("plan", {
            planVersionId: plan.id,
            expectedRevision: revision,
          })
        }
        variant="primary"
      >
        {t("billing.plan.keep", { plan: planName(plan, locale) })}
      </Button>
      <ChangeError error={error} />
    </>
  );
}

function PlansDialog({
  change,
  close,
  overview,
}: {
  change: Change;
  close: () => void;
  overview: BillingOverview;
}) {
  const { locale, t } = useI18n();
  const { error, saving, submit } = useChange(change);
  const { plans, subscription } = overview;
  const live =
    subscription && subscription.state !== "CANCELLED" ? subscription : null;
  const [chosen, setChosen] = useState<string | null>(null);
  const plan = plans.find((item) => item.id === chosen);
  const incomplete =
    plan !== undefined && plan.priceMinor > 0 && !overview.profile;
  const effect = !plan
    ? null
    : incomplete
      ? t("billing.plans.detailsFirst")
      : live
        ? t("billing.plans.atRenewal", { date: day(live.periodEnd, locale) })
        : plan.trialDays > 0 && !subscription
          ? t("billing.plans.trialNow")
          : plan.priceMinor > 0
            ? t("billing.plans.invoiceNow")
            : t("billing.plans.startsNow");
  return (
    <ModalDialog
      aria-labelledby="billing-plans-title"
      className="modal-backdrop"
      close={() => !saving && close()}
    >
      <form
        className="modal"
        onSubmit={(event) => {
          event.preventDefault();
          if (plan)
            void submit("plan", {
              planVersionId: plan.id,
              expectedRevision: subscription?.revision ?? 0,
            });
        }}
      >
        <DialogHead
          close={() => !saving && close()}
          id="billing-plans-title"
          title={t(live ? "billing.plan.change" : "billing.plan.choose")}
        />
        <ChangeError error={error} />
        <fieldset
          aria-labelledby="billing-plans-title"
          className={styles.choices}
        >
          {plans.map((item) => {
            const current = live?.plan.id === item.id;
            return (
              <label data-current={current || undefined} key={item.id}>
                <input
                  checked={chosen === item.id}
                  disabled={current || saving}
                  name="plan"
                  onChange={() => setChosen(item.id)}
                  type="radio"
                  value={item.id}
                />
                <span className={styles.choice}>
                  <b>
                    <bdi>{planName(item, locale)}</bdi>
                  </b>
                  <span className={styles.price}>
                    {planPrice(item, locale, t)}
                  </span>
                  {planDescription(item, locale) ? (
                    <span className={styles.muted}>
                      {planDescription(item, locale)}
                    </span>
                  ) : null}
                  <PlanLimits features={item.features} limits={item.limits} />
                  {current ? (
                    <span className={styles.muted}>
                      {t("billing.plans.current")}
                    </span>
                  ) : subscription ? null : (
                    <TrialNote days={item.trialDays} />
                  )}
                </span>
              </label>
            );
          })}
        </fieldset>
        <p aria-live="polite" className={styles.effect}>
          {effect}
        </p>
        <div className="modal-actions">
          <button
            className="button secondary"
            disabled={saving}
            {...busyButton(saving)}
            onClick={close}
            type="button"
          >
            {t("billing.close")}
          </button>
          <button
            className="button primary"
            disabled={!plan || incomplete || saving}
          >
            {t(
              live
                ? "billing.plans.confirmChange"
                : "billing.plans.confirmStart",
            )}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

function CancelDialog({
  change,
  close,
  subscription,
}: {
  change: Change;
  close: () => void;
  subscription: NonNullable<BillingAccount["subscription"]>;
}) {
  const { locale, t } = useI18n();
  const { error, saving, submit } = useChange(change);
  return (
    <ModalDialog
      aria-labelledby="billing-cancel-title"
      className="modal-backdrop"
      close={() => !saving && close()}
    >
      <section className="modal">
        <DialogHead
          close={() => !saving && close()}
          id="billing-cancel-title"
          title={t("billing.cancel.title")}
        />
        <ChangeError error={error} />
        <p className={styles.dialogText}>
          {t("billing.cancel.body", {
            date: day(subscription.periodEnd, locale),
          })}
        </p>
        <div className="modal-actions">
          <button
            className="button secondary"
            data-modal-initial-focus
            disabled={saving}
            {...busyButton(saving)}
            onClick={close}
            type="button"
          >
            {t("billing.cancel.back")}
          </button>
          <button
            className="button danger"
            disabled={saving}
            {...busyButton(saving)}
            onClick={() =>
              void submit("cancellation", {
                expectedRevision: subscription.revision,
              })
            }
            type="button"
          >
            {t("billing.plan.cancel")}
          </button>
        </div>
      </section>
    </ModalDialog>
  );
}

function DetailsDialog({
  change,
  close,
  profile,
}: {
  change: Change;
  close: () => void;
  profile: BillingOverview["profile"];
}) {
  const { t } = useI18n();
  const { error, saving, submit } = useChange(change);
  const guard = useDialogCloseGuard(close, saving);
  return (
    <ModalDialog
      aria-labelledby="billing-details-edit-title"
      className="modal-backdrop"
      close={guard.requestClose}
    >
      <form
        className="modal"
        data-unsaved={guard.dirty || undefined}
        onChangeCapture={guard.markDirty}
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const value = (name: string) => String(form.get(name) ?? "");
          void submit("profile", {
            legalName: value("legalName"),
            billingEmail: value("billingEmail"),
            ...partyDetails(form),
            expectedRevision: profile?.revision ?? 0,
          });
        }}
      >
        <DialogHead
          close={guard.requestClose}
          id="billing-details-edit-title"
          title={t("billing.details.title")}
        />
        <DirtyCloseConfirmation guard={guard} />
        <ChangeError error={error} />
        <label>
          {t("billing.details.legalName")}
          <input
            data-modal-initial-focus
            defaultValue={profile?.legalName}
            dir="auto"
            maxLength={200}
            name="legalName"
            required
          />
        </label>
        <label>
          {t("billing.details.email")}
          <input
            defaultValue={profile?.billingEmail}
            dir="ltr"
            maxLength={320}
            name="billingEmail"
            required
            type="email"
          />
        </label>
        <PartyFields details={profile} party="buyer" />
        <p className={styles.dialogText}>{t("billing.details.note")}</p>
        <div className="modal-actions">
          <button
            className="button secondary"
            onClick={guard.requestClose}
            type="button"
          >
            {t("billing.close")}
          </button>
          <button className="button primary" disabled={saving}>
            {t("billing.save")}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
