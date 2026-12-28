"use client";
import { busyButton } from "../design-system/primitives";

import { useCallback, useEffect, useState } from "react";
import { formatDateTime } from "../../lib/i18n/format.ts";
import { platformRequest } from "../../lib/platform-client.ts";
import { useI18n } from "../I18nProvider";
import styles from "./PlatformConsole.module.css";

export type OwnerInvitationState = {
  email: string;
  display_name: string | null;
  state: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED";
  expires_at: string;
  delivery_state: string | null;
  workspace_active: boolean;
};

/** The first owner's emailed invitation. Absent when the owner was named by sign-in ID. */
export function OwnerInvitation({
  operator,
  tenantId,
  revision,
  canResend,
}: {
  operator: { csrfToken: string };
  tenantId: string;
  /** Changes whenever the workspace does, so the invitation is read again. */
  revision: string;
  canResend: boolean;
}) {
  const { locale, t } = useI18n();
  const [invitation, setInvitation] = useState<OwnerInvitationState | null>(
    null,
  );
  const [failed, setFailed] = useState<"load" | "send">();
  const [requestKey, setRequestKey] = useState<string>();
  const [busy, setBusy] = useState(false);
  const path = `tenants/${tenantId}/owner-invitation`;

  const load = useCallback(
    (signal?: AbortSignal) =>
      platformRequest<{ invitation: OwnerInvitationState | null }>(
        operator,
        path,
        { signal },
      ).then(
        (result) => {
          if (signal?.aborted) return;
          setInvitation(result.invitation);
          setFailed(undefined);
        },
        () => {
          if (!signal?.aborted) setFailed("load");
        },
      ),
    [operator, path],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, revision]);

  async function resend() {
    // A repeat after a lost answer reuses the key, so the owner gets one email.
    const idempotencyKey = requestKey ?? crypto.randomUUID();
    setRequestKey(idempotencyKey);
    setBusy(true);
    try {
      await platformRequest(operator, `${path}/resend`, {
        method: "POST",
        body: {},
        idempotencyKey,
      });
      setRequestKey(undefined);
      await load();
    } catch {
      setFailed("send");
    } finally {
      setBusy(false);
    }
  }

  if (!invitation && !failed) return null;
  const waiting =
    invitation?.state === "PENDING" || invitation?.state === "EXPIRED";
  return (
    <section className={styles.panel} aria-labelledby="platform-owner-title">
      <div className={styles.panelHeader}>
        <h2 id="platform-owner-title">{t("operator.owner.title")}</h2>
        {canResend && invitation?.workspace_active && waiting ? (
          <button
            type="button"
            className={styles.secondaryButton}
            disabled={busy}
            {...busyButton(busy)}
            onClick={() => void resend()}
          >
            {t(busy ? "platform.actions.submitting" : "operator.owner.resend")}
          </button>
        ) : null}
        {failed === "load" ? (
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => void load()}
          >
            {t("platform.error.retry")}
          </button>
        ) : null}
      </div>
      {invitation ? (
        <dl className={styles.facts}>
          <div>
            <dt>{invitation.display_name ?? t("platform.form.ownerEmail")}</dt>
            <dd>
              <bdi dir="ltr">{invitation.email}</bdi>
            </dd>
          </div>
          <div>
            <dt>{t("operator.owner.invitation")}</dt>
            <dd role="status">
              {t(statusLabel(invitation), {
                date: formatDateTime(invitation.expires_at, locale, {
                  dateStyle: "medium",
                }),
              })}
            </dd>
          </div>
        </dl>
      ) : null}
      {failed ? (
        <p className={styles.feedback} role="alert">
          {t(
            failed === "load"
              ? "operator.owner.loadFailed"
              : "operator.owner.sendFailed",
          )}
        </p>
      ) : null}
    </section>
  );
}

function statusLabel({
  state,
  delivery_state,
  workspace_active,
}: OwnerInvitationState) {
  if (state === "ACCEPTED") return "operator.owner.accepted";
  if (state === "REVOKED") return "operator.owner.revoked";
  if (state === "EXPIRED") return "operator.owner.expired";
  if (!workspace_active) return "operator.owner.afterSetup";
  if (delivery_state === "SENT") return "operator.owner.sent";
  return delivery_state === "FAILED_TERMINAL"
    ? "operator.owner.notDelivered"
    : "operator.owner.sending";
}
