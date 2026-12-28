"use client";
import { guardBusyButton } from "./design-system/primitives";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { groupInviteCapability, requestGroupInvite } from "../lib/group-invite";
import { useI18n } from "./I18nProvider";
import { InlineConfirmation } from "./ModalDialog";
import type { TenantTranslator } from "./tenant-ui";
import styles from "./groups/GroupSetup.module.css";

function InviteLinkActions({
  link,
  revealed,
  busy,
  t,
  get,
  copy,
  toggle,
  confirm,
}: {
  link: string | null;
  revealed: boolean;
  busy: boolean;
  t: TenantTranslator;
  get: () => void;
  copy: () => void;
  toggle: () => void;
  confirm: () => void;
}) {
  const busyState = busy
    ? {
        disabled: false,
        "aria-busy": true,
        "aria-disabled": true,
        onClickCapture: (event: {
          preventDefault: () => void;
          stopPropagation: () => void;
        }) => {
          event.preventDefault();
          event.stopPropagation();
        },
      }
    : {};

  return (
    <>
      <div className="wx-card-actions group-config-wide">
        <button
          type="button"
          className="button primary"
          {...busyState}
          aria-disabled={busy}
          onClick={link ? copy : get}
        >
          {t(link ? "tenant.group.invite.copy" : "tenant.group.invite.get")}
        </button>
        {link && (
          <>
            <button
              type="button"
              className="button secondary"
              {...busyState}
              aria-expanded={revealed}
              onClick={toggle}
            >
              {t(
                revealed
                  ? "tenant.group.invite.hide"
                  : "tenant.group.invite.show",
              )}
            </button>
            <button
              type="button"
              className="button group-discard-button"
              {...busyState}
              aria-disabled={busy}
              onClick={(event) => {
                if (!busy) {
                  event.currentTarget.focus();
                  confirm();
                }
              }}
            >
              {t("tenant.group.invite.reset")}
            </button>
          </>
        )}
      </div>
      {link && revealed && (
        <label className="group-config-wide" htmlFor="group-invite-value">
          {t("tenant.group.invite.value")}
          <input
            id="group-invite-value"
            dir="ltr"
            readOnly
            value={link}
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
      )}
    </>
  );
}

type InviteOperation = "get" | "reset" | "reconcile";

export function GroupInvite({
  groupId,
  mutationHeaders,
  resetIntents,
}: {
  groupId: string;
  mutationHeaders: Record<string, string>;
  resetIntents: RefObject<Map<string, string>>;
}) {
  const { t } = useI18n();
  const intentKey = groupId.toLowerCase();
  const [eligible, setEligible] = useState(false);
  const [checkedGroupId, setCheckedGroupId] = useState<string | null>(null);
  const capabilityState =
    checkedGroupId !== groupId ? "checking" : eligible ? "eligible" : "denied";
  const [link, setLink] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [confirmation, setConfirmation] = useState<
    "reset" | "reconcile" | null
  >(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const section = useRef<HTMLElement>(null);
  const restoreActionFocus = useRef(false);

  useLayoutEffect(() => {
    if (busy || !restoreActionFocus.current) return;
    restoreActionFocus.current = false;
    const target =
      section.current?.querySelector<HTMLElement>("button") ??
      section.current?.querySelector("h3");
    queueMicrotask(() => {
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  }, [busy]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    void groupInviteCapability(groupId, controller.signal)
      .then((allowed) => {
        if (!controller.signal.aborted) {
          setUnconfirmed(resetIntents.current.has(intentKey));
          setEligible(allowed);
          setCheckedGroupId(groupId);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setEligible(false);
          setCheckedGroupId(groupId);
        }
      })
      .finally(() => {
        if (active.current === controller) active.current = null;
      });
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [groupId, intentKey, resetIntents]);

  const begin = (progress: string) => {
    if (!eligible || active.current) return null;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setNotice(progress);
    return controller;
  };
  const finish = (controller: AbortController) => {
    if (active.current !== controller) return;
    active.current = null;
    setBusy(false);
  };

  const obtain = async (operation: InviteOperation) => {
    const controller = begin(
      operation === "get"
        ? "tenant.group.invite.getting"
        : "tenant.group.invite.replacing",
    );
    if (!controller) return;
    const { signal } = controller;
    setRevealed(false);
    try {
      let reset;
      if (operation !== "get") {
        const key =
          operation === "reset"
            ? crypto.randomUUID()
            : resetIntents.current.get(intentKey);
        if (!key) throw new Error("Missing reset intent");
        reset = { key, headers: mutationHeaders };
        resetIntents.current.set(intentKey, key);
      }
      const current = await requestGroupInvite(groupId, signal, reset);
      if (signal.aborted) return;
      setLink(current);
      if (reset) {
        restoreActionFocus.current = operation === "reconcile";
        resetIntents.current.delete(intentKey);
        setUnconfirmed(false);
        setNotice("tenant.group.invite.replaced");
      } else {
        setNotice("tenant.group.invite.ready");
      }
    } catch (error) {
      if (signal.aborted) return;
      restoreActionFocus.current =
        section.current?.contains(document.activeElement) === true;
      setLink(null);
      setEligible(false);
      setUnconfirmed(resetIntents.current.has(intentKey));
      setNotice(
        operation === "get"
          ? "tenant.group.invite.getFailed"
          : "tenant.group.invite.unconfirmed",
      );
      const status =
        error instanceof Error && "status" in error ? error.status : undefined;
      const denied = status === 401 || status === 403 || status === 404;
      const allowed =
        !denied &&
        (await groupInviteCapability(groupId, signal).catch(() => false));
      if (!signal.aborted) setEligible(allowed);
    } finally {
      if (!signal.aborted) setConfirmation(null);
      finish(controller);
    }
  };

  const copy = async () => {
    if (!link) return;
    const controller = begin("tenant.group.invite.copying");
    if (!controller) return;
    try {
      await navigator.clipboard.writeText(link);
      if (!controller.signal.aborted) setNotice("tenant.group.invite.copied");
    } catch {
      if (!controller.signal.aborted)
        setNotice("tenant.group.invite.copyFailed");
    } finally {
      finish(controller);
    }
  };

  if (!eligible && !notice) {
    return <div hidden data-group-invite-state={capabilityState} />;
  }
  return (
    <section
      ref={section}
      className={`group-invite ${styles.block}`}
      aria-labelledby="group-invite-heading"
      data-group-invite-state={capabilityState}
    >
      <div className={styles.blockHead}>
        <h3 id="group-invite-heading" tabIndex={-1}>
          {t("tenant.group.invite.title")}
        </h3>
      </div>
      {eligible && (
        <div className="group-config-grid">
          <InviteLinkActions
            link={link}
            revealed={revealed}
            busy={busy}
            t={t}
            get={() => void obtain("get")}
            copy={() => void copy()}
            toggle={() => setRevealed((value) => !value)}
            confirm={() => setConfirmation("reset")}
          />
          {unconfirmed && (
            <div className="wx-card-actions group-config-wide">
              <button
                type="button"
                className="button secondary"
                aria-disabled={busy}
                onClick={(event) => {
                  if (!busy) {
                    event.currentTarget.focus();
                    setConfirmation("reconcile");
                  }
                }}
              >
                {t("tenant.group.invite.checkReset")}
              </button>
            </div>
          )}
          {confirmation && (
            <InlineConfirmation
              className="group-discard-confirm group-config-wide"
              aria-labelledby="group-invite-confirm-title"
              aria-describedby="group-invite-confirm-body"
              busy={busy}
              cancel={() => setConfirmation(null)}
            >
              <div>
                <b id="group-invite-confirm-title">
                  {t(
                    confirmation === "reset"
                      ? "tenant.group.invite.confirmTitle"
                      : "tenant.group.invite.reconcileTitle",
                  )}
                </b>
                <p id="group-invite-confirm-body">
                  {t(
                    confirmation === "reset"
                      ? "tenant.group.invite.confirmBody"
                      : "tenant.group.invite.reconcileBody",
                  )}
                </p>
              </div>
              <div className="wx-card-actions">
                <button
                  type="button"
                  className="button secondary"
                  disabled={false}
                  aria-busy={busy || undefined}
                  aria-disabled={busy || undefined}
                  onClickCapture={busy ? guardBusyButton : undefined}
                  data-inline-confirm-initial-focus
                  onClick={() => setConfirmation(null)}
                >
                  {t(
                    confirmation === "reset"
                      ? "tenant.group.invite.keep"
                      : "common.actions.cancel",
                  )}
                </button>
                <button
                  type="button"
                  className="button group-discard-button"
                  disabled={false}
                  aria-busy={busy || undefined}
                  aria-disabled={busy || undefined}
                  onClickCapture={busy ? guardBusyButton : undefined}
                  onClick={() => void obtain(confirmation)}
                >
                  {t(
                    confirmation === "reset"
                      ? "tenant.group.invite.replace"
                      : "tenant.group.invite.checkReset",
                  )}
                </button>
              </div>
            </InlineConfirmation>
          )}
        </div>
      )}
      <div role="status">
        {notice && <div className="group-history-status">{t(notice)}</div>}
      </div>
    </section>
  );
}
