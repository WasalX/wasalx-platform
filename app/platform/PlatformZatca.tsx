"use client";
import { busyButton } from "../design-system/primitives";
import { useEffect, useState } from "react";
import {
  ZATCA_ENVIRONMENTS,
  type ZatcaConnection,
} from "../../packages/core/src/billing.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { platformRequest } from "../../lib/platform-client";
import billingStyles from "../billing/Billing.module.css";
import { day } from "../billing/presentation";
import { useI18n } from "../I18nProvider";
import { FormDialog, Panel, useSave, type Save } from "./PlatformBillingParts";
import styles from "./PlatformConsole.module.css";

const EXPIRY_NOTICE = 30 * 86_400_000;

/** Whether and how the platform's invoices reach ZATCA. */
export function PlatformZatca({
  canManage,
  operator,
  save,
  version,
}: {
  canManage: boolean;
  operator: { csrfToken: string };
  save: Save;
  version: number;
}) {
  const { locale, t } = useI18n();
  const [connection, setConnection] = useState<ZatcaConnection | null>(null);
  const [expiring, setExpiring] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dialog, setDialog] = useState<"connect" | "off" | null>(null);
  const { error, saving, submit } = useSave(async (path, body) => {
    await save(path, body);
    setDialog(null);
  });

  useEffect(() => {
    const controller = new AbortController();
    platformRequest<ZatcaConnection>(operator, "billing/zatca", {
      signal: controller.signal,
    })
      .then((next) => {
        if (controller.signal.aborted) return;
        setConnection(next);
        setExpiring(
          next.certificateExpiresAt !== null &&
            Date.parse(next.certificateExpiresAt) - Date.now() < EXPIRY_NOTICE,
        );
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [operator, version]);

  if (failed)
    return (
      <div className={styles.alert} role="alert">
        <span>{t("operatorBilling.errors.load")}</span>
      </div>
    );
  if (!connection) return null;
  const { environment, rejected } = connection;
  const on = environment !== "OFF";
  const date = (value: string | null) => (value ? day(value, locale) : "");
  const facts = [
    ["since", date(connection.startedAt)],
    ["expires", date(connection.certificateExpiresAt)],
    ["cleared", formatNumber(connection.cleared, locale)],
    ["waiting", formatNumber(connection.waiting, locale)],
  ] as const;
  return (
    <Panel title={t("operatorBilling.zatca.title")}>
      <p>{t(`operatorBilling.zatca.state.${environment}`)}</p>
      {on ? (
        <dl className={billingStyles.facts}>
          {facts.map(([key, value]) => (
            <div key={key}>
              <dt>{t(`operatorBilling.zatca.${key}`)}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className={billingStyles.muted}>{t("operatorBilling.zatca.help")}</p>
      )}
      {expiring ? (
        <div className={styles.alert} role="status">
          <span>
            {t("operatorBilling.zatca.expiring", {
              date: date(connection.certificateExpiresAt),
            })}
          </span>
        </div>
      ) : null}
      {connection.delayed ? (
        <div className={styles.alert} role="status">
          <span>
            {t("operatorBilling.zatca.delayed", {
              code: `\u2068${connection.delayed}\u2069`,
            })}
          </span>
        </div>
      ) : null}
      {error && !dialog ? (
        <div className={styles.alert} role="alert">
          <span>{error}</span>
        </div>
      ) : null}
      {rejected.length ? (
        <>
          <h3>{t("operatorBilling.zatca.rejected")}</h3>
          <p className={billingStyles.muted}>
            {t("operatorBilling.zatca.rejectedHelp")}
          </p>
          <ul className={billingStyles.refusals}>
            {rejected.map((item) => (
              <li key={item.id}>
                <div>
                  <p>
                    <bdi>{item.number}</bdi> · <bdi>{item.tenantName}</bdi>
                  </p>
                  {/* ZATCA answers in English. Its own check of missing details has no text. */}
                  {item.messages.some(({ text }) => text) ? (
                    <p className={billingStyles.muted} dir="ltr" lang="en">
                      {item.messages
                        .map(({ code, text }) => `${code} ${text}`.trim())
                        .join(" ")}
                    </p>
                  ) : (
                    <p className={billingStyles.muted}>
                      {t("operatorBilling.zatca.incomplete")}
                    </p>
                  )}
                </div>
                {canManage ? (
                  <button
                    aria-label={t("operatorBilling.zatca.resendLabel", {
                      number: item.number,
                    })}
                    className={styles.secondaryButton}
                    disabled={saving}
                    {...busyButton(saving)}
                    onClick={() =>
                      void submit(`zatca/documents/${item.id}/resend`, {})
                    }
                    type="button"
                  >
                    {t("operatorBilling.zatca.resend")}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {canManage ? (
        <div className={billingStyles.actions}>
          <button
            className={on ? styles.secondaryButton : styles.primaryButton}
            onClick={() => setDialog("connect")}
            type="button"
          >
            {t(
              on
                ? "operatorBilling.zatca.reconnect"
                : "operatorBilling.zatca.connect",
            )}
          </button>
          {on ? (
            <button
              className={`${styles.secondaryButton} ${styles.dangerAction}`}
              onClick={() => setDialog("off")}
              type="button"
            >
              {t("operatorBilling.zatca.off")}
            </button>
          ) : null}
        </div>
      ) : null}

      {dialog === "connect" ? (
        <FormDialog
          action={t("operatorBilling.zatca.connect")}
          busy={saving}
          close={() => setDialog(null)}
          error={error}
          submit={(form) =>
            void submit("zatca", {
              ...Object.fromEntries(form),
              expectedVersion: connection.version,
            })
          }
          title={t("operatorBilling.zatca.connect")}
        >
          <div className={styles.formGrid}>
            <label>
              {t("operatorBilling.zatca.environment")}
              <select
                data-modal-initial-focus
                defaultValue={on ? environment : "SIMULATION"}
                name="environment"
              >
                {ZATCA_ENVIRONMENTS.map((value) => (
                  <option key={value} value={value}>
                    {t(`operatorBilling.zatca.environment.${value}`)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("operatorBilling.zatca.code")}
              <input
                aria-describedby="platform-zatca-code"
                autoComplete="off"
                dir="ltr"
                inputMode="numeric"
                name="code"
                pattern="[0-9]{6}"
                required
              />
            </label>
            <p
              className={`${styles.wide} ${billingStyles.muted}`}
              id="platform-zatca-code"
            >
              {t("operatorBilling.zatca.codeHelp")}
            </p>
            {(["branch", "industry"] as const).map((name) => (
              <label key={name}>
                {t(`operatorBilling.zatca.${name}`)}
                <input
                  defaultValue={connection[name]}
                  dir="auto"
                  maxLength={64}
                  name={name}
                  required
                />
              </label>
            ))}
          </div>
          <p className={billingStyles.dialogNote}>
            {t("operatorBilling.zatca.connectNote")}
          </p>
        </FormDialog>
      ) : null}
      {dialog === "off" ? (
        <FormDialog
          action={t("operatorBilling.zatca.off")}
          busy={saving}
          close={() => setDialog(null)}
          danger
          error={error}
          submit={() =>
            void submit("zatca/off", { expectedVersion: connection.version })
          }
          title={t("operatorBilling.zatca.off")}
        >
          <p className={billingStyles.dialogNote}>
            {t("operatorBilling.zatca.off.confirm")}
          </p>
        </FormDialog>
      ) : null}
    </Panel>
  );
}
