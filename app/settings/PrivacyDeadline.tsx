"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { formatNumber } from "../../lib/i18n/format.ts";
import { arabicPrivacyDeadline } from "../../lib/i18n/messages/ar/privacy-deadline.ts";
import { englishPrivacyDeadline } from "../../lib/i18n/messages/en/privacy-deadline.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { operatorLocalFailure } from "../../lib/operator-ui.ts";
import {
  PRIVACY_EXTENSION,
  privacyExtensionReason,
} from "../../packages/core/src/operator-field-rules.ts";
import { Button } from "../design-system/primitives";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../dialog-close-guard";
import { EditorField, EditorForm } from "../EditorForm";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import { useIncrementalWindow } from "../table-window";
import { apiError, exactTime } from "../tenant-ui";
import styles from "./Settings.module.css";

// Load these messages with Settings, outside the initial workspace bundle.
export const deadlineMessages = {
  en: createTranslator(englishPrivacyDeadline),
  ar: createTranslator(arabicPrivacyDeadline),
};

export type PrivacyExtension = {
  id: string;
  previous_due_at: string;
  extended_due_at: string;
  extension_days: number;
  reason: string | null;
  created_at: string;
};

export function ExtensionHistory({
  entries,
  reveal,
}: {
  entries: PrivacyExtension[];
  reveal: boolean;
}) {
  const { locale, t } = useI18n();
  const deadline = deadlineMessages[locale];
  const { limit, hasMore, bindEnd } = useIncrementalWindow(entries.length);
  const time = (value: string) => (
    <time dateTime={value}>
      {exactTime(value, locale, t("tenant.time.invalid"))}
    </time>
  );
  return (
    <section
      className="privacy-detail-summary"
      aria-labelledby="privacy-history-title"
    >
      <b id="privacy-history-title">
        {deadline("tenant.privacy.extension.history")}
      </b>
      <ol className={styles.list}>
        {entries
          .slice(-limit)
          .reverse()
          .map((entry) => (
            <li key={entry.id} className={styles.extension}>
              <dl>
                <div>
                  <dt>{deadline("tenant.privacy.extension.previous")}</dt>
                  <dd>{time(entry.previous_due_at)}</dd>
                </div>
                <div>
                  <dt>{deadline("tenant.privacy.extension.days")}</dt>
                  <dd>{formatNumber(entry.extension_days, locale)}</dd>
                </div>
                <div>
                  <dt>{deadline("tenant.privacy.extension.next")}</dt>
                  <dd>{time(entry.extended_due_at)}</dd>
                </div>
              </dl>
              <p className={styles.note}>
                {deadline("tenant.privacy.extension.recorded")}{" "}
                {time(entry.created_at)}
              </p>
              {reveal && entry.reason ? (
                <p>
                  <b>{t("tenant.privacy.table.reason")}</b>{" "}
                  <bdi>{entry.reason}</bdi>
                </p>
              ) : null}
            </li>
          ))}
        {hasMore ? <li ref={bindEnd} aria-hidden="true" /> : null}
      </ol>
    </section>
  );
}

export function PrivacyExtensionDialog({
  id,
  dueAt,
  maxDays,
  mutationHeaders,
  close,
  reload,
  accessDenied,
}: {
  id: string;
  dueAt: string;
  maxDays: number;
  mutationHeaders: Record<string, string>;
  close: () => void;
  reload: (saved: boolean) => void;
  accessDenied: (cause: unknown) => void;
}) {
  const { locale, t } = useI18n();
  const deadline = deadlineMessages[locale];
  const [days, setDays] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const guard = useDialogCloseGuard(
    close,
    saving,
    Boolean(days || reason),
    [days, reason].join("\n"),
  );
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const normalized = privacyExtensionReason(reason);
  const submit = async () => {
    const extensionDays = Number(days);
    if (
      pending.current ||
      !normalized ||
      !Number.isSafeInteger(extensionDays) ||
      extensionDays < PRIVACY_EXTENSION.minDays ||
      extensionDays > maxDays
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    setSaving(true);
    setError(null);
    try {
      // One intent per displayed deadline, even across tabs or a lost response.
      // Neither the key nor browser storage needs the private reason.
      const response = await fetch(
        `/api/privacy/requests/${encodeURIComponent(id)}/extend`,
        {
          method: "POST",
          signal: controller.signal,
          headers: {
            ...mutationHeaders,
            "idempotency-key": `privacy-extend:${id}:${Date.parse(dueAt)}`,
          },
          body: JSON.stringify({ extensionDays, reason: normalized }),
        },
      );
      if (controller.signal.aborted) return;
      if ([400, 404, 409].includes(response.status)) {
        reload(false);
        return;
      }
      if (!response.ok) {
        const message = await apiError(response);
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403)
          accessDenied(operatorLocalFailure(message));
        else
          setError(
            response.status >= 500
              ? deadline("tenant.privacy.extension.unknown")
              : message,
          );
        return;
      }
      const receipt = (await response.json()) as Record<string, unknown> | null;
      if (controller.signal.aborted) return;
      if (
        receipt?.id !== id ||
        receipt.extension_days !== extensionDays ||
        typeof receipt.due_at !== "string" ||
        !(Date.parse(receipt.due_at) > Date.parse(dueAt))
      )
        throw new Error("Unconfirmed extension");
      reload(true);
    } catch {
      if (!controller.signal.aborted)
        setError(deadline("tenant.privacy.extension.unknown"));
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  };
  return (
    <ModalDialog
      className="modal-backdrop"
      aria-labelledby="privacy-extend-title"
      close={guard.requestClose}
      returnFocus={() => document.getElementById("privacy-detail-title")}
    >
      <EditorForm
        className="modal privacy-dialog"
        data-unsaved={guard.dirty || undefined}
        onSubmit={submit}
      >
        <div className="modal-head">
          <h2 id="privacy-extend-title">
            {deadline("tenant.privacy.extension.action")}
          </h2>
          <button
            type="button"
            aria-label={t("tenant.privacy.detail.closeAria")}
            disabled={saving}
            onClick={guard.requestClose}
          >
            ×
          </button>
        </div>
        <DirtyCloseConfirmation guard={guard} />
        {error ? (
          <div className="settings-feedback error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="privacy-dialog-fields">
          <EditorField
            className="privacy-dialog-wide"
            label={deadline("tenant.privacy.extension.days")}
            help={deadline("tenant.privacy.extension.current", {
              date: exactTime(dueAt, locale, t("tenant.time.invalid")),
              min: formatNumber(PRIVACY_EXTENSION.minDays, locale),
              max: formatNumber(maxDays, locale),
            })}
          >
            <input
              data-modal-initial-focus
              type="number"
              required
              min={PRIVACY_EXTENSION.minDays}
              max={maxDays}
              disabled={saving}
              value={days}
              onChange={(event) => setDays(event.target.value)}
            />
          </EditorField>
          <EditorField
            className="privacy-dialog-wide"
            label={t("tenant.privacy.table.reason")}
            help={deadline("tenant.privacy.extension.help")}
            problem={
              normalized
                ? null
                : deadline("tenant.privacy.extension.invalid", {
                    min: formatNumber(PRIVACY_EXTENSION.minReason, locale),
                    max: formatNumber(PRIVACY_EXTENSION.maxReason, locale),
                  })
            }
          >
            <input
              required
              dir="auto"
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </EditorField>
        </div>
        <div className="modal-actions">
          <Button disabled={saving} onClick={guard.requestClose}>
            {t("tenant.privacy.action.cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={saving}>
            {deadline("tenant.privacy.extension.action")}
          </Button>
        </div>
      </EditorForm>
    </ModalDialog>
  );
}
